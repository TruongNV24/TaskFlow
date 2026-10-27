exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE task_comments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      author_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      edited_at timestamptz,
      deleted_at timestamptz,
      CONSTRAINT task_comments_id_task_key
        UNIQUE (id, task_id)
    );

    CREATE INDEX task_comments_task_created_idx
      ON task_comments (task_id, created_at DESC);

    CREATE TABLE attachments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      comment_id uuid,
      uploaded_by_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      storage_key text NOT NULL UNIQUE,
      original_filename text NOT NULL,
      content_type text NOT NULL,
      size_bytes bigint NOT NULL CHECK (size_bytes > 0),
      checksum text,
      created_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      CONSTRAINT attachments_comment_task_fk
        FOREIGN KEY (comment_id, task_id)
        REFERENCES task_comments(id, task_id) ON DELETE RESTRICT
    );

    CREATE INDEX attachments_task_created_idx
      ON attachments (task_id, created_at DESC);

    CREATE INDEX attachments_comment_idx
      ON attachments (comment_id)
      WHERE comment_id IS NOT NULL;

    CREATE TABLE activity_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      scope_owner_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      group_id uuid
        REFERENCES groups(id) ON DELETE RESTRICT,
      actor_user_id uuid
        REFERENCES users(id) ON DELETE SET NULL,
      event_type text NOT NULL,
      target_type text NOT NULL,
      target_id uuid,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT activity_logs_scope_check
        CHECK (
          (scope_owner_user_id IS NOT NULL AND group_id IS NULL)
          OR (scope_owner_user_id IS NULL AND group_id IS NOT NULL)
        )
    );

    CREATE INDEX activity_logs_group_created_idx
      ON activity_logs (group_id, created_at DESC)
      WHERE group_id IS NOT NULL;

    CREATE INDEX activity_logs_user_created_idx
      ON activity_logs (scope_owner_user_id, created_at DESC)
      WHERE scope_owner_user_id IS NOT NULL;

    CREATE FUNCTION record_group_member_departure()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      INSERT INTO activity_logs (
        group_id,
        actor_user_id,
        event_type,
        target_type,
        target_id,
        metadata
      )
      VALUES (
        NEW.group_id,
        NULL,
        'group_member_left',
        'user',
        NEW.user_id,
        jsonb_build_object('membership_left_at', NEW.left_at)
      );
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER group_member_departure_activity
      AFTER UPDATE OF left_at ON group_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION record_group_member_departure();

    CREATE FUNCTION record_task_assignment_end()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      INSERT INTO activity_logs (
        group_id,
        actor_user_id,
        event_type,
        target_type,
        target_id,
        metadata
      )
      VALUES (
        NEW.group_id,
        NULL,
        'task_assignment_ended',
        'task',
        NEW.task_id,
        jsonb_build_object(
          'assignee_user_id', NEW.user_id,
          'unassigned_at', NEW.unassigned_at
        )
      );
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_assignment_end_activity
      AFTER UPDATE OF unassigned_at ON task_assignees
      FOR EACH ROW
      WHEN (OLD.unassigned_at IS NULL AND NEW.unassigned_at IS NOT NULL)
      EXECUTE FUNCTION record_task_assignment_end();
  `)
}

exports.down = () => {
  throw new Error(
    'Task collaboration and activity migration is irreversible to preserve comments, files, and audit history.',
  )
}
