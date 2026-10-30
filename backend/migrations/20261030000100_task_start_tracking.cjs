exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tasks
      ADD COLUMN start_date date,
      ADD COLUMN started_at timestamptz;
  `)
}

exports.down = () => {
  throw new Error(
    'Task start tracking migration is irreversible to preserve task timing history.',
  )
}
