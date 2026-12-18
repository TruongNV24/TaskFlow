import type { Pool } from 'pg'

export interface TaskFlowContext {
  userWorkload?: {
    total: number
    completed: number
    incomplete: number
    overdue: number
    upcoming: number
    tasks: Array<Record<string, unknown>>
    taskDetailsTruncated: boolean
  }
  accessibleProjects?: Array<Record<string, unknown>>
  accessibleProjectsTruncated?: boolean
  managedProjects?: Array<Record<string, unknown>>
  managedProjectsTruncated?: boolean
  personalTeams?: Array<Record<string, unknown>>
  personalTeamsTruncated?: boolean
  projectParticipatingTeams?: Array<Record<string, unknown>>
  projectParticipatingTeamsTruncated?: boolean
  projectTeamMemberships?: Array<Record<string, unknown>>
  projectTeamMembershipsTruncated?: boolean
  notifications?: Array<Record<string, unknown>>
  notificationsTruncated?: boolean
}

const userTasksCte = `
  WITH eligible_tasks AS (
    SELECT
      task.id,
      task.title,
      task.status,
      task.priority,
      task.due_at,
      task.project_id,
      task.group_id,
      project.name AS project_name,
      team.name AS team_name,
      assignment.assignment_kind,
      CASE
        WHEN task.group_id IS NULL THEN task.status
        WHEN assignment.status = 'completed' THEN 'done'
        WHEN assignment.status IN ('in_progress', 'blocked') THEN 'in_progress'
        ELSE 'todo'
      END AS user_status
    FROM tasks task
    LEFT JOIN task_assignees assignment
      ON assignment.task_id = task.id
      AND assignment.user_id = $1
      AND assignment.unassigned_at IS NULL
      AND assignment.status <> 'unassigned'
    LEFT JOIN projects project ON project.id = task.project_id
    LEFT JOIN groups team ON team.id = task.group_id
    WHERE task.archived_at IS NULL
      AND task.status <> 'cancelled'
      AND NOT EXISTS (
        SELECT 1
        FROM tasks child
        WHERE child.parent_task_id = task.id
          AND child.archived_at IS NULL
      )
      AND (
        (task.group_id IS NULL AND task.owner_user_id = $1)
        OR (
          task.group_id IS NOT NULL
          AND assignment.id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM group_memberships member
            JOIN groups active_group
              ON active_group.id = member.group_id
              AND active_group.archived_at IS NULL
            WHERE member.group_id = task.group_id
              AND member.user_id = $1
              AND member.left_at IS NULL
          )
          AND (
            task.project_id IS NULL
            OR EXISTS (
              SELECT 1
              FROM project_access_memberships project_member
              WHERE project_member.project_id = task.project_id
                AND project_member.user_id = $1
                AND project_member.left_at IS NULL
            )
            OR EXISTS (
              SELECT 1
              FROM project_memberships legacy_member
              WHERE legacy_member.project_id = task.project_id
                AND legacy_member.group_id = task.group_id
                AND legacy_member.user_id = $1
                AND legacy_member.left_at IS NULL
            )
            OR EXISTS (
              SELECT 1
              FROM group_memberships admin_member
              WHERE admin_member.group_id = task.group_id
                AND admin_member.user_id = $1
                AND admin_member.left_at IS NULL
                AND admin_member.role IN ('owner', 'admin')
            )
          )
        )
      )
      AND (
        task.project_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM projects accessible_project
          WHERE accessible_project.id = task.project_id
            AND accessible_project.archived_at IS NULL
            AND (
              (
                task.group_id IS NULL
                AND accessible_project.owner_user_id = $1
              )
              OR (
                task.group_id IS NOT NULL
                AND accessible_project.group_id = task.group_id
                AND (
                  EXISTS (
                    SELECT 1
                    FROM project_access_memberships project_member
                    WHERE project_member.project_id = accessible_project.id
                      AND project_member.user_id = $1
                      AND project_member.left_at IS NULL
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM project_memberships legacy_member
                    WHERE legacy_member.project_id = accessible_project.id
                      AND legacy_member.group_id = task.group_id
                      AND legacy_member.user_id = $1
                      AND legacy_member.left_at IS NULL
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM group_memberships admin_member
                    WHERE admin_member.group_id = task.group_id
                      AND admin_member.user_id = $1
                      AND admin_member.left_at IS NULL
                      AND admin_member.role IN ('owner', 'admin')
                  )
                )
              )
            )
        )
      )
  )
`

