exports.up = (pgm) => {
  pgm.sql(`
    DO $preflight$
    BEGIN
      IF to_regclass('public.project_access_memberships') IS NOT NULL
         OR to_regclass('public.project_team_invitations') IS NOT NULL
         OR to_regclass('public.project_teams') IS NOT NULL
         OR to_regclass('public.project_team_members') IS NOT NULL
         OR to_regclass('public.task_team_assignments') IS NOT NULL
         OR EXISTS (
           SELECT 1
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'task_assignees'
             AND column_name IN ('team_id', 'assignment_kind')
         )
         OR EXISTS (
           SELECT 1
           FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'projects'
             AND column_name = 'project_manager_user_id'
         )
      THEN
        RAISE EXCEPTION 'Team participation migration objects already exist';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM project_memberships pm
        LEFT JOIN projects p ON p.id = pm.project_id
        LEFT JOIN group_memberships gm
          ON gm.group_id = pm.group_id AND gm.user_id = pm.user_id
        WHERE pm.left_at IS NULL
          AND (
            p.id IS NULL
            OR gm.user_id IS NULL
            OR gm.left_at IS NOT NULL
            OR p.group_id IS DISTINCT FROM pm.group_id
          )
      ) THEN
        RAISE EXCEPTION
          'Unsafe active project_memberships found; reconcile before migration';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM project_memberships
        WHERE left_at IS NULL
        GROUP BY project_id, user_id
        HAVING count(*) > 1
      ) THEN
        RAISE EXCEPTION
          'Duplicate active Project Memberships found; reconcile before migration';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM task_assignees ta
        JOIN tasks t ON t.id = ta.task_id
        WHERE ta.unassigned_at IS NULL
          AND (
            ta.group_id IS DISTINCT FROM t.group_id
            OR (
              t.project_id IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM group_memberships gm
                WHERE gm.group_id = ta.group_id
                  AND gm.user_id = ta.user_id
                  AND gm.left_at IS NULL
              )
            )
            OR (
              t.project_id IS NOT NULL
              AND NOT EXISTS (
                SELECT 1
                FROM project_memberships pm
                WHERE pm.project_id = t.project_id
                  AND pm.group_id = t.group_id
                  AND pm.user_id = ta.user_id
                  AND pm.left_at IS NULL
              )
            )
          )
      ) THEN
        RAISE EXCEPTION
          'Unsafe active Task Assignee found; reconcile before migration';
      END IF;
    END
    $preflight$;

    ALTER TABLE projects
      ADD COLUMN project_manager_user_id uuid;

    UPDATE projects
    SET project_manager_user_id = COALESCE(owner_user_id, created_by_user_id);

    ALTER TABLE projects
      ALTER COLUMN project_manager_user_id SET NOT NULL,
      ADD CONSTRAINT projects_project_manager_user_fk
        FOREIGN KEY (project_manager_user_id)
        REFERENCES users(id) ON DELETE RESTRICT;

    CREATE TABLE project_access_memberships (
      project_id uuid NOT NULL
        REFERENCES projects(id) ON DELETE RESTRICT,
      user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      role text NOT NULL DEFAULT 'member'
        CHECK (role IN ('admin', 'member')),
      joined_at timestamptz NOT NULL DEFAULT now(),
      left_at timestamptz,
      PRIMARY KEY (project_id, user_id),
      CONSTRAINT project_access_memberships_left_at_check
        CHECK (left_at IS NULL OR left_at >= joined_at)
    );

    INSERT INTO project_access_memberships (
      project_id, user_id, role, joined_at, left_at
    )
    SELECT
      p.id,
      p.project_manager_user_id,
      'admin',
      p.created_at,
      NULL
    FROM projects p
    ON CONFLICT (project_id, user_id) DO NOTHING;

    INSERT INTO project_access_memberships (
      project_id, user_id, role, joined_at, left_at
    )
    SELECT
      pm.project_id,
      pm.user_id,
      CASE
        WHEN pm.user_id = p.project_manager_user_id THEN 'admin'
        ELSE pm.role
      END,
      pm.joined_at,
      NULL
    FROM project_memberships pm
    JOIN projects p
      ON p.id = pm.project_id
     AND p.group_id = pm.group_id
    JOIN group_memberships gm
      ON gm.group_id = pm.group_id
     AND gm.user_id = pm.user_id
     AND gm.left_at IS NULL
    WHERE pm.left_at IS NULL
    ON CONFLICT (project_id, user_id) DO UPDATE
      SET role = CASE
            WHEN project_access_memberships.role = 'admin'
              OR EXCLUDED.role = 'admin'
              THEN 'admin'
            ELSE 'member'
          END,
          joined_at = LEAST(
            project_access_memberships.joined_at,
            EXCLUDED.joined_at
          ),
          left_at = NULL;

    CREATE INDEX project_access_memberships_user_projects_idx
      ON project_access_memberships (user_id, project_id)
      WHERE left_at IS NULL;

    CREATE OR REPLACE FUNCTION set_project_manager_on_insert()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.project_manager_user_id IS NULL THEN
        NEW.project_manager_user_id :=
          COALESCE(NEW.owner_user_id, NEW.created_by_user_id);
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER projects_set_project_manager
      BEFORE INSERT ON projects
      FOR EACH ROW
      EXECUTE FUNCTION set_project_manager_on_insert();

    CREATE OR REPLACE FUNCTION add_project_manager_access_on_insert()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      INSERT INTO project_access_memberships (
        project_id, user_id, role, joined_at
      )
      VALUES (
        NEW.id, NEW.project_manager_user_id, 'admin', now()
      )
      ON CONFLICT (project_id, user_id) DO NOTHING;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER projects_add_project_manager_access
      AFTER INSERT ON projects
      FOR EACH ROW
      EXECUTE FUNCTION add_project_manager_access_on_insert();

    CREATE OR REPLACE FUNCTION require_active_project_manager_access()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.project_manager_user_id IS DISTINCT FROM OLD.project_manager_user_id
         AND NOT EXISTS (
           SELECT 1
           FROM project_access_memberships
           WHERE project_id = NEW.id
             AND user_id = NEW.project_manager_user_id
             AND left_at IS NULL
         ) THEN
        RAISE EXCEPTION
          'Project Manager must have active Project access'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER projects_require_active_project_manager
      BEFORE UPDATE OF project_manager_user_id ON projects
      FOR EACH ROW
      EXECUTE FUNCTION require_active_project_manager_access();

    CREATE OR REPLACE FUNCTION prevent_project_manager_access_end()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL
         AND NEW.left_at IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM projects
           WHERE id = NEW.project_id
             AND project_manager_user_id = NEW.user_id
         ) THEN
        RAISE EXCEPTION
          'Transfer Project Manager before ending their Project access'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_access_prevents_manager_leave
      BEFORE UPDATE OF left_at ON project_access_memberships
      FOR EACH ROW
      EXECUTE FUNCTION prevent_project_manager_access_end();

    CREATE TABLE project_team_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL,
      team_id uuid NOT NULL,
      invited_by_user_id uuid NOT NULL,
      responded_by_user_id uuid,
      cancelled_by_user_id uuid,
      status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')),
      expires_at timestamptz NOT NULL,
      responded_at timestamptz,
      cancelled_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT project_team_invitations_project_fk
        FOREIGN KEY (project_id)
        REFERENCES projects(id) ON DELETE RESTRICT,
      CONSTRAINT project_team_invitations_team_fk
        FOREIGN KEY (team_id)
        REFERENCES groups(id) ON DELETE RESTRICT,
      CONSTRAINT project_team_invitations_inviter_access_fk
        FOREIGN KEY (project_id, invited_by_user_id)
        REFERENCES project_access_memberships(project_id, user_id)
        ON DELETE RESTRICT,
      CONSTRAINT project_team_invitations_responder_team_member_fk
        FOREIGN KEY (team_id, responded_by_user_id)
        REFERENCES group_memberships(group_id, user_id)
        ON DELETE RESTRICT,
      CONSTRAINT project_team_invitations_canceller_user_fk
        FOREIGN KEY (cancelled_by_user_id)
        REFERENCES users(id) ON DELETE RESTRICT,
      CONSTRAINT project_team_invitations_expiry_check
        CHECK (expires_at > created_at),
      CONSTRAINT project_team_invitations_state_check
        CHECK (
          (
            status = 'PENDING'
            AND responded_by_user_id IS NULL
            AND responded_at IS NULL
            AND cancelled_by_user_id IS NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status IN ('ACCEPTED', 'REJECTED')
            AND responded_by_user_id IS NOT NULL
            AND responded_at IS NOT NULL
            AND cancelled_by_user_id IS NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status = 'CANCELLED'
            AND responded_by_user_id IS NULL
            AND responded_at IS NULL
            AND cancelled_at IS NOT NULL
          )
        )
    );

    CREATE UNIQUE INDEX project_team_invitations_pending_unique
      ON project_team_invitations (project_id, team_id)
      WHERE status = 'PENDING';

    CREATE INDEX project_team_invitations_team_status_idx
      ON project_team_invitations (team_id, status, created_at DESC);

    CREATE INDEX project_team_invitations_project_status_idx
      ON project_team_invitations (project_id, status, created_at DESC);

    CREATE TABLE project_teams (
      project_id uuid NOT NULL
        REFERENCES projects(id) ON DELETE RESTRICT,
      team_id uuid NOT NULL
        REFERENCES groups(id) ON DELETE RESTRICT,
      accepted_invitation_id uuid NOT NULL UNIQUE
        REFERENCES project_team_invitations(id) ON DELETE RESTRICT,
      responsibility text NOT NULL DEFAULT '',
      joined_at timestamptz NOT NULL DEFAULT now(),
      left_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (project_id, team_id),
      CONSTRAINT project_teams_left_at_check
        CHECK (left_at IS NULL OR left_at >= joined_at)
    );

    CREATE INDEX project_teams_active_team_projects_idx
      ON project_teams (team_id, project_id)
      WHERE left_at IS NULL;

    CREATE TABLE project_team_members (
      project_id uuid NOT NULL,
      team_id uuid NOT NULL,
      user_id uuid NOT NULL,
      joined_at timestamptz NOT NULL DEFAULT now(),
      left_at timestamptz,
      PRIMARY KEY (project_id, team_id, user_id),
      CONSTRAINT project_team_members_project_team_fk
        FOREIGN KEY (project_id, team_id)
        REFERENCES project_teams(project_id, team_id) ON DELETE RESTRICT,
      CONSTRAINT project_team_members_team_user_fk
        FOREIGN KEY (team_id, user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT project_team_members_project_user_fk
        FOREIGN KEY (project_id, user_id)
        REFERENCES project_access_memberships(project_id, user_id)
        ON DELETE RESTRICT,
      CONSTRAINT project_team_members_left_at_check
        CHECK (left_at IS NULL OR left_at >= joined_at)
    );

    CREATE INDEX project_team_members_user_projects_idx
      ON project_team_members (user_id, project_id, team_id)
      WHERE left_at IS NULL;

    ALTER TABLE project_teams
      ADD COLUMN project_team_leader_user_id uuid,
      ADD CONSTRAINT project_teams_leader_membership_fk
        FOREIGN KEY (project_id, team_id, project_team_leader_user_id)
        REFERENCES project_team_members(project_id, team_id, user_id)
        ON DELETE RESTRICT;

    ALTER TABLE tasks
      ADD CONSTRAINT tasks_id_project_team_assignment_key
        UNIQUE (id, project_id);

    CREATE TABLE task_team_assignments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id uuid NOT NULL,
      project_id uuid NOT NULL,
      team_id uuid NOT NULL,
      assigned_by_user_id uuid NOT NULL,
      accepted_by_user_id uuid,
      cancelled_by_user_id uuid,
      status text NOT NULL DEFAULT 'PENDING'
        CHECK (
          status IN (
            'PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'
          )
        ),
      assigned_at timestamptz NOT NULL DEFAULT now(),
      accepted_at timestamptz,
      completed_at timestamptz,
      cancelled_at timestamptz,
      released_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT task_team_assignments_task_project_fk
        FOREIGN KEY (task_id, project_id)
        REFERENCES tasks(id, project_id) ON DELETE RESTRICT,
      CONSTRAINT task_team_assignments_project_team_fk
        FOREIGN KEY (project_id, team_id)
        REFERENCES project_teams(project_id, team_id) ON DELETE RESTRICT,
      CONSTRAINT task_team_assignments_assigner_fk
        FOREIGN KEY (assigned_by_user_id)
        REFERENCES users(id) ON DELETE RESTRICT,
      CONSTRAINT task_team_assignments_acceptor_membership_fk
        FOREIGN KEY (project_id, team_id, accepted_by_user_id)
        REFERENCES project_team_members(project_id, team_id, user_id)
        ON DELETE RESTRICT,
      CONSTRAINT task_team_assignments_canceller_fk
        FOREIGN KEY (cancelled_by_user_id)
        REFERENCES users(id) ON DELETE RESTRICT,
      CONSTRAINT task_team_assignments_state_check
        CHECK (
          (
            status = 'PENDING'
            AND accepted_by_user_id IS NULL
            AND accepted_at IS NULL
            AND completed_at IS NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status IN ('ACCEPTED', 'IN_PROGRESS')
            AND accepted_by_user_id IS NOT NULL
            AND accepted_at IS NOT NULL
            AND completed_at IS NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status = 'COMPLETED'
            AND accepted_by_user_id IS NOT NULL
            AND accepted_at IS NOT NULL
            AND completed_at IS NOT NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status = 'CANCELLED'
            AND completed_at IS NULL
            AND cancelled_at IS NOT NULL
          )
        ),
      CONSTRAINT task_team_assignments_timestamp_check
        CHECK (
          (accepted_at IS NULL OR accepted_at >= assigned_at)
          AND (completed_at IS NULL OR completed_at >= assigned_at)
          AND (cancelled_at IS NULL OR cancelled_at >= assigned_at)
          AND (released_at IS NULL OR released_at >= assigned_at)
        )
    );

    CREATE UNIQUE INDEX task_team_assignments_one_active_team_idx
      ON task_team_assignments (task_id, team_id)
      WHERE status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS');

    CREATE INDEX task_team_assignments_team_status_idx
      ON task_team_assignments (team_id, status, assigned_at DESC);

    CREATE INDEX task_team_assignments_project_task_idx
      ON task_team_assignments (project_id, task_id);

    ALTER TABLE task_assignees
      ADD COLUMN team_id uuid,
      ADD COLUMN assignment_kind text NOT NULL DEFAULT 'legacy',
      ADD CONSTRAINT task_assignees_assignment_kind_check
        CHECK (
          (assignment_kind IN ('legacy', 'direct') AND team_id IS NULL)
          OR (assignment_kind = 'team' AND team_id IS NOT NULL)
        ),
      ADD CONSTRAINT task_assignees_team_fk
        FOREIGN KEY (team_id)
        REFERENCES groups(id) ON DELETE RESTRICT,
      ADD CONSTRAINT task_assignees_user_fk
        FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE RESTRICT;

    ALTER TABLE task_assignees
      DROP CONSTRAINT task_assignees_group_user_fk;

    CREATE INDEX task_assignees_team_active_idx
      ON task_assignees (team_id, user_id, task_id)
      WHERE team_id IS NOT NULL AND unassigned_at IS NULL;

    CREATE OR REPLACE FUNCTION sync_legacy_project_access_membership()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      target_role text;
    BEGIN
      IF pg_trigger_depth() > 1 THEN
        RETURN NEW;
      END IF;

      IF NEW.left_at IS NULL THEN
        SELECT CASE
          WHEN NEW.user_id = p.project_manager_user_id THEN 'admin'
          ELSE NEW.role
        END
        INTO target_role
        FROM projects p
        WHERE p.id = NEW.project_id
          AND p.group_id = NEW.group_id;

        IF target_role IS NULL THEN
          RETURN NEW;
        END IF;

        INSERT INTO project_access_memberships (
          project_id, user_id, role, joined_at, left_at
        )
        VALUES (
          NEW.project_id, NEW.user_id, target_role, NEW.joined_at, NULL
        )
        ON CONFLICT (project_id, user_id)
        DO UPDATE SET
          role = CASE
            WHEN project_access_memberships.role = 'admin'
              OR EXCLUDED.role = 'admin'
              THEN 'admin'
            ELSE 'member'
          END,
          joined_at = EXCLUDED.joined_at,
          left_at = NULL;
      ELSE
        UPDATE project_access_memberships
        SET left_at = NEW.left_at
        WHERE project_id = NEW.project_id
          AND user_id = NEW.user_id
          AND left_at IS NULL;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER legacy_project_membership_syncs_project_access
      AFTER INSERT OR UPDATE OF role, joined_at, left_at
      ON project_memberships
      FOR EACH ROW
      EXECUTE FUNCTION sync_legacy_project_access_membership();

    CREATE OR REPLACE FUNCTION sync_project_access_to_legacy_membership()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      legacy_group_id uuid;
      legacy_role text;
    BEGIN
      IF pg_trigger_depth() > 1 THEN
        RETURN NEW;
      END IF;

      SELECT p.group_id
      INTO legacy_group_id
      FROM projects p
      WHERE p.id = NEW.project_id;

      IF legacy_group_id IS NULL OR NOT EXISTS (
        SELECT 1
        FROM group_memberships gm
        WHERE gm.group_id = legacy_group_id
          AND gm.user_id = NEW.user_id
          AND gm.left_at IS NULL
      ) THEN
        RETURN NEW;
      END IF;

      legacy_role := CASE
        WHEN NEW.role = 'admin' THEN 'admin'
        ELSE 'member'
      END;

      IF NEW.left_at IS NULL THEN
        INSERT INTO project_memberships (
          group_id, project_id, user_id, role, joined_at, left_at
        )
        VALUES (
          legacy_group_id, NEW.project_id, NEW.user_id,
          legacy_role, NEW.joined_at, NULL
        )
        ON CONFLICT (group_id, project_id, user_id)
        DO UPDATE SET
          role = EXCLUDED.role,
          joined_at = EXCLUDED.joined_at,
          left_at = NULL
        WHERE project_memberships.left_at IS NOT NULL;
      ELSE
        UPDATE project_memberships
        SET left_at = NEW.left_at
        WHERE group_id = legacy_group_id
          AND project_id = NEW.project_id
          AND user_id = NEW.user_id
          AND left_at IS NULL;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_access_syncs_legacy_membership
      AFTER INSERT OR UPDATE OF role, joined_at, left_at
      ON project_access_memberships
      FOR EACH ROW
      EXECUTE FUNCTION sync_project_access_to_legacy_membership();

    CREATE OR REPLACE FUNCTION validate_project_team_invitation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      project_manager_id uuid;
      leader_role text;
      project_archived_at timestamptz;
    BEGIN
      IF TG_OP = 'INSERT' AND NEW.status <> 'PENDING' THEN
        RAISE EXCEPTION 'A new Team invitation must be PENDING'
          USING ERRCODE = 'check_violation';
      END IF;

      IF TG_OP = 'INSERT' THEN
        SELECT p.project_manager_user_id, p.archived_at
        INTO project_manager_id, project_archived_at
        FROM projects p
        WHERE p.id = NEW.project_id
        FOR UPDATE;

        IF NOT FOUND OR project_archived_at IS NOT NULL THEN
          RAISE EXCEPTION 'A Team invitation requires an active Project'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.invited_by_user_id <> project_manager_id OR NOT EXISTS (
          SELECT 1
          FROM project_access_memberships
          WHERE project_id = NEW.project_id
            AND user_id = NEW.invited_by_user_id
            AND left_at IS NULL
        ) THEN
          RAISE EXCEPTION 'Only the active Project Manager may invite a Team'
            USING ERRCODE = 'insufficient_privilege';
        END IF;

        IF EXISTS (
          SELECT 1
          FROM project_teams
          WHERE project_id = NEW.project_id
            AND team_id = NEW.team_id
            AND left_at IS NULL
        ) THEN
          RAISE EXCEPTION 'The Team already participates in this Project'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;

      IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
        IF OLD.status <> 'PENDING'
           OR NEW.status NOT IN ('ACCEPTED', 'REJECTED', 'CANCELLED') THEN
          RAISE EXCEPTION 'Invalid Team invitation state transition'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.status IN ('ACCEPTED', 'REJECTED') THEN
          IF NEW.expires_at <= now() THEN
            RAISE EXCEPTION 'The Team invitation has expired'
              USING ERRCODE = 'check_violation';
          END IF;

          SELECT role
          INTO leader_role
          FROM group_memberships
          WHERE group_id = NEW.team_id
            AND user_id = NEW.responded_by_user_id
            AND left_at IS NULL
          FOR UPDATE;

          IF NOT FOUND OR leader_role <> 'owner' THEN
            RAISE EXCEPTION 'Only the active Team Leader may respond'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
        END IF;

        IF NEW.status = 'CANCELLED'
           AND NEW.cancelled_by_user_id IS NOT NULL THEN
          SELECT p.project_manager_user_id
          INTO project_manager_id
          FROM projects p
          WHERE p.id = NEW.project_id;

          IF NEW.cancelled_by_user_id <> project_manager_id THEN
            RAISE EXCEPTION 'Only the Project Manager may cancel an invitation'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
        END IF;
      END IF;

      IF TG_OP = 'UPDATE'
         AND OLD.status <> 'PENDING'
         AND (
           NEW.project_id IS DISTINCT FROM OLD.project_id
           OR NEW.team_id IS DISTINCT FROM OLD.team_id
           OR NEW.invited_by_user_id IS DISTINCT FROM OLD.invited_by_user_id
           OR NEW.responded_by_user_id IS DISTINCT FROM OLD.responded_by_user_id
           OR NEW.cancelled_by_user_id IS DISTINCT FROM OLD.cancelled_by_user_id
           OR NEW.responded_at IS DISTINCT FROM OLD.responded_at
           OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
           OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
         ) THEN
        RAISE EXCEPTION 'A resolved Team invitation is immutable'
          USING ERRCODE = 'check_violation';
      END IF;

      IF EXISTS (
        SELECT 1
        FROM projects
        WHERE id = NEW.project_id
          AND archived_at IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'An archived Project cannot accept a Team'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_team_invitation_guard
      BEFORE INSERT OR UPDATE OF status, invited_by_user_id, responded_by_user_id,
        cancelled_by_user_id, expires_at
      ON project_team_invitations
      FOR EACH ROW
      EXECUTE FUNCTION validate_project_team_invitation();

    CREATE OR REPLACE FUNCTION validate_project_team_acceptance()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      invitation_row project_team_invitations%ROWTYPE;
    BEGIN
      SELECT *
      INTO invitation_row
      FROM project_team_invitations
      WHERE id = NEW.accepted_invitation_id
      FOR UPDATE;

      IF NOT FOUND
         OR invitation_row.status <> 'ACCEPTED'
         OR invitation_row.project_id <> NEW.project_id
         OR invitation_row.team_id <> NEW.team_id THEN
        RAISE EXCEPTION
          'A Project Team must reference its matching accepted invitation'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_teams_require_accepted_invitation
      BEFORE INSERT OR UPDATE OF accepted_invitation_id, project_id, team_id
      ON project_teams
      FOR EACH ROW
      EXECUTE FUNCTION validate_project_team_acceptance();

    CREATE OR REPLACE FUNCTION activate_project_team_after_acceptance()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.status IS DISTINCT FROM NEW.status
         AND NEW.status = 'ACCEPTED' THEN
        INSERT INTO project_teams (
          project_id, team_id, accepted_invitation_id, joined_at
        )
        VALUES (
          NEW.project_id, NEW.team_id, NEW.id, COALESCE(NEW.responded_at, now())
        )
        ON CONFLICT (project_id, team_id)
        DO UPDATE SET
          accepted_invitation_id = EXCLUDED.accepted_invitation_id,
          joined_at = EXCLUDED.joined_at,
          left_at = NULL,
          project_team_leader_user_id = NULL,
          updated_at = now();
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER accepted_project_team_invitation_activates_team
      AFTER UPDATE OF status ON project_team_invitations
      FOR EACH ROW
      EXECUTE FUNCTION activate_project_team_after_acceptance();

    CREATE OR REPLACE FUNCTION require_active_project_team_member()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      team_left_at timestamptz;
      membership_left_at timestamptz;
      access_left_at timestamptz;
    BEGIN
      IF NEW.left_at IS NOT NULL THEN
        RETURN NEW;
      END IF;

      SELECT left_at
      INTO team_left_at
      FROM project_teams
      WHERE project_id = NEW.project_id
        AND team_id = NEW.team_id
      FOR UPDATE;

      IF NOT FOUND OR team_left_at IS NOT NULL THEN
        RAISE EXCEPTION 'Project Team Member requires an active Project Team'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      SELECT left_at
      INTO membership_left_at
      FROM group_memberships
      WHERE group_id = NEW.team_id
        AND user_id = NEW.user_id
      FOR UPDATE;

      IF NOT FOUND OR membership_left_at IS NOT NULL THEN
        RAISE EXCEPTION 'Project Team Member must be an active Team Member'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      SELECT left_at
      INTO access_left_at
      FROM project_access_memberships
      WHERE project_id = NEW.project_id
        AND user_id = NEW.user_id
      FOR UPDATE;

      IF NOT FOUND OR access_left_at IS NOT NULL THEN
        RAISE EXCEPTION 'Project Team Member must have active Project access'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_team_members_require_active_memberships
      BEFORE INSERT OR UPDATE OF project_id, team_id, user_id, left_at
      ON project_team_members
      FOR EACH ROW
      EXECUTE FUNCTION require_active_project_team_member();

    CREATE OR REPLACE FUNCTION require_active_project_team_leader()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      member_left_at timestamptz;
    BEGIN
      IF NEW.project_team_leader_user_id IS NULL THEN
        RETURN NEW;
      END IF;

      IF NEW.left_at IS NOT NULL THEN
        NEW.project_team_leader_user_id := NULL;
        RETURN NEW;
      END IF;

      SELECT left_at
      INTO member_left_at
      FROM project_team_members
      WHERE project_id = NEW.project_id
        AND team_id = NEW.team_id
        AND user_id = NEW.project_team_leader_user_id
      FOR UPDATE;

      IF NOT FOUND OR member_left_at IS NOT NULL THEN
        RAISE EXCEPTION
          'Project Team Leader must be an active member of this Project Team'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_teams_require_active_leader
      BEFORE INSERT OR UPDATE OF project_team_leader_user_id, left_at
      ON project_teams
      FOR EACH ROW
      EXECUTE FUNCTION require_active_project_team_leader();

    CREATE OR REPLACE FUNCTION end_project_team_membership()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE project_teams
        SET project_team_leader_user_id = NULL,
            updated_at = now()
        WHERE project_id = NEW.project_id
          AND team_id = NEW.team_id
          AND project_team_leader_user_id = NEW.user_id;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_team_member_leave_clears_leader
      AFTER UPDATE OF left_at ON project_team_members
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_project_team_membership();

    CREATE OR REPLACE FUNCTION end_project_team_on_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE project_team_members
        SET left_at = NEW.left_at
        WHERE project_id = NEW.project_id
          AND team_id = NEW.team_id
          AND left_at IS NULL;

        UPDATE task_assignees ta
        SET unassigned_at = NEW.left_at,
            status = 'unassigned'
        FROM task_team_assignments tta
        WHERE ta.task_id = tta.task_id
          AND ta.team_id = NEW.team_id
          AND tta.project_id = NEW.project_id
          AND tta.team_id = NEW.team_id
          AND tta.status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
          AND ta.unassigned_at IS NULL;

        UPDATE task_team_assignments
        SET status = 'CANCELLED',
            cancelled_at = GREATEST(NEW.left_at, assigned_at),
            released_at = GREATEST(NEW.left_at, assigned_at),
            updated_at = now()
        WHERE project_id = NEW.project_id
          AND team_id = NEW.team_id
          AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS');

        UPDATE project_team_invitations
        SET status = 'CANCELLED',
            cancelled_by_user_id = NULL,
            cancelled_at = NEW.left_at,
            updated_at = now()
        WHERE project_id = NEW.project_id
          AND team_id = NEW.team_id
          AND status = 'PENDING';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_team_leave_ends_participation
      AFTER UPDATE OF left_at ON project_teams
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_project_team_on_leave();

    CREATE OR REPLACE FUNCTION end_team_member_project_participation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE project_team_members
        SET left_at = NEW.left_at
        WHERE team_id = NEW.group_id
          AND user_id = NEW.user_id
          AND left_at IS NULL;

        UPDATE task_assignees
        SET unassigned_at = NEW.left_at,
            status = 'unassigned'
        WHERE team_id = NEW.group_id
          AND user_id = NEW.user_id
          AND assignment_kind = 'team'
          AND unassigned_at IS NULL;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER team_member_leave_ends_project_team_participation
      AFTER UPDATE OF left_at ON group_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_team_member_project_participation();

    CREATE OR REPLACE FUNCTION end_project_access_participation()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE project_team_members
        SET left_at = NEW.left_at
        WHERE project_id = NEW.project_id
          AND user_id = NEW.user_id
          AND left_at IS NULL;

        UPDATE task_assignees ta
        SET unassigned_at = NEW.left_at,
            status = 'unassigned'
        FROM tasks t
        WHERE t.id = ta.task_id
          AND t.project_id = NEW.project_id
          AND ta.user_id = NEW.user_id
          AND ta.unassigned_at IS NULL;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_access_leave_ends_assignments
      AFTER UPDATE OF left_at ON project_access_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION end_project_access_participation();

    CREATE OR REPLACE FUNCTION guard_project_team_assignment()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      current_status text;
      manager_user_id uuid;
      leader_user_id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
          RAISE EXCEPTION 'A new Task Team Assignment must be PENDING'
            USING ERRCODE = 'check_violation';
        END IF;

        SELECT project_manager_user_id
        INTO manager_user_id
        FROM projects
        WHERE id = NEW.project_id
          AND archived_at IS NULL
        FOR UPDATE;

        IF NOT FOUND OR manager_user_id <> NEW.assigned_by_user_id THEN
          RAISE EXCEPTION 'Only the Project Manager may assign a Task to a Team'
            USING ERRCODE = 'insufficient_privilege';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM project_teams
          WHERE project_id = NEW.project_id
            AND team_id = NEW.team_id
            AND left_at IS NULL
        ) OR NOT EXISTS (
          SELECT 1
          FROM tasks
          WHERE id = NEW.task_id
            AND project_id = NEW.project_id
            AND archived_at IS NULL
        ) THEN
          RAISE EXCEPTION
            'Task Team Assignment requires an active Project Team and Task'
            USING ERRCODE = 'check_violation';
        END IF;

        RETURN NEW;
      END IF;

      IF NEW.task_id IS DISTINCT FROM OLD.task_id
         OR NEW.project_id IS DISTINCT FROM OLD.project_id
         OR NEW.team_id IS DISTINCT FROM OLD.team_id
         OR NEW.assigned_by_user_id IS DISTINCT FROM OLD.assigned_by_user_id
         OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at
         OR (
           NEW.status IS NOT DISTINCT FROM OLD.status
           AND (
             NEW.accepted_by_user_id IS DISTINCT FROM OLD.accepted_by_user_id
             OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
             OR NEW.completed_at IS DISTINCT FROM OLD.completed_at
             OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
             OR NEW.cancelled_by_user_id IS DISTINCT FROM OLD.cancelled_by_user_id
           )
         )
         OR (
           OLD.status <> 'PENDING'
           AND NEW.accepted_by_user_id IS DISTINCT FROM OLD.accepted_by_user_id
         ) THEN
        RAISE EXCEPTION
          'Task Team Assignment identity and acceptance history are immutable'
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
      END IF;

      current_status := OLD.status;
      IF NOT (
        (current_status = 'PENDING'
          AND NEW.status IN ('ACCEPTED', 'CANCELLED'))
        OR (current_status = 'ACCEPTED'
          AND NEW.status IN ('IN_PROGRESS', 'CANCELLED'))
        OR (current_status = 'IN_PROGRESS'
          AND NEW.status IN ('COMPLETED', 'CANCELLED'))
      ) THEN
        RAISE EXCEPTION 'Invalid Task Team Assignment state transition'
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.status IN ('ACCEPTED', 'IN_PROGRESS', 'COMPLETED') THEN
        IF NEW.accepted_at IS NULL THEN
          NEW.accepted_at := now();
        END IF;

        IF NEW.released_at IS NOT NULL OR EXISTS (
          SELECT 1
          FROM tasks
          WHERE id = NEW.task_id
            AND archived_at IS NOT NULL
        ) THEN
          RAISE EXCEPTION
            'A released or archived Task Team Assignment cannot advance'
            USING ERRCODE = 'check_violation';
        END IF;

        IF NEW.status = 'ACCEPTED' THEN
          SELECT project_team_leader_user_id
          INTO leader_user_id
          FROM project_teams
          WHERE project_id = NEW.project_id
            AND team_id = NEW.team_id
            AND left_at IS NULL
          FOR UPDATE;

          IF NOT FOUND
             OR leader_user_id IS NULL
             OR NEW.accepted_by_user_id <> leader_user_id
             OR NOT EXISTS (
               SELECT 1
               FROM project_team_members ptm
               WHERE ptm.project_id = NEW.project_id
                 AND ptm.team_id = NEW.team_id
                 AND ptm.user_id = NEW.accepted_by_user_id
                 AND ptm.left_at IS NULL
             ) THEN
            RAISE EXCEPTION
              'Only the active Project Team Leader may accept a Task Assignment'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
        END IF;
      END IF;

      IF NEW.status = 'COMPLETED' AND EXISTS (
        SELECT 1
        FROM task_assignees ta
        WHERE ta.task_id = NEW.task_id
          AND ta.team_id = NEW.team_id
          AND ta.assignment_kind = 'team'
          AND ta.unassigned_at IS NULL
          AND ta.status <> 'completed'
      ) THEN
        RAISE EXCEPTION
          'A Team Task Assignment cannot complete while Team assignees are active'
          USING ERRCODE = 'check_violation';
      END IF;

      IF NEW.status = 'CANCELLED'
         AND NEW.cancelled_by_user_id IS NOT NULL THEN
        SELECT project_manager_user_id
        INTO manager_user_id
        FROM projects
        WHERE id = NEW.project_id;

        SELECT project_team_leader_user_id
        INTO leader_user_id
        FROM project_teams
        WHERE project_id = NEW.project_id
          AND team_id = NEW.team_id;

        IF NEW.cancelled_by_user_id <> manager_user_id
           AND NEW.cancelled_by_user_id IS DISTINCT FROM leader_user_id THEN
          RAISE EXCEPTION
            'Only the Project Manager or Project Team Leader may cancel an assignment'
            USING ERRCODE = 'insufficient_privilege';
        END IF;
      END IF;

      IF NEW.status = 'CANCELLED' AND NEW.cancelled_at IS NULL THEN
        NEW.cancelled_at := now();
      ELSIF NEW.status = 'COMPLETED' AND NEW.completed_at IS NULL THEN
        NEW.completed_at := now();
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_team_assignment_state_guard
      BEFORE INSERT OR UPDATE OF task_id, project_id, team_id, status,
        assigned_by_user_id, accepted_by_user_id, accepted_at, completed_at,
        cancelled_at, cancelled_by_user_id
      ON task_team_assignments
      FOR EACH ROW
      EXECUTE FUNCTION guard_project_team_assignment();

    CREATE OR REPLACE FUNCTION release_team_assignments_for_archived_task()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL THEN
        UPDATE task_team_assignments
        SET released_at = NEW.archived_at,
            updated_at = now()
        WHERE task_id = NEW.id
          AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
          AND released_at IS NULL;
      ELSIF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
        UPDATE task_team_assignments
        SET released_at = NULL,
            updated_at = now()
        WHERE task_id = NEW.id
          AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
          AND released_at IS NOT NULL;
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER tasks_archive_releases_team_assignments
      AFTER UPDATE OF archived_at ON tasks
      FOR EACH ROW
      WHEN (OLD.archived_at IS DISTINCT FROM NEW.archived_at)
      EXECUTE FUNCTION release_team_assignments_for_archived_task();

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

    DROP TRIGGER task_assignees_require_active_group_member
      ON task_assignees;

    CREATE TRIGGER task_assignees_require_active_group_member
      BEFORE INSERT OR UPDATE OF group_id, team_id, user_id,
        assignment_kind, unassigned_at
      ON task_assignees
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_assignee_is_active_member();

    CREATE OR REPLACE FUNCTION end_assignments_on_group_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE task_assignees
        SET unassigned_at = NEW.left_at,
            status = 'unassigned'
        WHERE group_id = NEW.group_id
          AND user_id = NEW.user_id
          AND assignment_kind = 'legacy'
          AND unassigned_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DO $rollback_guard$
    BEGIN
      IF EXISTS (SELECT 1 FROM project_team_invitations)
         OR EXISTS (SELECT 1 FROM project_teams)
         OR EXISTS (SELECT 1 FROM project_team_members)
         OR EXISTS (SELECT 1 FROM task_team_assignments)
         OR EXISTS (
           SELECT 1 FROM task_assignees
           WHERE team_id IS NOT NULL OR assignment_kind <> 'legacy'
         )
         OR EXISTS (
           SELECT 1
           FROM project_access_memberships pam
           WHERE NOT EXISTS (
               SELECT 1
               FROM project_memberships pm
               WHERE pm.project_id = pam.project_id
                 AND pm.user_id = pam.user_id
             )
             AND NOT EXISTS (
               SELECT 1
               FROM projects p
               WHERE p.id = pam.project_id
                 AND p.project_manager_user_id = pam.user_id
             )
         )
      THEN
        RAISE EXCEPTION
          'Rollback refused: Team participation data has been written; use a forward migration';
      END IF;
    END
    $rollback_guard$;

    DROP TRIGGER IF EXISTS tasks_archive_releases_team_assignments ON tasks;
    DROP TRIGGER IF EXISTS task_assignees_require_active_group_member
      ON task_assignees;
    DROP TRIGGER IF EXISTS task_team_assignment_state_guard
      ON task_team_assignments;
    DROP TRIGGER IF EXISTS project_access_leave_ends_assignments
      ON project_access_memberships;
    DROP TRIGGER IF EXISTS team_member_leave_ends_project_team_participation
      ON group_memberships;
    DROP TRIGGER IF EXISTS project_team_leave_ends_participation
      ON project_teams;
    DROP TRIGGER IF EXISTS project_team_member_leave_clears_leader
      ON project_team_members;
    DROP TRIGGER IF EXISTS project_teams_require_active_leader
      ON project_teams;
    DROP TRIGGER IF EXISTS project_team_members_require_active_memberships
      ON project_team_members;
    DROP TRIGGER IF EXISTS accepted_project_team_invitation_activates_team
      ON project_team_invitations;
    DROP TRIGGER IF EXISTS project_teams_require_accepted_invitation
      ON project_teams;
    DROP TRIGGER IF EXISTS project_team_invitation_guard
      ON project_team_invitations;
    DROP TRIGGER IF EXISTS project_access_syncs_legacy_membership
      ON project_access_memberships;
    DROP TRIGGER IF EXISTS legacy_project_membership_syncs_project_access
      ON project_memberships;
    DROP TRIGGER IF EXISTS project_access_prevents_manager_leave
      ON project_access_memberships;
    DROP TRIGGER IF EXISTS projects_require_active_project_manager
      ON projects;
    DROP TRIGGER IF EXISTS projects_add_project_manager_access ON projects;
    DROP TRIGGER IF EXISTS projects_set_project_manager ON projects;

    DROP FUNCTION IF EXISTS ensure_task_assignee_is_active_member();
    DROP FUNCTION IF EXISTS release_team_assignments_for_archived_task();
    DROP FUNCTION IF EXISTS guard_project_team_assignment();
    DROP FUNCTION IF EXISTS end_project_access_participation();
    DROP FUNCTION IF EXISTS end_team_member_project_participation();
    DROP FUNCTION IF EXISTS end_project_team_on_leave();
    DROP FUNCTION IF EXISTS end_project_team_membership();
    DROP FUNCTION IF EXISTS require_active_project_team_leader();
    DROP FUNCTION IF EXISTS require_active_project_team_member();
    DROP FUNCTION IF EXISTS activate_project_team_after_acceptance();
    DROP FUNCTION IF EXISTS validate_project_team_acceptance();
    DROP FUNCTION IF EXISTS validate_project_team_invitation();
    DROP FUNCTION IF EXISTS sync_project_access_to_legacy_membership();
    DROP FUNCTION IF EXISTS sync_legacy_project_access_membership();
    DROP FUNCTION IF EXISTS prevent_project_manager_access_end();
    DROP FUNCTION IF EXISTS require_active_project_manager_access();
    DROP FUNCTION IF EXISTS add_project_manager_access_on_insert();
    DROP FUNCTION IF EXISTS set_project_manager_on_insert();

    DROP TABLE task_team_assignments;
    ALTER TABLE project_teams
      DROP CONSTRAINT project_teams_leader_membership_fk;
    DROP TABLE project_team_members;
    DROP TABLE project_teams;
    DROP TABLE project_team_invitations;
    DROP TABLE project_access_memberships;

    DROP INDEX task_assignees_team_active_idx;

    ALTER TABLE task_assignees
      DROP CONSTRAINT task_assignees_team_fk,
      DROP CONSTRAINT IF EXISTS task_assignees_user_fk,
      DROP CONSTRAINT task_assignees_assignment_kind_check,
      ADD CONSTRAINT task_assignees_group_user_fk
        FOREIGN KEY (group_id, user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      DROP COLUMN team_id,
      DROP COLUMN assignment_kind;

    DROP FUNCTION IF EXISTS ensure_task_assignee_is_active_member();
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

    CREATE OR REPLACE FUNCTION end_assignments_on_group_leave()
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

    ALTER TABLE projects
      DROP CONSTRAINT projects_project_manager_user_fk,
      DROP COLUMN project_manager_user_id;

    ALTER TABLE tasks
      DROP CONSTRAINT tasks_id_project_team_assignment_key;
  `)
}
