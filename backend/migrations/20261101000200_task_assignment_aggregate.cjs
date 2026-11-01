exports.up = (pgm) => {
  pgm.sql(`
    CREATE FUNCTION refresh_group_task_status_from_assignments()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      affected_task_id uuid;
    BEGIN
      IF TG_OP = 'DELETE' THEN
        affected_task_id = OLD.task_id;
      ELSE
        affected_task_id = NEW.task_id;
      END IF;

      UPDATE tasks t
      SET status = CASE
            WHEN EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
                AND ta.status <> 'completed'
            )
            THEN 'done'
            WHEN EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
                AND ta.status IN ('in_progress', 'completed', 'blocked')
            )
            THEN 'in_progress'
            ELSE 'todo'
          END,
          started_at = CASE
            WHEN EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
                AND ta.status IN ('in_progress', 'completed', 'blocked')
            )
            THEN COALESCE(t.started_at, now())
            ELSE t.started_at
          END,
          completed_at = CASE
            WHEN EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
            )
            AND NOT EXISTS (
              SELECT 1
              FROM task_assignees ta
              WHERE ta.task_id = affected_task_id
                AND ta.unassigned_at IS NULL
                AND ta.status <> 'completed'
            )
            THEN COALESCE(t.completed_at, now())
            ELSE NULL
          END,
          updated_at = now()
      WHERE t.id = affected_task_id
        AND t.group_id IS NOT NULL;

      RETURN NULL;
    END
    $function$;

    CREATE TRIGGER task_assignments_refresh_group_task_status
      AFTER INSERT OR UPDATE OF status, unassigned_at
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION refresh_group_task_status_from_assignments();

    CREATE FUNCTION end_assignments_on_project_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE task_assignees ta
        SET unassigned_at = NEW.left_at,
            status = 'unassigned'
        FROM tasks t
        WHERE ta.task_id = t.id
          AND t.project_id = NEW.project_id
          AND ta.group_id = NEW.group_id
          AND ta.user_id = NEW.user_id
          AND ta.unassigned_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_leave_ends_task_assignments
      AFTER UPDATE OF left_at ON project_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_assignments_on_project_leave();

    UPDATE tasks t
    SET status = CASE
          WHEN EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
              AND ta.status <> 'completed'
          )
          THEN 'done'
          WHEN EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
              AND ta.status IN ('in_progress', 'completed', 'blocked')
          )
          THEN 'in_progress'
          ELSE 'todo'
        END,
        started_at = CASE
          WHEN EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
              AND ta.status IN ('in_progress', 'completed', 'blocked')
          )
          THEN COALESCE(t.started_at, now())
          ELSE t.started_at
        END,
        completed_at = CASE
          WHEN EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
          )
          AND NOT EXISTS (
            SELECT 1
            FROM task_assignees ta
            WHERE ta.task_id = t.id
              AND ta.unassigned_at IS NULL
              AND ta.status <> 'completed'
          )
          THEN COALESCE(t.completed_at, now())
          ELSE NULL
        END,
        updated_at = now()
    WHERE t.group_id IS NOT NULL;
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER project_leave_ends_task_assignments ON project_memberships;
    DROP FUNCTION end_assignments_on_project_leave();
    DROP TRIGGER task_assignments_refresh_group_task_status ON task_assignees;
    DROP FUNCTION refresh_group_task_status_from_assignments();
  `)
}