const accessibleProjectsCte = `
  WITH RECURSIVE accessible_projects AS (
    SELECT project.id, project.name, project.status, project.start_date,
      project.due_at, project.group_id, project.project_manager_user_id
    FROM projects project
    LEFT JOIN groups team ON team.id = project.group_id
    WHERE project.archived_at IS NULL
      AND (project.group_id IS NULL OR team.archived_at IS NULL)
      AND (
        project.owner_user_id = $1
        OR project.project_manager_user_id = $1
        OR EXISTS (
          SELECT 1 FROM project_access_memberships member
          WHERE member.project_id = project.id
            AND member.user_id = $1 AND member.left_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM project_memberships legacy_member
          WHERE legacy_member.project_id = project.id
            AND legacy_member.group_id = project.group_id
            AND legacy_member.user_id = $1
            AND legacy_member.left_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM group_memberships admin_member
          WHERE admin_member.group_id = project.group_id
            AND admin_member.user_id = $1
            AND admin_member.left_at IS NULL
            AND admin_member.role IN ('owner', 'admin')
        )
      )
  )
`

export async function retrieveTaskFlowContext(
  pool: Pool,
  userId: string,
  scope: {
    personal: boolean
    projects: boolean
    teams: boolean
    projectTeams: boolean
    notifications: boolean
  },
): Promise<TaskFlowContext> {
  const [
    userTasks,
    projects,
    personalTeams,
    teams,
    projectTeamMemberships,
    notifications,
  ] = await Promise.all([
    scope.personal ? pool.query<{
      total: number
      completed: number
      incomplete: number
      overdue: number
      upcoming: number
      tasks: Array<Record<string, unknown>>
    }>(
      `${userTasksCte}
       SELECT
         count(*)::integer AS total,
         count(*) FILTER (WHERE user_status = 'done')::integer AS completed,
         count(*) FILTER (WHERE user_status NOT IN ('done', 'cancelled'))::integer AS incomplete,
         count(*) FILTER (
           WHERE user_status NOT IN ('done', 'cancelled') AND due_at < now()
         )::integer AS overdue,
         count(*) FILTER (
           WHERE user_status NOT IN ('done', 'cancelled')
             AND due_at >= now() AND due_at < now() + interval '7 days'
         )::integer AS upcoming,
         COALESCE((
           SELECT json_agg(task_row ORDER BY
             CASE WHEN task_row.due_at < now() THEN 0
                  WHEN task_row.due_at < now() + interval '7 days' THEN 1
                  ELSE 2 END,
             task_row.due_at ASC NULLS LAST,
             CASE task_row.priority
               WHEN 'urgent' THEN 0
               WHEN 'high' THEN 1
               WHEN 'medium' THEN 2
               ELSE 3
             END
           )
           FROM (
             SELECT id, title, user_status AS status, priority, due_at,
               project_name, team_name,
               CASE
                 WHEN group_id IS NULL AND project_id IS NOT NULL THEN 'personal_project'
                 WHEN group_id IS NOT NULL AND assignment_kind = 'team' THEN 'team_responsibility'
                 WHEN group_id IS NOT NULL AND project_id IS NOT NULL THEN 'direct_project'
                 WHEN group_id IS NOT NULL THEN 'direct_team'
                 ELSE 'personal'
               END AS assignment_type
             FROM eligible_tasks
             WHERE user_status NOT IN ('done', 'cancelled')
             ORDER BY due_at ASC NULLS LAST,
               CASE priority
                 WHEN 'urgent' THEN 0
                 WHEN 'high' THEN 1
                 WHEN 'medium' THEN 2
                 ELSE 3
               END
             LIMIT 20
           ) task_row
         ), '[]'::json) AS tasks
       FROM eligible_tasks`,
      [userId],
    ) : Promise.resolve(undefined),
    scope.projects ? pool.query<Record<string, unknown>>(
      `${accessibleProjectsCte}
       SELECT project.id, project.name, project.status, project.start_date,
         project.due_at,
         project.project_manager_user_id = $1 AS is_project_manager,
         CASE
           WHEN project.project_manager_user_id = $1 THEN 'Project Manager'
           WHEN current_access.role = 'admin' THEN 'Project Admin'
           WHEN current_access.role = 'member' THEN 'Project Member'
           ELSE NULL
         END AS project_role,
         counts.task_total AS total_task_count,
         counts.task_completed AS completed_task_count,
         CASE WHEN counts.task_total = 0 THEN NULL
           ELSE round(counts.task_completed::numeric * 100 / counts.task_total)::integer
         END AS progress_percent,
         counts.incomplete_count,
         counts.overdue_count,
         counts.incomplete_count > 8 AS incomplete_task_details_truncated,
         COALESCE((
           SELECT json_agg(task_row ORDER BY task_row.due_at ASC NULLS LAST)
           FROM (
             SELECT task.id, task.title, task.status, task.priority, task.due_at
             FROM tasks task
             WHERE task.project_id = project.id
               AND task.archived_at IS NULL
               AND task.status NOT IN ('done', 'cancelled')
               AND NOT EXISTS (
                 SELECT 1 FROM tasks child
                 WHERE child.parent_task_id = task.id
                   AND child.archived_at IS NULL
               )
             ORDER BY task.due_at ASC NULLS LAST
             LIMIT 8
           ) task_row
         ), '[]'::json) AS incomplete_tasks,
         count(*) OVER ()::integer AS total_count,
         count(*) FILTER (
           WHERE project.project_manager_user_id = $1
         ) OVER ()::integer AS managed_project_count
       FROM accessible_projects project
       LEFT JOIN project_access_memberships current_access
         ON current_access.project_id = project.id
         AND current_access.user_id = $1
         AND current_access.left_at IS NULL
       CROSS JOIN LATERAL (
         SELECT count(*) FILTER (
             WHERE task.status <> 'cancelled'
           )::integer AS task_total,
           count(*) FILTER (WHERE task.status = 'done')::integer AS task_completed,
           count(*) FILTER (WHERE task.status NOT IN ('done', 'cancelled'))::integer AS incomplete_count,
           count(*) FILTER (
             WHERE task.status NOT IN ('done', 'cancelled') AND task.due_at < now()
           )::integer AS overdue_count
         FROM tasks task
         WHERE task.project_id = project.id
           AND task.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = task.id
               AND child.archived_at IS NULL
           )
       ) counts
       ORDER BY project.due_at ASC NULLS LAST, project.name, project.id
       LIMIT 12`,
      [userId],
    ) : Promise.resolve(undefined),
    scope.teams ? pool.query<Record<string, unknown>>(
      `SELECT team.id AS team_id, team.name AS team_name,
        CASE membership.role
          WHEN 'owner' THEN 'Team Owner'
          WHEN 'admin' THEN 'Team Admin'
          ELSE 'Team Member'
        END AS personal_team_role,
        count(*) OVER ()::integer AS total_count
      FROM group_memberships membership
      JOIN groups team ON team.id = membership.group_id
        AND team.archived_at IS NULL
      WHERE membership.user_id = $1
        AND membership.left_at IS NULL
      ORDER BY team.name, team.id
      LIMIT 15`,
      [userId],
    ) : Promise.resolve(undefined),
    scope.projectTeams ? pool.query<Record<string, unknown>>(
      `${accessibleProjectsCte},
       visible_project_teams AS (
         SELECT project.id AS project_id, project.group_id,
           project.project_manager_user_id, project_team.team_id,
           project_team.accepted_invitation_id,
           project_team.project_team_leader_user_id
         FROM accessible_projects project
         JOIN project_teams project_team
           ON project_team.project_id = project.id
           AND project_team.left_at IS NULL
         JOIN groups team ON team.id = project_team.team_id
           AND team.archived_at IS NULL
         WHERE project.project_manager_user_id = $1
           OR EXISTS (
             SELECT 1
             FROM project_team_members current_member
             JOIN group_memberships current_group_member
               ON current_group_member.group_id = current_member.team_id
               AND current_group_member.user_id = $1
               AND current_group_member.left_at IS NULL
             WHERE current_member.project_id = project.id
               AND current_member.team_id = project_team.team_id
               AND current_member.user_id = $1
               AND current_member.left_at IS NULL
           )
       ),
       latest_team_assignments AS (
         SELECT *
         FROM (
           SELECT DISTINCT ON (assignment.task_id, assignment.team_id)
             assignment.*
           FROM task_team_assignments assignment
           JOIN visible_project_teams visible
             ON visible.project_id = assignment.project_id
             AND visible.team_id = assignment.team_id
           ORDER BY assignment.task_id, assignment.team_id,
             assignment.assigned_at DESC, assignment.created_at DESC,
             assignment.id DESC
         ) latest
         WHERE status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED')
           AND released_at IS NULL
       ),
       team_task_scope(
         project_id, team_id, root_task_id, task_id, status, assigned_at, depth
       ) AS (
         SELECT assignment.project_id, assignment.team_id, assignment.task_id,
           assignment.task_id, assignment.status, assignment.assigned_at, 0
         FROM latest_team_assignments assignment
         JOIN visible_project_teams visible
           ON visible.project_id = assignment.project_id
           AND visible.team_id = assignment.team_id
         JOIN project_team_invitations invitation
           ON invitation.id = visible.accepted_invitation_id
           AND invitation.project_id = assignment.project_id
           AND invitation.team_id = assignment.team_id
           AND invitation.status = 'ACCEPTED'
         JOIN task_assignees responsibility
           ON responsibility.task_id = assignment.task_id
           AND responsibility.group_id = visible.group_id
           AND responsibility.user_id = visible.project_team_leader_user_id
           AND responsibility.team_id = assignment.team_id
           AND responsibility.assignment_kind = 'team'
           AND responsibility.unassigned_at IS NULL
           AND responsibility.status IN ('assigned', 'in_progress')
         WHERE assignment.status IN ('ACCEPTED', 'IN_PROGRESS')
         UNION ALL
         SELECT parent.project_id, parent.team_id, parent.root_task_id,
           child.id, parent.status, parent.assigned_at, parent.depth + 1
         FROM team_task_scope parent
         JOIN tasks child ON child.parent_task_id = parent.task_id
           AND child.project_id = parent.project_id
           AND child.archived_at IS NULL
         WHERE parent.depth < 100
           AND NOT EXISTS (
             SELECT 1
             FROM latest_team_assignments child_assignment
             WHERE child_assignment.project_id = parent.project_id
               AND child_assignment.task_id = child.id
               AND child_assignment.status IN ('ACCEPTED', 'IN_PROGRESS')
           )
       ),
       effective_team_tasks AS (
         SELECT DISTINCT ON (project_id, team_id, task_id)
           project_id, team_id, root_task_id, task_id, status, assigned_at
         FROM team_task_scope
         ORDER BY project_id, team_id, task_id, depth, assigned_at DESC
       ),
       reported_team_tasks AS (
         SELECT effective.project_id, effective.team_id,
           effective.task_id, effective.status
         FROM effective_team_tasks effective
         JOIN tasks task ON task.id = effective.task_id
           AND task.archived_at IS NULL
           AND task.status <> 'cancelled'
         WHERE effective.status IN ('ACCEPTED', 'IN_PROGRESS')
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = task.id
               AND child.archived_at IS NULL
           )
         UNION ALL
         SELECT assignment.project_id, assignment.team_id,
           assignment.task_id, assignment.status
         FROM latest_team_assignments assignment
         JOIN tasks task ON task.id = assignment.task_id
           AND task.archived_at IS NULL
           AND task.status <> 'cancelled'
         WHERE assignment.status IN ('PENDING', 'COMPLETED')
       )
       SELECT project.id AS project_id, project.name AS project_name,
         team.id AS team_id, team.name AS team_name,
         project_team.project_team_leader_user_id = $1 AS is_project_team_leader,
         project_member_summary.member_count AS project_member_count,
         project_member_summary.members AS project_members,
         project_member_summary.member_count > 15 AS project_members_truncated,
         assignment_counts.pending_count,
         assignment_counts.completed_count,
         assignment_counts.assignment_total,
         assignment_counts.incomplete_count,
         assignment_counts.overdue_count,
         assignment_counts.assignment_total > 10 AS task_details_truncated,
         CASE WHEN assignment_counts.assignment_total = 0 THEN NULL
           ELSE round(
             assignment_counts.completed_count::numeric
               * 100 / assignment_counts.assignment_total
           )::integer
         END AS progress_percent,
         assignment_counts.tasks,
         CASE WHEN project.project_manager_user_id = $1
                OR project_team.project_team_leader_user_id = $1
           THEN assignment_counts.member_workloads
           ELSE NULL
         END AS member_workloads,
         count(*) OVER ()::integer AS total_count
       FROM accessible_projects project
       JOIN project_teams project_team
         ON project_team.project_id = project.id
         AND project_team.left_at IS NULL
       JOIN groups team ON team.id = project_team.team_id
         AND team.archived_at IS NULL
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS member_count,
           COALESCE((
             SELECT json_agg(member_row ORDER BY member_row.display_name)
             FROM (
               SELECT member.display_name,
                 CASE
                   WHEN member.id = project_team.project_team_leader_user_id
                     THEN 'Project Team Leader'
                   ELSE 'Project Team Member'
                 END AS project_team_role
               FROM project_team_members project_member
               JOIN users member ON member.id = project_member.user_id
               WHERE project_member.project_id = project.id
                 AND project_member.team_id = project_team.team_id
                 AND project_member.left_at IS NULL
               ORDER BY member.display_name, member.id
               LIMIT 15
             ) member_row
           ), '[]'::json) AS members
         FROM project_team_members project_member
         WHERE project_member.project_id = project.id
           AND project_member.team_id = project_team.team_id
           AND project_member.left_at IS NULL
       ) project_member_summary
       CROSS JOIN LATERAL (
         SELECT count(DISTINCT task.id) FILTER (
             WHERE assignment.status = 'PENDING'
           )::integer AS pending_count,
           count(DISTINCT task.id) FILTER (
             WHERE assignment.status = 'COMPLETED'
           )::integer AS completed_count,
           count(DISTINCT task.id)::integer AS assignment_total,
           count(DISTINCT task.id) FILTER (
             WHERE assignment.status <> 'COMPLETED'
           )::integer AS incomplete_count,
           count(DISTINCT task.id) FILTER (
             WHERE assignment.status <> 'COMPLETED' AND task.due_at < now()
           )::integer AS overdue_count,
           COALESCE((
             SELECT json_agg(task_row ORDER BY task_row.due_at ASC NULLS LAST)
             FROM (
               SELECT team_task.id, team_task.title, team_task.status,
                 team_task.priority, team_task.due_at,
                 team_assignment.status AS assignment_status
               FROM reported_team_tasks team_assignment
               JOIN tasks team_task ON team_task.id = team_assignment.task_id
                 AND team_task.project_id = project.id
                 AND team_task.archived_at IS NULL
                 AND team_task.status <> 'cancelled'
               WHERE team_assignment.project_id = project.id
                 AND team_assignment.team_id = project_team.team_id
                 AND team_assignment.status IN (
                   'PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED'
                 )
               ORDER BY team_task.due_at ASC NULLS LAST
               LIMIT 10
             ) task_row
           ), '[]'::json) AS tasks,
           COALESCE((
             SELECT json_build_object(
               'member_total', COALESCE(max(workload.member_total), 0),
               'member_details_truncated',
                 COALESCE(max(workload.member_total), 0) > 12,
               'members', COALESCE(
                 json_agg(json_build_object(
                   'display_name', workload.display_name,
                   'incomplete_count', workload.incomplete_count
                 ) ORDER BY workload.incomplete_count DESC, workload.display_name),
                 '[]'::json
               )
             )
             FROM (
               SELECT member.display_name,
                 count(DISTINCT task_member.id)::integer AS incomplete_count,
                 count(*) OVER ()::integer AS member_total
               FROM effective_team_tasks member_assignment
               JOIN tasks task_member
                 ON task_member.id = member_assignment.task_id
                 AND task_member.archived_at IS NULL
                 AND task_member.status NOT IN ('done', 'cancelled')
                 AND NOT EXISTS (
                   SELECT 1 FROM tasks child
                   WHERE child.parent_task_id = task_member.id
                     AND child.archived_at IS NULL
                 )
               JOIN task_assignees member_task_assignment
                 ON member_task_assignment.task_id = task_member.id
                 AND member_task_assignment.assignment_kind = 'team'
                 AND member_task_assignment.team_id = project_team.team_id
                 AND member_task_assignment.unassigned_at IS NULL
                 AND member_task_assignment.status NOT IN ('completed', 'unassigned')
               JOIN users member ON member.id = member_task_assignment.user_id
               WHERE member_assignment.project_id = project.id
                 AND member_assignment.team_id = project_team.team_id
                 AND member_assignment.status IN ('ACCEPTED', 'IN_PROGRESS')
               GROUP BY member.id, member.display_name
               ORDER BY incomplete_count DESC, member.display_name
               LIMIT 12
             ) workload
           ), json_build_object(
             'member_total', 0,
             'member_details_truncated', false,
             'members', '[]'::json
           )) AS member_workloads
         FROM latest_team_assignments assignment
         JOIN tasks task ON task.id = assignment.task_id
           AND task.project_id = project.id
           AND task.archived_at IS NULL
           AND task.status <> 'cancelled'
         WHERE assignment.project_id = project.id
           AND assignment.team_id = project_team.team_id
       ) assignment_counts
       WHERE (
         project.project_manager_user_id = $1
         OR EXISTS (
           SELECT 1
           FROM project_team_members current_member
           JOIN group_memberships current_group_member
             ON current_group_member.group_id = current_member.team_id
             AND current_group_member.user_id = $1
             AND current_group_member.left_at IS NULL
           WHERE current_member.project_id = project.id
             AND current_member.team_id = project_team.team_id
             AND current_member.user_id = $1
             AND current_member.left_at IS NULL
         )
       )
       ORDER BY project.due_at ASC NULLS LAST, project.name, team.name
       LIMIT 15`,
      [userId],
    ) : Promise.resolve(undefined),
    scope.projectTeams ? pool.query<Record<string, unknown>>(
      `${accessibleProjectsCte}
      SELECT project.id AS project_id, project.name AS project_name,
        team.id AS team_id, team.name AS team_name,
        CASE
          WHEN project_team.project_team_leader_user_id = $1
            THEN 'Project Team Leader'
          ELSE 'Project Team Member'
        END AS project_team_role,
        count(*) OVER ()::integer AS total_count
      FROM accessible_projects project
      JOIN project_teams project_team
        ON project_team.project_id = project.id
        AND project_team.left_at IS NULL
      JOIN groups team ON team.id = project_team.team_id
        AND team.archived_at IS NULL
      JOIN project_team_members project_member
        ON project_member.project_id = project.id
        AND project_member.team_id = project_team.team_id
        AND project_member.user_id = $1
        AND project_member.left_at IS NULL
      JOIN group_memberships personal_membership
        ON personal_membership.group_id = project_team.team_id
        AND personal_membership.user_id = project_member.user_id
        AND personal_membership.left_at IS NULL
      ORDER BY project.name, team.name, team.id
      LIMIT 30`,
      [userId],
    ) : Promise.resolve(undefined),
    scope.notifications
      ? pool.query<Record<string, unknown>>(
          `SELECT type, payload, created_at,
             count(*) OVER ()::integer AS total_count
           FROM notifications
           WHERE recipient_user_id = $1
             AND read_at IS NULL
             AND (expires_at IS NULL OR expires_at > now())
           ORDER BY created_at DESC
           LIMIT 5`,
          [userId],
        )
      : Promise.resolve({ rows: [] as Array<Record<string, unknown>> }),
  ])

  const taskStats = userTasks?.rows[0]
  const totalProjects = Number(projects?.rows[0]?.total_count ?? 0)
  const totalManagedProjects = Number(
    projects?.rows[0]?.managed_project_count ?? 0,
  )
  const projectTeamRows = teams?.rows ?? []
  const totalProjectTeams = Number(projectTeamRows[0]?.total_count ?? 0)
  const personalTeamRows = personalTeams?.rows ?? []
  const totalPersonalTeams = Number(personalTeamRows[0]?.total_count ?? 0)
  const projectTeamMembershipRows = projectTeamMemberships?.rows ?? []
  const totalProjectTeamMemberships = Number(
    projectTeamMembershipRows[0]?.total_count ?? 0,
  )
  const taskDetails = taskStats?.tasks ?? []
  const notificationRows = notifications.rows
  const notificationTotal = Number(notificationRows[0]?.total_count ?? 0)
  const accessibleProjectRows = projects?.rows ?? []
  const managedProjectRows = accessibleProjectRows.filter(
    (project) => project.is_project_manager === true,
  )

  return {
    ...(scope.personal
      ? {
          userWorkload: {
            total: taskStats?.total ?? 0,
            completed: taskStats?.completed ?? 0,
            incomplete: taskStats?.incomplete ?? 0,
            overdue: taskStats?.overdue ?? 0,
            upcoming: taskStats?.upcoming ?? 0,
            tasks: taskDetails,
            taskDetailsTruncated:
              (taskStats?.incomplete ?? 0) > taskDetails.length,
          },
        }
      : {}),
    ...(projects
      ? {
          accessibleProjects: accessibleProjectRows,
          accessibleProjectsTruncated:
            totalProjects > accessibleProjectRows.length,
          managedProjects: managedProjectRows,
          managedProjectsTruncated:
            totalManagedProjects > managedProjectRows.length,
        }
      : {}),
    ...(scope.teams || scope.projectTeams
      ? {
          personalTeams: personalTeamRows,
          personalTeamsTruncated:
            totalPersonalTeams > personalTeamRows.length,
        }
      : {}),
    ...(scope.projectTeams
      ? {
          projectParticipatingTeams: projectTeamRows,
          projectParticipatingTeamsTruncated:
            totalProjectTeams > projectTeamRows.length,
          projectTeamMemberships: projectTeamMembershipRows,
          projectTeamMembershipsTruncated:
            totalProjectTeamMemberships > projectTeamMembershipRows.length,
        }
      : {}),
    ...(scope.notifications
      ? {
          notifications: notificationRows.map(
            ({ total_count: _totalCount, ...notification }) => notification,
          ),
          notificationsTruncated: notificationTotal > notificationRows.length,
        }
      : {}),
  }
}
