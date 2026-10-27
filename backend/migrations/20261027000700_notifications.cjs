exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE notification_preferences (
      user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,
      event_type text NOT NULL,
      channel text NOT NULL
        CHECK (channel IN ('in_app', 'email')),
      enabled boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, event_type, channel)
    );

    CREATE TABLE notifications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      recipient_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      group_id uuid
        REFERENCES groups(id) ON DELETE RESTRICT,
      type text NOT NULL,
      target_type text,
      target_id uuid,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb,
      read_at timestamptz,
      expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT notifications_expiry_check
        CHECK (expires_at IS NULL OR expires_at > created_at)
    );

    CREATE INDEX notifications_recipient_created_idx
      ON notifications (recipient_user_id, created_at DESC);

    CREATE INDEX notifications_recipient_unread_idx
      ON notifications (recipient_user_id, created_at DESC)
      WHERE read_at IS NULL;

    CREATE INDEX notifications_expiry_idx
      ON notifications (expires_at)
      WHERE expires_at IS NOT NULL;
  `)
}

exports.down = () => {
  throw new Error(
    'Notifications migration is irreversible to preserve user notification history.',
  )
}
