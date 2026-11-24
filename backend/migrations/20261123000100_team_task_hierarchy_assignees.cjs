exports.up = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION ensure_task_assignee_is_active_member()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      task_project_id uuid;
      task_parent_id uuid;
      team_scope_id uuid;
      member_left_at timestamptz;
    BEGIN
      IF NEW.unassigned_at IS NOT NULL THEN
        RETURN NEW;
      END IF;

      SELECT project_id, parent_task_id
      INTO task_project_id, task_parent_id
      FROM tasks
      WHERE id = NEW.task_id
        AND group_id = NEW.group_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Task Assignee scope does not match the Task'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF NEW.assignment_kind = 'legacy' THEN
        SELECT left_at
        INTO member_left_at
        FROM group_memberships
        WHERE group_id = NEW.group_id
          AND user_id = NEW.user_id
        FOR UPDATE;

        IF NOT FOUND OR member_left_at IS NOT NULL THEN
          RAISE EXCEPTION
            'A legacy active Task Assignee must be an active Team Member'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

        IF task_project_id IS NOT NULL AND NOT EXISTS (
          SELECT 1
          FROM project_access_memberships
          WHERE project_id = task_project_id
            AND user_id = NEW.user_id
            AND left_at IS NULL
        ) THEN
          RAISE EXCEPTION
            'A legacy Project Task Assignee must have Project access'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

      ELSIF NEW.assignment_kind = 'direct' THEN
        IF NEW.team_id IS NOT NULL OR task_project_id IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM project_access_memberships
             WHERE project_id = task_project_id
               AND user_id = NEW.user_id
               AND left_at IS NULL
             FOR UPDATE
           )
           OR EXISTS (
             SELECT 1
             FROM project_team_members ptm
             JOIN project_teams pt
               ON pt.project_id = ptm.project_id
              AND pt.team_id = ptm.team_id
              AND pt.left_at IS NULL
             WHERE ptm.project_id = task_project_id
               AND ptm.user_id = NEW.user_id
               AND ptm.left_at IS NULL
           ) THEN
          RAISE EXCEPTION
            'A direct Project Assignee must have independent active Project access'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

      ELSIF NEW.assignment_kind = 'team' THEN
        IF NEW.team_id IS NULL OR task_project_id IS NULL THEN
          RAISE EXCEPTION
            'A Team Assignee must belong to a Project Task'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

        WITH RECURSIVE team_scope(task_id, parent_task_id, depth) AS (
          SELECT id, parent_task_id, 0
          FROM tasks
          WHERE id = NEW.task_id
            AND project_id = task_project_id
            AND group_id = NEW.group_id
            AND archived_at IS NULL
          UNION ALL
          SELECT parent.id, parent.parent_task_id, team_scope.depth + 1
          FROM tasks parent
          JOIN team_scope
            ON parent.id = team_scope.parent_task_id
          WHERE team_scope.depth < 100
            AND parent.project_id = task_project_id
            AND parent.group_id = NEW.group_id
            AND parent.archived_at IS NULL
        )
        SELECT tta.team_id
        INTO team_scope_id
        FROM team_scope scope
        JOIN task_team_assignments tta
          ON tta.task_id = scope.task_id
         AND tta.project_id = task_project_id
         AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
         AND tta.released_at IS NULL
        JOIN project_teams pt
          ON pt.project_id = tta.project_id
         AND pt.team_id = tta.team_id
         AND pt.left_at IS NULL
        JOIN project_team_invitations pti
          ON pti.id = pt.accepted_invitation_id
         AND pti.project_id = pt.project_id
         AND pti.team_id = pt.team_id
         AND pti.status = 'ACCEPTED'
        ORDER BY scope.depth
        LIMIT 1;

        IF team_scope_id IS NULL OR team_scope_id IS DISTINCT FROM NEW.team_id
           OR NOT EXISTS (
             SELECT 1
             FROM project_team_members ptm
             JOIN project_access_memberships pam
               ON pam.project_id = ptm.project_id
              AND pam.user_id = ptm.user_id
              AND pam.left_at IS NULL
             JOIN group_memberships gm
               ON gm.group_id = ptm.team_id
              AND gm.user_id = ptm.user_id
              AND gm.left_at IS NULL
             JOIN project_teams pt
               ON pt.project_id = ptm.project_id
              AND pt.team_id = ptm.team_id
              AND pt.left_at IS NULL
             WHERE ptm.project_id = task_project_id
               AND ptm.team_id = NEW.team_id
               AND ptm.user_id = NEW.user_id
               AND ptm.left_at IS NULL
           ) THEN
          RAISE EXCEPTION
            'A Team Assignee must be an active Project Team Member on an active inherited Team Assignment'
            USING ERRCODE = 'foreign_key_violation';
        END IF;
      END IF;

      RETURN NEW;
    END
    $function$;

    DROP TRIGGER IF EXISTS task_assignees_require_active_group_member
      ON task_assignees;

    CREATE TRIGGER task_assignees_require_active_group_member
      BEFORE INSERT OR UPDATE OF group_id, team_id, user_id,
        assignment_kind, unassigned_at
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_assignee_is_active_member();
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION ensure_task_assignee_is_active_member()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      task_project_id uuid;
      member_left_at timestamptz;
    BEGIN
      IF NEW.unassigned_at IS NOT NULL THEN
        RETURN NEW;
      END IF;

      SELECT project_id
      INTO task_project_id
      FROM tasks
      WHERE id = NEW.task_id
        AND group_id = NEW.group_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Task Assignee scope does not match the Task'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      IF NEW.assignment_kind = 'legacy' THEN
        SELECT left_at
        INTO member_left_at
        FROM group_memberships
        WHERE group_id = NEW.group_id
          AND user_id = NEW.user_id
        FOR UPDATE;

        IF NOT FOUND OR member_left_at IS NOT NULL THEN
          RAISE EXCEPTION
            'A legacy active Task Assignee must be an active Team Member'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

        IF task_project_id IS NOT NULL AND NOT EXISTS (
          SELECT 1
          FROM project_access_memberships
          WHERE project_id = task_project_id
            AND user_id = NEW.user_id
            AND left_at IS NULL
        ) THEN
          RAISE EXCEPTION
            'A legacy Project Task Assignee must have Project access'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

      ELSIF NEW.assignment_kind = 'direct' THEN
        IF NEW.team_id IS NOT NULL OR task_project_id IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM project_access_memberships
             WHERE project_id = task_project_id
               AND user_id = NEW.user_id
               AND left_at IS NULL
             FOR UPDATE
           ) THEN
          RAISE EXCEPTION
            'A direct Project Assignee must have active Project access'
            USING ERRCODE = 'foreign_key_violation';
        END IF;

      ELSIF NEW.assignment_kind = 'team' THEN
        IF NEW.team_id IS NULL OR task_project_id IS NULL
           OR NOT EXISTS (
             SELECT 1
             FROM project_access_memberships
             WHERE project_id = task_project_id
               AND user_id = NEW.user_id
               AND left_at IS NULL
             FOR UPDATE
           )
           OR NOT EXISTS (
             SELECT 1
             FROM project_team_members ptm
             JOIN task_team_assignments tta
               ON tta.project_id = ptm.project_id
              AND tta.team_id = ptm.team_id
              AND tta.task_id = NEW.task_id
             JOIN tasks team_task
               ON team_task.id = tta.task_id
             WHERE ptm.project_id = task_project_id
               AND ptm.team_id = NEW.team_id
               AND ptm.user_id = NEW.user_id
               AND ptm.left_at IS NULL
               AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
               AND tta.released_at IS NULL
               AND team_task.archived_at IS NULL
           ) THEN
          RAISE EXCEPTION
            'A Team Assignee must be an active Project Team Member on an accepted Task Team Assignment'
            USING ERRCODE = 'foreign_key_violation';
        END IF;
      END IF;

      RETURN NEW;
    END
    $function$;

    DROP TRIGGER IF EXISTS task_assignees_require_active_group_member
      ON task_assignees;

    CREATE TRIGGER task_assignees_require_active_group_member
      BEFORE INSERT OR UPDATE OF group_id, team_id, user_id,
        assignment_kind, unassigned_at
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_assignee_is_active_member();
  `)
}
