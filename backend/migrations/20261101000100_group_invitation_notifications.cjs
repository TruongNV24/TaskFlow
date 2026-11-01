exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE notifications
      ADD COLUMN invitation_id uuid
        REFERENCES group_invitations(id) ON DELETE RESTRICT,
      ADD COLUMN processed_at timestamptz;

    CREATE UNIQUE INDEX notifications_invitation_unique
      ON notifications (invitation_id)
      WHERE invitation_id IS NOT NULL;

    CREATE OR REPLACE FUNCTION revoke_invitations_on_member_leave()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.left_at IS NULL AND NEW.left_at IS NOT NULL THEN
        WITH revoked_invitations AS (
          UPDATE group_invitations
          SET revoked_at = NEW.left_at
          WHERE group_id = NEW.group_id
            AND invited_by_user_id = NEW.user_id
            AND accepted_at IS NULL
            AND revoked_at IS NULL
            AND declined_at IS NULL
          RETURNING id
        )
        UPDATE notifications
        SET processed_at = COALESCE(processed_at, NEW.left_at)
        WHERE invitation_id IN (SELECT id FROM revoked_invitations);
      END IF;
      RETURN NEW;
    END
    $function$;
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    CREATE OR REPLACE FUNCTION revoke_invitations_on_member_leave()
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
          AND revoked_at IS NULL
          AND declined_at IS NULL;
      END IF;
      RETURN NEW;
    END
    $function$;

    DROP INDEX notifications_invitation_unique;
    ALTER TABLE notifications
      DROP COLUMN processed_at,
      DROP COLUMN invitation_id;
  `)
}
