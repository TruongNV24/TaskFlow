import type { Pool } from 'pg'

export type GroupRole = 'owner' | 'admin' | 'member'
export type ProjectRole = 'admin' | 'member'

export interface ProjectAccessContext {
  projectId: string
  userId: string
  role: ProjectRole
  isProjectManager: boolean
  source: 'project_access' | 'legacy_project_membership'
  groupId: string | null
}

export interface TeamContext {
  teamId: string
  userId: string
  role: GroupRole
}

export interface ProjectTeamContext {
  projectId: string
  teamId: string
  userId: string
  isLeader: boolean
  memberLeftAt: string | null
}

export async function resolveProjectAccess(
  pool: Pool,
  projectId: string,
  userId: string,
): Promise<ProjectAccessContext | null> {
  const project = await pool.query<{
    id: string
    project_manager_user_id: string | null
    group_id: string | null
  }>(
    `SELECT id, project_manager_user_id, group_id
     FROM projects
     WHERE id = $1
       AND archived_at IS NULL
     LIMIT 1`,
    [projectId],
  )
  const projectRow = project.rows[0] ?? null
  const managerId = projectRow?.project_manager_user_id ?? null

  if (projectRow) {
    if (managerId === userId) {
      return {
        projectId,
        userId,
        role: 'admin',
        isProjectManager: true,
        source: 'project_access',
        groupId: projectRow.group_id,
      }
    }

    const newAccess = await pool.query<{
      role: ProjectRole
    }>(
      `SELECT role
       FROM project_access_memberships
       WHERE project_id = $1
         AND user_id = $2
         AND left_at IS NULL
       LIMIT 1`,
      [projectId, userId],
    )
    if (newAccess.rows[0]) {
      return {
        projectId,
        userId,
        role: newAccess.rows[0].role,
        isProjectManager: managerId === userId,
        source: 'project_access',
        groupId: projectRow.group_id,
      }
    }
  }

  const legacyAccess = await pool.query<{
    role: ProjectRole
    group_id: string
  }>(
    `SELECT pm.role, pm.group_id
     FROM project_memberships pm
     JOIN projects p
       ON p.id = pm.project_id
      AND p.group_id = pm.group_id
     WHERE pm.project_id = $1
       AND pm.user_id = $2
       AND pm.left_at IS NULL
       AND p.archived_at IS NULL
     LIMIT 1`,
    [projectId, userId],
  )
  if (!legacyAccess.rows[0]) return null

  return {
    projectId,
    userId,
    role: legacyAccess.rows[0].role,
    isProjectManager: managerId === userId,
    source: 'legacy_project_membership',
    groupId: legacyAccess.rows[0].group_id,
  }
}

export async function requireProjectAccess(
  pool: Pool,
  projectId: string,
  userId: string,
): Promise<ProjectAccessContext | null> {
  return resolveProjectAccess(pool, projectId, userId)
}

