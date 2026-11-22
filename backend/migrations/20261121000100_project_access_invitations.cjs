exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE project_access_invitations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL
        REFERENCES projects(id) ON DELETE RESTRICT,
      invitee_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      invited_by_user_id uuid NOT NULL,
      responded_by_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      cancelled_by_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      role text NOT NULL DEFAULT 'member'
        CHECK (role IN ('admin', 'member')),
      status text NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED')),
      expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
      responded_at timestamptz,
      cancelled_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT project_access_invitations_inviter_access_fk
        FOREIGN KEY (project_id, invited_by_user_id)
        REFERENCES project_access_memberships(project_id, user_id)
        ON DELETE RESTRICT,
      CONSTRAINT project_access_invitations_expiry_check
        CHECK (expires_at > created_at),
      CONSTRAINT project_access_invitations_state_check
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
            AND responded_by_user_id = invitee_user_id
            AND responded_at IS NOT NULL
            AND cancelled_by_user_id IS NULL
            AND cancelled_at IS NULL
          )
          OR
          (
            status = 'CANCELLED'
            AND responded_by_user_id IS NULL
            AND responded_at IS NULL
            AND cancelled_by_user_id IS NOT NULL
            AND cancelled_at IS NOT NULL
          )
        )
    );

    CREATE UNIQUE INDEX project_access_invitations_pending_unique
      ON project_access_invitations (project_id, invitee_user_id)
      WHERE status = 'PENDING';

    CREATE INDEX project_access_invitations_invitee_status_idx
      ON project_access_invitations (invitee_user_id, status, created_at DESC);

    CREATE INDEX project_access_invitations_project_status_idx
      ON project_access_invitations (project_id, status, created_at DESC);
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM project_access_invitations) THEN
        RAISE EXCEPTION
          'Refusing to drop project access invitations with recorded history';
      END IF;
    END
    $$;

    DROP TABLE project_access_invitations;
  `)
}
