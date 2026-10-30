exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE task_assignees
      ADD COLUMN status text NOT NULL DEFAULT 'assigned'
        CHECK (status IN ('assigned', 'in_progress', 'completed', 'blocked', 'unassigned')),
      ADD COLUMN completed_at timestamptz,
      ADD CONSTRAINT task_assignees_status_completion_check
        CHECK (
          (status = 'completed' AND completed_at IS NOT NULL)
          OR (status <> 'completed')
        );

    UPDATE task_assignees
    SET status = CASE
      WHEN unassigned_at IS NOT NULL THEN 'unassigned'
      ELSE 'assigned'
    END,
        completed_at = NULL;

    CREATE OR REPLACE FUNCTION complete_task_assignment_status()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.status = 'completed' AND NEW.completed_at IS NULL THEN
        NEW.completed_at = now();
      ELSIF NEW.status <> 'completed' THEN
        NEW.completed_at = NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_assignees_set_completion_time
      BEFORE INSERT OR UPDATE OF status
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION complete_task_assignment_status();
  `)
}

exports.down = () => {
  throw new Error(
    'The task assignment status migration is irreversible because it preserves assignee completion history.',
  )
}
