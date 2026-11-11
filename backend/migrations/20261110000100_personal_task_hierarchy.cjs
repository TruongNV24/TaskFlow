exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tasks
      DROP CONSTRAINT tasks_parent_project_fk,
      DROP CONSTRAINT tasks_parent_requires_project_check,
      DROP CONSTRAINT tasks_id_project_key,
      ADD CONSTRAINT tasks_parent_task_fk
        FOREIGN KEY (parent_task_id)
        REFERENCES tasks(id) ON DELETE RESTRICT;

    DROP TRIGGER tasks_parent_same_project_and_acyclic ON tasks;
    CREATE TRIGGER tasks_parent_same_project_and_acyclic
      BEFORE INSERT OR UPDATE OF parent_task_id, project_id, group_id, owner_user_id
      ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_parent_is_same_project_and_acyclic();

    CREATE OR REPLACE FUNCTION ensure_task_parent_is_same_project_and_acyclic()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      parent_archived_at timestamptz;
      cycle_found boolean;
    BEGIN
      IF NEW.parent_task_id IS NULL THEN
        RETURN NEW;
      END IF;

      IF (NEW.group_id IS NOT NULL AND NEW.project_id IS NULL)
         OR (NEW.group_id IS NULL AND NEW.owner_user_id IS NULL) THEN
        RAISE EXCEPTION 'Only personal tasks and project tasks may have a parent'
          USING ERRCODE = 'check_violation';
      END IF;

      PERFORM pg_advisory_xact_lock(782341901234567891);

      SELECT parent.archived_at
      INTO parent_archived_at
      FROM tasks parent
      WHERE parent.id = NEW.parent_task_id
        AND parent.project_id IS NOT DISTINCT FROM NEW.project_id
        AND parent.group_id IS NOT DISTINCT FROM NEW.group_id
        AND parent.owner_user_id IS NOT DISTINCT FROM NEW.owner_user_id
      FOR UPDATE;

      IF NOT FOUND OR parent_archived_at IS NOT NULL THEN
        RAISE EXCEPTION
          'A task parent must be active in the same project and owner scope'
          USING ERRCODE = 'check_violation';
      END IF;

      WITH RECURSIVE ancestors(task_id, parent_task_id) AS (
        SELECT id, parent_task_id
        FROM tasks
        WHERE id = NEW.parent_task_id
          AND project_id IS NOT DISTINCT FROM NEW.project_id
          AND group_id IS NOT DISTINCT FROM NEW.group_id
          AND owner_user_id IS NOT DISTINCT FROM NEW.owner_user_id
        UNION
        SELECT parent.id, parent.parent_task_id
        FROM tasks parent
        JOIN ancestors child ON parent.id = child.parent_task_id
        WHERE parent.project_id IS NOT DISTINCT FROM NEW.project_id
          AND parent.group_id IS NOT DISTINCT FROM NEW.group_id
          AND parent.owner_user_id IS NOT DISTINCT FROM NEW.owner_user_id
      )
      SELECT EXISTS (
        SELECT 1 FROM ancestors WHERE task_id = NEW.id
      )
      INTO cycle_found;

      IF cycle_found THEN
        RAISE EXCEPTION 'Task hierarchy would create a cycle'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE OR REPLACE FUNCTION refresh_project_task_hierarchy(target_task_id uuid)
    RETURNS void
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      current_task_id uuid := target_task_id;
      current_parent_id uuid;
      current_group_id uuid;
      current_status text;
      stored_leaf_status text;
      derived_status text;
      child_count integer;
      all_children_done boolean;
      all_children_terminal boolean;
      any_child_started boolean;
      any_child_cancelled boolean;
      active_assignment_count integer;
      all_assignments_done boolean;
      any_assignment_started boolean;
      has_children boolean;
    BEGIN
      PERFORM pg_advisory_xact_lock(782341901234567891);

      WHILE current_task_id IS NOT NULL LOOP
        SELECT t.parent_task_id, t.group_id, t.status, t.status_before_children
        INTO current_parent_id, current_group_id, current_status, stored_leaf_status
        FROM tasks t
        WHERE t.id = current_task_id
          AND (
            t.project_id IS NOT NULL
            OR (t.owner_user_id IS NOT NULL AND t.group_id IS NULL)
          );

        IF NOT FOUND THEN
          RETURN;
        END IF;

        SELECT count(*)::integer,
          COALESCE(bool_and(child.status = 'done'), false),
          COALESCE(bool_and(child.status IN ('done', 'cancelled')), false),
          COALESCE(bool_or(child.status IN ('in_progress', 'done')), false),
          COALESCE(bool_or(child.status = 'cancelled'), false)
        INTO child_count, all_children_done, all_children_terminal,
          any_child_started, any_child_cancelled
        FROM tasks child
        WHERE child.parent_task_id = current_task_id
          AND child.archived_at IS NULL;
        has_children := child_count > 0;

        SELECT count(*)::integer,
          COALESCE(bool_and(assignment.status = 'completed'), false),
          COALESCE(bool_or(assignment.status IN ('in_progress', 'completed', 'blocked')), false)
        INTO active_assignment_count, all_assignments_done, any_assignment_started
        FROM task_assignees assignment
        WHERE assignment.task_id = current_task_id
          AND assignment.unassigned_at IS NULL;

        IF has_children THEN
          derived_status := CASE
            WHEN all_children_done THEN 'done'
            WHEN all_children_terminal AND any_child_cancelled THEN 'cancelled'
            WHEN any_child_started THEN 'in_progress'
            ELSE 'todo'
          END;

          UPDATE tasks
          SET status_before_children = COALESCE(status_before_children, current_status),
              status = derived_status,
              started_at = CASE
                WHEN derived_status IN ('in_progress', 'done')
                  THEN COALESCE(started_at, now())
                ELSE started_at
              END,
              completed_at = CASE
                WHEN derived_status = 'done' THEN COALESCE(completed_at, now())
                ELSE NULL
              END,
              updated_at = CASE
                WHEN status IS DISTINCT FROM derived_status THEN now()
                ELSE updated_at
              END
          WHERE id = current_task_id
            AND (
              status IS DISTINCT FROM derived_status
              OR status_before_children IS NULL
            );
        ELSE
          IF current_group_id IS NOT NULL THEN
            derived_status := CASE
              WHEN active_assignment_count > 0 AND all_assignments_done THEN 'done'
              WHEN any_assignment_started THEN 'in_progress'
              ELSE 'todo'
            END;
          ELSIF stored_leaf_status IS NOT NULL THEN
            derived_status := stored_leaf_status;
          ELSE
            derived_status := current_status;
          END IF;

          UPDATE tasks
          SET status_before_children = NULL,
              status = derived_status,
              started_at = CASE
                WHEN derived_status IN ('in_progress', 'done')
                  THEN COALESCE(started_at, now())
                ELSE started_at
              END,
              completed_at = CASE
                WHEN derived_status = 'done' THEN COALESCE(completed_at, now())
                ELSE NULL
              END,
              updated_at = CASE
                WHEN status IS DISTINCT FROM derived_status
                  OR status_before_children IS NOT NULL THEN now()
                ELSE updated_at
              END
          WHERE id = current_task_id
            AND (
              status IS DISTINCT FROM derived_status
              OR status_before_children IS NOT NULL
            );
        END IF;

        current_task_id := current_parent_id;
      END LOOP;
    END
    $function$;

    DO $backfill$
    DECLARE
      task_row record;
    BEGIN
      FOR task_row IN
        SELECT id
        FROM tasks
        WHERE project_id IS NOT NULL
           OR (owner_user_id IS NOT NULL AND group_id IS NULL)
      LOOP
        PERFORM refresh_project_task_hierarchy(task_row.id);
      END LOOP;
    END
    $backfill$;
  `)
}

exports.down = () => {
  throw new Error(
    'Personal task hierarchy migration is irreversible to protect parent-child data.',
  )
}
