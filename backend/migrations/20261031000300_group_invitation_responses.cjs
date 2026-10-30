exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE group_invitations
      ADD COLUMN declined_at timestamptz;

    ALTER TABLE group_invitations
      DROP CONSTRAINT group_invitations_state_check,
      ADD CONSTRAINT group_invitations_state_check
        CHECK (num_nonnulls(accepted_at, revoked_at, declined_at) <= 1);

    DROP INDEX group_invitations_pending_email_unique;
    CREATE UNIQUE INDEX group_invitations_pending_email_unique
      ON group_invitations (group_id, lower(email))
      WHERE accepted_at IS NULL
        AND revoked_at IS NULL
        AND declined_at IS NULL;

    CREATE INDEX group_invitations_recipient_pending_idx
      ON group_invitations (lower(email), created_at DESC)
      WHERE accepted_at IS NULL
        AND revoked_at IS NULL
        AND declined_at IS NULL;
  `)
}

exports.down = () => {
  throw new Error(
    'Invitation response migration is irreversible to preserve decline history.',
  )
}
