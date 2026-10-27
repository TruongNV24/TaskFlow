exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE users
      ADD COLUMN email_verified_at timestamptz,
      ADD COLUMN status text NOT NULL DEFAULT 'pending_verification',
      ADD COLUMN deleted_at timestamptz,
      ADD CONSTRAINT users_status_check
        CHECK (status IN ('active', 'pending_verification', 'suspended'));

    CREATE TABLE user_settings (
      user_id uuid PRIMARY KEY
        REFERENCES users(id) ON DELETE CASCADE,
      locale text NOT NULL DEFAULT 'en',
      timezone text NOT NULL DEFAULT 'UTC',
      week_start smallint NOT NULL DEFAULT 1
        CHECK (week_start BETWEEN 1 AND 7),
      theme text NOT NULL DEFAULT 'system'
        CHECK (theme IN ('light', 'dark', 'system')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE TABLE password_reset_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,
      token_hash bytea NOT NULL UNIQUE,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT password_reset_tokens_expiry_check
        CHECK (expires_at > created_at),
      CONSTRAINT password_reset_tokens_consumed_check
        CHECK (consumed_at IS NULL OR consumed_at >= created_at)
    );

    CREATE INDEX password_reset_tokens_user_expiry_idx
      ON password_reset_tokens (user_id, expires_at);

    CREATE TABLE email_verification_tokens (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE CASCADE,
      token_hash bytea NOT NULL UNIQUE,
      new_email text,
      expires_at timestamptz NOT NULL,
      consumed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT email_verification_tokens_expiry_check
        CHECK (expires_at > created_at),
      CONSTRAINT email_verification_tokens_consumed_check
        CHECK (consumed_at IS NULL OR consumed_at >= created_at)
    );

    CREATE INDEX email_verification_tokens_user_expiry_idx
      ON email_verification_tokens (user_id, expires_at);
  `)
}

exports.down = () => {
  throw new Error(
    'Account lifecycle migration is irreversible to protect user and token data.',
  )
}
