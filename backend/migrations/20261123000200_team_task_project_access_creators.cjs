exports.up = (pgm) => {
  pgm.sql(`
    ALTER TABLE tasks
      DROP CONSTRAINT tasks_creator_membership_fk;

    CREATE OR REPLACE FUNCTION require_task_creator_scope_access()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $function$
    BEGIN
      IF NEW.group_id IS NULL
         OR EXISTS (
           SELECT 1
           FROM group_memberships
           WHERE group_id = NEW.group_id
             AND user_id = NEW.created_by_user_id
         )
         OR (
           NEW.project_id IS NOT NULL
           AND EXISTS (
             SELECT 1
             FROM project_access_memberships access
             JOIN projects project
               ON project.id = access.project_id
              AND project.group_id = NEW.group_id
             WHERE access.project_id = NEW.project_id
               AND access.user_id = NEW.created_by_user_id
               AND access.left_at IS NULL
           )
         ) THEN
        RETURN NEW;
      END IF;

      RAISE EXCEPTION
        'Task creator must have Group membership or active Project access'
        USING ERRCODE = 'foreign_key_violation';
    END
    $function$;

    CREATE TRIGGER tasks_require_creator_scope_access
      BEFORE INSERT OR UPDATE OF group_id, project_id, created_by_user_id
      ON tasks
      FOR EACH ROW
      EXECUTE FUNCTION require_task_creator_scope_access();
  `)
}

exports.down = (pgm) => {
  pgm.sql(`
    DROP TRIGGER IF EXISTS tasks_require_creator_scope_access ON tasks;
    DROP FUNCTION IF EXISTS require_task_creator_scope_access();

    ALTER TABLE tasks
      ADD CONSTRAINT tasks_creator_membership_fk
      FOREIGN KEY (group_id, created_by_user_id)
      REFERENCES group_memberships(group_id, user_id)
      ON DELETE RESTRICT;
  `)
}
