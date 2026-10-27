exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE labels (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_user_id uuid
        REFERENCES users(id) ON DELETE RESTRICT,
      group_id uuid
        REFERENCES groups(id) ON DELETE RESTRICT,
      name text NOT NULL,
      color text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      archived_at timestamptz,
      CONSTRAINT labels_scope_check
        CHECK (
          (owner_user_id IS NOT NULL AND group_id IS NULL)
          OR (owner_user_id IS NULL AND group_id IS NOT NULL)
        )
    );

    CREATE UNIQUE INDEX labels_personal_name_unique
      ON labels (owner_user_id, lower(name))
      WHERE owner_user_id IS NOT NULL;

    CREATE UNIQUE INDEX labels_group_name_unique
      ON labels (group_id, lower(name))
      WHERE group_id IS NOT NULL;

    CREATE TABLE task_labels (
      task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      label_id uuid NOT NULL
        REFERENCES labels(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (task_id, label_id)
    );

    CREATE INDEX task_labels_label_task_idx
      ON task_labels (label_id, task_id);

    CREATE FUNCTION ensure_task_label_same_scope()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      task_owner uuid;
      task_group uuid;
      label_owner uuid;
      label_group uuid;
    BEGIN
      SELECT owner_user_id, group_id
      INTO task_owner, task_group
      FROM tasks
      WHERE id = NEW.task_id
      FOR UPDATE;

      SELECT owner_user_id, group_id
      INTO label_owner, label_group
      FROM labels
      WHERE id = NEW.label_id
      FOR UPDATE;

      IF task_owner IS DISTINCT FROM label_owner
         OR task_group IS DISTINCT FROM label_group THEN
        RAISE EXCEPTION
          'Task and label must have the same personal or group scope'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_labels_require_same_scope
      BEFORE INSERT OR UPDATE OF task_id, label_id ON task_labels
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_label_same_scope();

    CREATE TABLE task_dependencies (
      task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      depends_on_task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (task_id, depends_on_task_id),
      CONSTRAINT task_dependencies_not_self_check
        CHECK (task_id <> depends_on_task_id)
    );

    CREATE INDEX task_dependencies_reverse_idx
      ON task_dependencies (depends_on_task_id, task_id);

    CREATE FUNCTION ensure_task_dependency_scope_and_acyclic()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    DECLARE
      source_owner uuid;
      source_group uuid;
      target_owner uuid;
      target_group uuid;
      cycle_found boolean;
    BEGIN
      IF NEW.task_id = NEW.depends_on_task_id THEN
        RAISE EXCEPTION 'A task cannot depend on itself'
          USING ERRCODE = 'check_violation';
      END IF;

      PERFORM pg_advisory_xact_lock(782341901234567890);

      SELECT owner_user_id, group_id
      INTO source_owner, source_group
      FROM tasks
      WHERE id = NEW.task_id
      FOR UPDATE;

      SELECT owner_user_id, group_id
      INTO target_owner, target_group
      FROM tasks
      WHERE id = NEW.depends_on_task_id
      FOR UPDATE;

      IF source_owner IS DISTINCT FROM target_owner
         OR source_group IS DISTINCT FROM target_group THEN
        RAISE EXCEPTION
          'Dependent tasks must have the same personal or group scope'
          USING ERRCODE = 'check_violation';
      END IF;

      WITH RECURSIVE reachable(task_id) AS (
        SELECT NEW.depends_on_task_id
        UNION
        SELECT dependency.depends_on_task_id
        FROM task_dependencies dependency
        JOIN reachable current_task
          ON dependency.task_id = current_task.task_id
      )
      SELECT EXISTS (
        SELECT 1
        FROM reachable
        WHERE task_id = NEW.task_id
      )
      INTO cycle_found;

      IF cycle_found THEN
        RAISE EXCEPTION 'Task dependency would create a cycle'
          USING ERRCODE = 'check_violation';
      END IF;

      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER task_dependencies_require_same_scope_and_no_cycle
      BEFORE INSERT OR UPDATE OF task_id, depends_on_task_id
      ON task_dependencies
      FOR EACH ROW
      EXECUTE FUNCTION ensure_task_dependency_scope_and_acyclic();

    CREATE FUNCTION prevent_task_scope_change_with_links()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id
         OR OLD.group_id IS DISTINCT FROM NEW.group_id THEN
        IF EXISTS (
          SELECT 1 FROM task_labels
          WHERE task_id = OLD.id
        ) OR EXISTS (
          SELECT 1 FROM task_dependencies
          WHERE task_id = OLD.id OR depends_on_task_id = OLD.id
        ) THEN
          RAISE EXCEPTION
            'Task scope cannot change while labels or dependencies exist'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER tasks_scope_immutable_with_labels_or_dependencies
      BEFORE UPDATE OF owner_user_id, group_id ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION prevent_task_scope_change_with_links();

    CREATE FUNCTION prevent_label_scope_change_with_links()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id
         OR OLD.group_id IS DISTINCT FROM NEW.group_id THEN
        IF EXISTS (SELECT 1 FROM task_labels WHERE label_id = OLD.id) THEN
          RAISE EXCEPTION
            'Label scope cannot change while task links exist'
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
      RETURN NEW;
    END
    $function$;

    CREATE TRIGGER labels_scope_immutable_with_task_links
      BEFORE UPDATE OF owner_user_id, group_id ON labels
      FOR EACH ROW
      EXECUTE FUNCTION prevent_label_scope_change_with_links();

    CREATE TABLE task_checklists (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id uuid NOT NULL
        REFERENCES tasks(id) ON DELETE RESTRICT,
      title text NOT NULL,
      position integer NOT NULL CHECK (position >= 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT task_checklists_task_position_key
        UNIQUE (task_id, position)
    );

    CREATE TABLE task_checklist_items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      checklist_id uuid NOT NULL
        REFERENCES task_checklists(id) ON DELETE RESTRICT,
      title text NOT NULL,
      position integer NOT NULL CHECK (position >= 0),
      is_completed boolean NOT NULL DEFAULT false,
      completed_by_user_id uuid
        REFERENCES users(id) ON DELETE SET NULL,
      completed_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT task_checklist_items_checklist_position_key
        UNIQUE (checklist_id, position),
      CONSTRAINT task_checklist_items_completion_check
        CHECK (is_completed = (completed_at IS NOT NULL))
    );
  `)
}

exports.down = () => {
  throw new Error(
    'Task organization migration is irreversible to protect labels and task history.',
  )
}
