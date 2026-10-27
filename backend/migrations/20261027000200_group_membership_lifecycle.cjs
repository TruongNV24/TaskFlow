exports.up = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM groups g
        WHERE (
          SELECT count(*)
          FROM group_memberships gm
          WHERE gm.group_id = g.id
            AND gm.role = 'owner'
        ) <> 1
      ) THEN
        RAISE EXCEPTION
          'Resolve groups without exactly one current owner before applying this migration';
      END IF;
    END
    $$;

    ALTER TABLE groups
      ADD COLUMN archived_at timestamptz;

    ALTER TABLE group_memberships
      ADD COLUMN left_at timestamptz,
      ADD CONSTRAINT group_memberships_left_at_check
        CHECK (left_at IS NULL OR left_at >= joined_at);

    CREATE TABLE group_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      group_id uuid NOT NULL
        REFERENCES groups(id) ON DELETE RESTRICT,
      invited_by_user_id uuid NOT NULL,
      email text NOT NULL,
      role text NOT NULL DEFAULT 'member'
        CHECK (role IN ('admin', 'member')),
      token_hash bytea NOT NULL UNIQUE,
      expires_at timestamptz NOT NULL,
      accepted_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT group_invitations_inviter_membership_fk
        FOREIGN KEY (group_id, invited_by_user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT group_invitations_expiry_check
        CHECK (expires_at > created_at),
      CONSTRAINT group_invitations_state_check
        CHECK (accepted_at IS NULL OR revoked_at IS NULL)
    );

    CREATE UNIQUE INDEX group_invitations_pending_email_unique
      ON group_invitations (group_id, lower(email))
      WHERE accepted_at IS NULL AND revoked_at IS NULL;

    CREATE INDEX group_invitations_expiry_idx
      ON group_invitations (expires_at)
      WHERE accepted_at IS NULL AND revoked_at IS NULL;

    CREATE FUNCTION ensure_group_inviter_is_active_member()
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
        AND user_id = NEW.invited_by_user_id
      FOR UPDATE;

      IF NOT FOUND OR member_left_at IS NOT NULL THEN
        RAISE EXCEPTION
          'A group invitation requires an active member of that group'
          USING ERRCODE = 'foreign_key_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER group_invitations_require_active_inviter
      BEFORE INSERT OR UPDATE OF group_id, invited_by_user_id
      ON group_invitations
      FOR EACH ROW
      EXECUTE FUNCTION ensure_group_inviter_is_active_member();

    CREATE UNIQUE INDEX group_memberships_one_active_owner_idx
      ON group_memberships (group_id)
      WHERE role = 'owner' AND left_at IS NULL;

    CREATE INDEX group_memberships_active_user_group_idx
      ON group_memberships (user_id, left_at, group_id);

    CREATE FUNCTION assert_group_has_one_active_owner(target_group_id uuid)
    RETURNS void
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      owner_count bigint;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM groups WHERE id = target_group_id) THEN
        RETURN;
      END IF;

      SELECT count(*)
      INTO owner_count
      FROM group_memberships
      WHERE group_id = target_group_id
        AND role = 'owner'
        AND left_at IS NULL;

      IF owner_count <> 1 THEN
        RAISE EXCEPTION
          'Group % must have exactly one active owner', target_group_id
          USING ERRCODE = 'check_violation';
      END IF;
    END
    $function$;

    CREATE FUNCTION check_group_owner_after_change()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF TG_TABLE_NAME = 'groups' THEN
        IF TG_OP <> 'DELETE' THEN
          PERFORM assert_group_has_one_active_owner(NEW.id);
        ELSE
          PERFORM assert_group_has_one_active_owner(OLD.id);
        END IF;
        RETURN NULL;
      END IF;

      IF TG_OP <> 'INSERT' THEN
        PERFORM assert_group_has_one_active_owner(OLD.group_id);
      END IF;
      IF TG_OP <> 'DELETE' THEN
        PERFORM assert_group_has_one_active_owner(NEW.group_id);
      END IF;
      RETURN NULL;
    END
    $function$;

    CREATE CONSTRAINT TRIGGER groups_require_owner_at_commit
      AFTER INSERT OR UPDATE OR DELETE ON groups
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION check_group_owner_after_change();

    CREATE CONSTRAINT TRIGGER memberships_require_group_owner_at_commit
      AFTER INSERT OR UPDATE OR DELETE ON group_memberships
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION check_group_owner_after_change();

    CREATE FUNCTION revoke_invitations_on_member_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        UPDATE group_invitations
        SET revoked_at = NEW.left_at
        WHERE group_id = NEW.group_id
          AND invited_by_user_id = NEW.user_id
          AND accepted_at IS NULL
          AND revoked_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER group_leave_revokes_issued_invitations
      AFTER UPDATE OF left_at ON group_memberships
      FOR EACH ROW
      WHEN (OLD.left_at IS NULL AND NEW.left_at IS NOT NULL)
      EXECUTE FUNCTION revoke_invitations_on_member_leave();
  `)
}

exports.down = () => {
  throw new Error(
    'Group membership lifecycle migration is irreversible to protect ownership history.',
  )
}
