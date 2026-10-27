exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE projects
      ADD COLUMN owner_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      ADD COLUMN archived_at timestamptz,
      ALTER COLUMN group_id DROP NOT NULL,
      ADD CONSTRAINT projects_scope_check
        CHECK (
          (owner_user_id IS NOT NULL AND group_id IS NULL)
          OR (owner_user_id IS NULL AND group_id IS NOT NULL)
        ),
      ADD CONSTRAINT projects_id_owner_key
        UNIQUE (id, owner_user_id);

    CREATE INDEX projects_personal_owner_updated_idx
      ON projects (owner_user_id, updated_at DESC)
      WHERE owner_user_id IS NOT NULL;

    CREATE INDEX projects_group_updated_idx
      ON projects (group_id, updated_at DESC)
      WHERE group_id IS NOT NULL;

    CREATE TABLE project_memberships (
      group_id uuid NOT NULL,
      project_id uuid NOT NULL,
      user_id uuid NOT NULL,
      role text NOT NULL DEFAULT 'member'
        CHECK (role IN ('admin', 'member')),
      joined_at timestamptz NOT NULL DEFAULT now(),
      left_at timestamptz,
      PRIMARY KEY (group_id, project_id, user_id),
      CONSTRAINT project_memberships_project_group_fk
        FOREIGN KEY (project_id, group_id)
        REFERENCES projects(id, group_id) ON DELETE RESTRICT,
      CONSTRAINT project_memberships_group_user_fk
        FOREIGN KEY (group_id, user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT project_memberships_left_at_check
        CHECK (left_at IS NULL OR left_at >= joined_at)
    );

    CREATE INDEX project_memberships_user_projects_idx
      ON project_memberships (group_id, user_id, project_id);

    CREATE FUNCTION ensure_project_member_is_active()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      member_left_at timestamptz;
    BEGIN
      SELECT left_at
      INTO member_left_at
      FROM group_memberships
      WHERE group_id = NEW.group_id
        AND user_id = NEW.user_id
      FOR UPDATE;

      IF NOT FOUND OR member_left_at IS NOT NULL THEN
        RAISE EXCEPTION
          'Project access requires an active membership in the same group'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER project_memberships_require_active_group_member
      BEFORE INSERT OR UPDATE OF group_id, user_id, left_at
      ON project_memberships
      FOR EACH ROW
      WHEN (NEW.left_at IS NULL)
      EXECUTE FUNCTION ensure_project_member_is_active();

    CREATE FUNCTION revoke_project_access_on_group_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE project_memberships
        SET left_at = NEW.left_at
        WHERE group_id = NEW.group_id
          AND user_id = NEW.user_id
          AND left_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER group_leave_revokes_project_access
      AFTER UPDATE OF left_at ON group_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION revoke_project_access_on_group_leave();
  `)
}

exports.down = () => {
  throw new Error(
    'Project scope migration is irreversible to protect project access and ownership data.',
  )
}