export async function isIndependentProjectMember(
  pool: Pool,
  projectId: string,
  userId: string,
): Promise<boolean> {
  const result = await pool.query<{ eligible: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM project_access_memberships pam
       WHERE pam.project_id = $1
         AND pam.user_id = $2
         AND pam.left_at IS NULL
         AND NOT EXISTS (
           SELECT 1
           FROM project_team_members ptm
           JOIN project_teams pt
             ON pt.project_id = ptm.project_id
            AND pt.team_id = ptm.team_id
            AND pt.left_at IS NULL
           JOIN group_memberships gm
             ON gm.group_id = ptm.team_id
            AND gm.user_id = ptm.user_id
            AND gm.left_at IS NULL
           WHERE ptm.project_id = pam.project_id
             AND ptm.user_id = pam.user_id
             AND ptm.left_at IS NULL
         )
     ) AS eligible`,
    [projectId, userId],
  )
  return result.rows[0]?.eligible === true
}

export async function resolveTeamMembership(
  pool: Pool,
  teamId: string,
  userId: string,
): Promise<TeamContext | null> {
  const result = await pool.query<{ role: GroupRole }>(
    `SELECT role
     FROM group_memberships
     WHERE group_id = $1
       AND user_id = $2
       AND left_at IS NULL
     LIMIT 1`,
    [teamId, userId],
  )
  if (!result.rows[0]) return null
  return { teamId, userId, role: result.rows[0].role }
}

export async function requireTeamLeader(
  pool: Pool,
  teamId: string,
  userId: string,
): Promise<TeamContext | null> {
  const team = await resolveTeamMembership(pool, teamId, userId)
  return team?.role === 'owner' ? team : null
}

export async function resolveProjectTeamMembership(
  pool: Pool,
  projectId: string,
  teamId: string,
  userId: string,
): Promise<ProjectTeamContext | null> {
  const result = await pool.query<{
    project_team_leader_user_id: string | null
  }>(
    `SELECT pt.project_team_leader_user_id
     FROM project_team_members ptm
     JOIN project_teams pt
       ON pt.project_id = ptm.project_id
      AND pt.team_id = ptm.team_id
      AND pt.left_at IS NULL
     JOIN project_access_memberships pam
       ON pam.project_id = ptm.project_id
      AND pam.user_id = ptm.user_id
      AND pam.left_at IS NULL
     JOIN group_memberships gm
       ON gm.group_id = ptm.team_id
      AND gm.user_id = ptm.user_id
      AND gm.left_at IS NULL
     WHERE ptm.project_id = $1
       AND ptm.team_id = $2
       AND ptm.user_id = $3
       AND ptm.left_at IS NULL
     LIMIT 1`,
    [projectId, teamId, userId],
  )
  if (!result.rows[0]) return null
  return {
    projectId,
    teamId,
    userId,
    isLeader: result.rows[0].project_team_leader_user_id === userId,
    memberLeftAt: null,
  }
}

export async function requireProjectTeamLeader(
  pool: Pool,
  projectId: string,
  teamId: string,
  userId: string,
): Promise<ProjectTeamContext | null> {
  const context = await resolveProjectTeamMembership(pool, projectId, teamId, userId)
  return context?.isLeader ? context : null
}

export async function requireProjectTeamMember(
  pool: Pool,
  projectId: string,
  teamId: string,
  userId: string,
): Promise<ProjectTeamContext | null> {
  return resolveProjectTeamMembership(pool, projectId, teamId, userId)
}

export async function requireActiveTeamTaskAssignment(
  pool: Pool,
  taskId: string,
  projectId: string,
  teamId: string,
): Promise<boolean> {
  const result = await pool.query<{ id: string }>(
    `SELECT id
     FROM task_team_assignments
     WHERE task_id = $1
       AND project_id = $2
       AND team_id = $3
       AND status IN ('ACCEPTED', 'IN_PROGRESS')
       AND released_at IS NULL
     LIMIT 1`,
    [taskId, projectId, teamId],
  )
  return Boolean(result.rows[0])
}

export async function resolveTaskProjectAccess(
  pool: Pool,
  taskId: string,
  userId: string,
): Promise<{
  taskId: string
  projectId: string | null
  groupId: string | null
  projectAccess: ProjectAccessContext | null
  isPersonalOwner: boolean
} | null> {
  const task = await pool.query<{
    id: string
    project_id: string | null
    group_id: string | null
    owner_user_id: string | null
    archived_at: Date | string | null
  }>(
    `SELECT id, project_id, group_id, owner_user_id, archived_at
     FROM tasks
     WHERE id = $1
     LIMIT 1`,
    [taskId],
  )
  if (!task.rows[0]) return null

  const row = task.rows[0]
  if (!row.project_id) {
    return {
      taskId,
      projectId: null,
      groupId: row.group_id,
      projectAccess: null,
      isPersonalOwner: row.owner_user_id === userId,
    }
  }

  const projectAccess = await resolveProjectAccess(pool, row.project_id, userId)
  return {
    taskId,
    projectId: row.project_id,
    groupId: row.group_id,
    projectAccess,
    isPersonalOwner: false,
  }
}

export async function requireTaskAccess(
  pool: Pool,
  taskId: string,
  userId: string,
): Promise<{
  taskId: string
  projectId: string | null
  groupId: string | null
  projectAccess: ProjectAccessContext | null
  isPersonalOwner: boolean
} | null> {
  const context = await resolveTaskProjectAccess(pool, taskId, userId)
  if (!context) return null
  if (!context.projectId) {
    if (context.isPersonalOwner) return context
    if (!context.groupId) return null
    const teamMember = await resolveTeamMembership(pool, context.groupId, userId)
    return teamMember ? context : null
  }
  return context.projectAccess ? context : null
}

