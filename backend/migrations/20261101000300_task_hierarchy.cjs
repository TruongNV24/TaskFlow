exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tasks
      ADD COLUMN parent_task_id uuid,
      ADD COLUMN status_before_children text
        CHECK (
          status_before_children IS NULL
          OR status_before_children IN ('todo', 'in_progress', 'done', 'cancelled')
        ),
      ADD CONSTRAINT tasks_parent_requires_project_check
        CHECK (parent_task_id IS NULL OR project_id IS NOT NULL),
      ADD CONSTRAINT tasks_parent_not_self_check
        CHECK (parent_task_id IS NULL OR parent_task_id <> id),
      ADD CONSTRAINT tasks_id_project_key UNIQUE (id, project_id),
      ADD CONSTRAINT tasks_parent_project_fk
        FOREIGN KEY (parent_task_id, project_id)
        REFERENCES tasks(id, project_id) ON DELETE RESTRICT;

    CREATE INDEX tasks_parent_task_active_idx
      ON tasks (parent_task_id)
      WHERE parent_task_id IS NOT NULL AND archived_at IS NULL;

    CREATE FUNCTION ensure_task_parent_is_same_project_and_acyclic()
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

      PERFORM pg_advisory_xact_lock(782341901234567891);

      SELECT archived_at
      INTO parent_archived_at
      FROM tasks
      WHERE id = NEW.parent_task_id
        AND project_id = NEW.project_id
      FOR UPDATE;

      IF NOT FOUND OR parent_archived_at IS NOT NULL THEN
        RAISE EXCEPTION
          'A task parent must be an active task in the same project'
          USING ERRCODE = 'check_violation';
      END IF;

      WITH RECURSIVE ancestors(task_id, parent_task_id) AS (
        SELECT id, parent_task_id
        FROM tasks
        WHERE id = NEW.parent_task_id
          AND project_id = NEW.project_id
        UNION
        SELECT parent.id, parent.parent_task_id
        FROM tasks parent
        JOIN ancestors child ON parent.id = child.parent_task_id
        WHERE parent.project_id = NEW.project_id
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

    CREATE TRIGGER tasks_parent_same_project_and_acyclic
      BEFORE INSERT OR UPDATE OF parent_task_id, project_id
      ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_parent_is_same_project_and_acyclic();

    CREATE FUNCTION refresh_project_task_hierarchy(target_task_id uuid)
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
          AND t.project_id IS NOT NULL;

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

    CREATE FUNCTION prevent_manual_parent_task_status_change()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF pg_trigger_depth() <= 1
         AND NEW.status IS DISTINCT FROM OLD.status
         AND EXISTS (
           SELECT 1
           FROM tasks child
           WHERE child.parent_task_id = OLD.id
             AND child.archived_at IS NULL
         ) THEN
        RAISE EXCEPTION 'A task with active subtasks has a derived status'
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER tasks_parent_status_is_derived
      BEFORE UPDATE OF status ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION prevent_manual_parent_task_status_change();

    CREATE FUNCTION refresh_project_task_hierarchy_after_change()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.parent_task_id IS DISTINCT FROM NEW.parent_task_id THEN
        IF OLD.parent_task_id IS NOT NULL THEN
          PERFORM refresh_project_task_hierarchy(OLD.parent_task_id);
        END IF;
      END IF;
      PERFORM refresh_project_task_hierarchy(NEW.id);
      RETURN NULL;
    END
    $function$;

    CREATE TRIGGER tasks_refresh_hierarchy_after_change
      AFTER INSERT OR UPDATE OF status, archived_at, parent_task_id
      ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION refresh_project_task_hierarchy_after_change();

    CREATE OR REPLACE FUNCTION refresh_group_task_status_from_assignments()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      affected_task_id uuid := NEW.task_id;
      affected_project_id uuid;
    BEGIN
      SELECT project_id
      INTO affected_project_id
      FROM tasks
      WHERE id = affected_task_id
        AND group_id IS NOT NULL;

      IF NOT FOUND THEN
        RETURN NULL;
      END IF;

      IF affected_project_id IS NULL THEN
        UPDATE tasks t
        SET status = CASE
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status <> 'completed'
              ) THEN 'done'
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status IN ('in_progress', 'completed', 'blocked')
              ) THEN 'in_progress'
              ELSE 'todo'
            END,
            started_at = CASE
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status IN ('in_progress', 'completed', 'blocked')
              ) THEN COALESCE(t.started_at, now())
              ELSE t.started_at
            END,
            completed_at = CASE
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status <> 'completed'
              ) THEN COALESCE(t.completed_at, now())
              ELSE NULL
            END,
            updated_at = now()
        WHERE t.id = affected_task_id
          AND t.group_id IS NOT NULL;
      ELSE
        UPDATE tasks t
        SET status_before_children = CASE
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
              )
              AND NOT EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status <> 'completed'
              ) THEN 'done'
              WHEN EXISTS (
                SELECT 1 FROM task_assignees assignment
                WHERE assignment.task_id = affected_task_id
                  AND assignment.unassigned_at IS NULL
                  AND assignment.status IN ('in_progress', 'completed', 'blocked')
              ) THEN 'in_progress'
              ELSE 'todo'
            END
        WHERE t.id = affected_task_id
          AND EXISTS (
            SELECT 1 FROM tasks child
            WHERE child.parent_task_id = affected_task_id
              AND child.archived_at IS NULL
          );
        PERFORM refresh_project_task_hierarchy(affected_task_id);
      END IF;

      RETURN NULL;
    END
    $function$;

    DO $backfill$
    DECLARE
      task_row record;
    BEGIN
      FOR task_row IN
        SELECT id FROM tasks WHERE project_id IS NOT NULL AND archived_at IS NULL
      LOOP
        PERFORM refresh_project_task_hierarchy(task_row.id);
      END LOOP;
    END
    $backfill$;
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER tasks_refresh_hierarchy_after_change ON tasks;
    DROP FUNCTION refresh_project_task_hierarchy_after_change();
    DROP TRIGGER tasks_parent_status_is_derived ON tasks;
    DROP FUNCTION prevent_manual_parent_task_status_change();
    DROP FUNCTION refresh_project_task_hierarchy(uuid);
    DROP TRIGGER tasks_parent_same_project_and_acyclic ON tasks;
    DROP FUNCTION ensure_task_parent_is_same_project_and_acyclic();
    DROP INDEX tasks_parent_task_active_idx;
    ALTER TABLE tasks
      DROP CONSTRAINT tasks_parent_project_fk,
      DROP CONSTRAINT tasks_id_project_key,
      DROP CONSTRAINT tasks_parent_not_self_check,
      DROP CONSTRAINT tasks_parent_requires_project_check,
      DROP COLUMN status_before_children,
      DROP COLUMN parent_task_id;
  `)

  pgm.sql(`
    CREATE OR REPLACE FUNCTION refresh_group_task_status_from_assignments()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      remaining_count integer;
      completed_count integer;
      started_count integer;
    BEGIN
      SELECT count(*)::integer,
        count(*) FILTER (WHERE status = 'completed')::integer,
        count(*) FILTER (WHERE status IN ('in_progress', 'completed', 'blocked'))::integer
      INTO remaining_count, completed_count, started_count
      FROM task_assignees
      WHERE task_id = NEW.task_id
        AND unassigned_at IS NULL;

      UPDATE tasks
      SET status = CASE
            WHEN remaining_count > 0 AND completed_count = remaining_count THEN 'done'
            WHEN started_count > 0 THEN 'in_progress'
            ELSE 'todo'
          END,
          completed_at = CASE
            WHEN remaining_count > 0 AND completed_count = remaining_count
              THEN COALESCE(completed_at, now())
            ELSE NULL
          END,
          updated_at = now()
      WHERE id = NEW.task_id
        AND group_id IS NOT NULL;

      RETURN NULL;
    END
    $function$;
  `)
}
