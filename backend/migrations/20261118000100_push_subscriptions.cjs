exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE push_subscriptions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint text NOT NULL,
      p256dh text NOT NULL,
      auth text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT push_subscriptions_endpoint_unique UNIQUE (endpoint)
    );

    CREATE INDEX push_subscriptions_user_idx
      ON push_subscriptions (user_id);
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE push_subscriptions;
  `)
}
