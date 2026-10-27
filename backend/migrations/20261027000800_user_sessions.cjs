exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE user_sessions (
      sid varchar NOT NULL PRIMARY KEY,
      sess json NOT NULL,
      expire timestamp(6) NOT NULL
    );

    CREATE INDEX user_sessions_expire_idx
      ON user_sessions (expire);
  `)
}

exports.down = (pgm) => {
  pgm.sql('DROP TABLE user_sessions')
}
