exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tasks
      ADD COLUMN owner_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      ADD COLUMN archived_at timestamptz;

    UPDATE tasks
    SET owner_user_id = created_by_user_id
    WHERE group_id IS NULL;

    ALTER TABLE tasks
      DROP CONSTRAINT tasks_scope_check,
      ADD CONSTRAINT tasks_scope_check
        CHECK (
          (
            group_id IS NULL
            AND owner_user_id IS NOT NULL
            AND created_by_user_id = owner_user_id
            AND assignee_user_id IS NULL
          )
          OR
          (
            group_id IS NOT NULL
            AND owner_user_id IS NULL
          )
        ),
      ADD CONSTRAINT tasks_id_group_key
        UNIQUE (id, group_id),
      ADD CONSTRAINT tasks_id_owner_key
        UNIQUE (id, owner_user_id),
      ADD CONSTRAINT tasks_project_owner_fk
        FOREIGN KEY (project_id, owner_user_id)
        REFERENCES projects(id, owner_user_id) ON DELETE RESTRICT;

    CREATE INDEX tasks_personal_owner_status_updated_idx
      ON tasks (owner_user_id, status, updated_at DESC)
      WHERE owner_user_id IS NOT NULL;

    CREATE INDEX tasks_group_status_updated_idx
      ON tasks (group_id, status, updated_at DESC)
      WHERE group_id IS NOT NULL;

    CREATE INDEX tasks_project_status_created_idx
      ON tasks (project_id, status, created_at DESC)
      WHERE project_id IS NOT NULL;

    CREATE TABLE task_assignees (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id uuid NOT NULL,
      group_id uuid NOT NULL,
      user_id uuid NOT NULL,
      assigned_by_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      assigned_at timestamptz,
      recorded_at timestamptz NOT NULL DEFAULT now(),
      unassigned_at timestamptz,
      CONSTRAINT task_assignees_task_group_fk
        FOREIGN KEY (task_id, group_id)
        REFERENCES tasks(id, group_id) ON DELETE RESTRICT,
      CONSTRAINT task_assignees_group_user_fk
        FOREIGN KEY (group_id, user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT task_assignees_timestamp_check
        CHECK (
          unassigned_at IS NULL
          OR unassigned_at >= recorded_at
        )
    );

    CREATE UNIQUE INDEX task_assignees_one_active_user_idx
      ON task_assignees (task_id, user_id)
      WHERE unassigned_at IS NULL;

    CREATE INDEX task_assignees_active_user_tasks_idx
      ON task_assignees (user_id, task_id)
      WHERE unassigned_at IS NULL;

    INSERT INTO task_assignees (
      task_id,
      group_id,
      user_id,
      assigned_at,
      recorded_at
    )
    SELECT
      id,
      group_id,
      assignee_user_id,
      NULL,
      now()
    FROM tasks
    WHERE group_id IS NOT NULL
      AND assignee_user_id IS NOT NULL;

    CREATE FUNCTION ensure_task_assignee_is_active_member()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      member_left_at timestamptz;
    BEGIN
      IF NEW.unassigned_at IS NOT NULL THEN
        RETURN NEW;
      END IF;

      SELECT left_at
      INTO member_left_at
      FROM group_memberships
      WHERE group_id = NEW.group_id
        AND user_id = NEW.user_id
      FOR UPDATE;

      IF NOT FOUND OR member_left_at IS NOT NULL THEN
        RAISE EXCEPTION
          'An active task assignee must be an active member of the same group'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_assignees_require_active_group_member
      BEFORE INSERT OR UPDATE OF group_id, user_id, unassigned_at
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_assignee_is_active_member();

    CREATE FUNCTION end_assignments_on_group_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE task_assignees
        SET unassigned_at = NEW.left_at
        WHERE group_id = NEW.group_id
          AND user_id = NEW.user_id
          AND unassigned_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER group_leave_ends_task_assignments
      AFTER UPDATE OF left_at ON group_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_assignments_on_group_leave();
  `)
}

exports.down = () => {
  throw new Error(
    'Task ownership migration is irreversible; retain legacy assignee data and history.',
  )
}
