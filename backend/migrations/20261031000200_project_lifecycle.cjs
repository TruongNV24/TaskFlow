exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE projects
      ADD COLUMN start_date date,
      ADD COLUMN due_at timestamptz,
      ADD COLUMN status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'completed')),
      ADD COLUMN completed_at timestamptz,
      ADD CONSTRAINT projects_status_completion_check
        CHECK (
          (status = 'completed' AND completed_at IS NOT NULL)
          OR status = 'active'
        );
  `)
}

exports.down = () => {
  throw new Error(
    'Project lifecycle migration is irreversible to preserve completion history.',
  )
}
