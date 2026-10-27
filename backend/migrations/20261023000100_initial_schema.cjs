exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL,
      display_name text NOT NULL,
      password_hash text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX users_email_lower_unique
      ON users (lower(email));

    CREATE TABLE groups (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL,
      description text,
      created_by_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX groups_created_by_user_id_idx
      ON groups (created_by_user_id);

    CREATE TABLE group_memberships (
      group_id uuid NOT NULL
        REFERENCES groups(id) ON DELETE RESTRICT,
      user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      role text NOT NULL DEFAULT 'member'
        CHECK (role IN ('owner', 'admin', 'member')),
      joined_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (group_id, user_id)
    );

    CREATE INDEX group_memberships_user_id_idx
      ON group_memberships (user_id);

    CREATE TABLE projects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      group_id uuid NOT NULL
        REFERENCES groups(id) ON DELETE RESTRICT,
      name text NOT NULL,
      description text,
      created_by_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (id, group_id)
    );

    CREATE INDEX projects_group_id_idx
      ON projects (group_id);

    CREATE TABLE tasks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      title text NOT NULL,
      description text,
      status text NOT NULL DEFAULT 'todo'
        CHECK (status IN ('todo', 'in_progress', 'done', 'cancelled')),
      priority text NOT NULL DEFAULT 'medium'
        CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
      created_by_user_id uuid NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      assignee_user_id uuid,
      project_id uuid,
      group_id uuid,
      due_at timestamptz,
      completed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT tasks_scope_check CHECK (
        (group_id IS NULL AND project_id IS NULL AND assignee_user_id IS NULL)
        OR group_id IS NOT NULL
      ),
      CONSTRAINT tasks_group_fk
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE RESTRICT,
      CONSTRAINT tasks_project_group_fk
        FOREIGN KEY (project_id, group_id)
        REFERENCES projects(id, group_id) ON DELETE RESTRICT,
      CONSTRAINT tasks_creator_membership_fk
        FOREIGN KEY (group_id, created_by_user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT,
      CONSTRAINT tasks_assignee_membership_fk
        FOREIGN KEY (group_id, assignee_user_id)
        REFERENCES group_memberships(group_id, user_id) ON DELETE RESTRICT
    );

    CREATE INDEX tasks_personal_owner_created_idx
      ON tasks (created_by_user_id, created_at DESC)
      WHERE group_id IS NULL;
    CREATE INDEX tasks_group_status_idx
      ON tasks (group_id, status)
      WHERE group_id IS NOT NULL;
    CREATE INDEX tasks_project_status_idx
      ON tasks (project_id, status)
      WHERE project_id IS NOT NULL;
    CREATE INDEX tasks_assignee_status_idx
      ON tasks (assignee_user_id, status)
      WHERE assignee_user_id IS NOT NULL;
    CREATE INDEX tasks_due_at_idx
      ON tasks (due_at)
      WHERE due_at IS NOT NULL;
  `)
}

exports.down = () => {
  throw new Error(
    'The initial schema migration is irreversible to protect application data.',
  )
}
