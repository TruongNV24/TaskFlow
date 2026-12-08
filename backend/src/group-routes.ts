import { randomBytes, createHash } from 'node:crypto'
import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool, PoolClient } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'
import {
  isValidTimestamp,
  projectScheduleValidationError,
  taskTimeValidationError,
} from './task-time.js'
import { getNotificationHub, type NotificationEvent } from './notification-hub.js'
import {
  resolveProjectAccess,
  isIndependentProjectMember,
  requireTeamLeader,
  requireProjectTeamLeader,
  requireProjectTeamMember,
} from './authorization.js'

const groupRoles = ['owner', 'admin', 'member'] as const
const projectRoles = ['admin', 'member'] as const
const taskAssignmentStatuses = ['assigned', 'in_progress', 'completed', 'blocked'] as const
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type GroupRole = (typeof groupRoles)[number]
type ProjectRole = (typeof projectRoles)[number]
type AssignmentStatus = (typeof taskAssignmentStatuses)[number]

function asyncRoute(
  action: (request: Request, response: Response) => Promise<void>,
) {
  return async (
    request: Request,
    response: Response,
    next: (error?: unknown) => void,
  ) => {
    try {
      await action(request, response)
    } catch (error) {
      next(error)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getSingleQueryValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function getPathParam(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value
  }

  if (Array.isArray(value) && value.length > 0) {
    return value[0]
  }

  return undefined
}

async function getGroupMembership(
  pool: Pool,
  groupId: string,
  userId: string,
): Promise<{ role: GroupRole } | null> {
  const result = await pool.query<{ role: GroupRole }>(
    `SELECT role
     FROM group_memberships
     WHERE group_id = $1
       AND user_id = $2
       AND left_at IS NULL
     LIMIT 1`,
    [groupId, userId],
  )

  return result.rows[0] ?? null
}

async function getProjectAccess(
  pool: Pool,
  projectId: string,
  userId: string,
): Promise<{
  group_id: string | null
  role: ProjectRole
  is_project_manager: boolean
} | null> {
  const access = await resolveProjectAccess(pool, projectId, userId)
  if (!access) return null
  return {
    group_id: access.groupId,
    role: access.role,
    is_project_manager: access.isProjectManager,
  }
}

interface IncompleteDescendantTask {
  id: string
  title: string
  status: string
  assignees: Array<{
    user_id: string
    display_name: string
    email: string
    status: AssignmentStatus
  }>
}

async function getIncompleteDescendantTasks(
  client: PoolClient,
  groupId: string,
  projectId: string | null,
  taskId: string,
  teamId: string | null,
): Promise<IncompleteDescendantTask[]> {
  const result = await client.query<IncompleteDescendantTask>(
    `WITH RECURSIVE descendants AS (
       SELECT id, parent_task_id, 1 AS depth
       FROM tasks
       WHERE parent_task_id = $1::uuid
         AND group_id = $2::uuid
         AND project_id IS NOT DISTINCT FROM $3::uuid
         AND archived_at IS NULL
       UNION ALL
       SELECT child.id, child.parent_task_id, parent.depth + 1
       FROM tasks child
       JOIN descendants parent ON child.parent_task_id = parent.id
       WHERE child.group_id = $2::uuid
         AND child.project_id IS NOT DISTINCT FROM $3::uuid
         AND child.archived_at IS NULL
         AND parent.depth < 100
     ),
     locked_tasks AS (
       SELECT task.id, task.title, task.status
       FROM tasks task
       JOIN descendants ON descendants.id = task.id
       FOR UPDATE OF task
     )
     SELECT task.id, task.title, task.status,
       COALESCE(
         jsonb_agg(jsonb_build_object(
           'user_id', assignee.user_id,
           'display_name', member.display_name,
           'email', member.email,
           'status', assignee.status
         )) FILTER (WHERE assignee.user_id IS NOT NULL),
         '[]'::jsonb
       ) AS assignees
     FROM locked_tasks task
     LEFT JOIN task_assignees assignee
       ON assignee.task_id = task.id
      AND assignee.group_id = $2::uuid
      AND assignee.unassigned_at IS NULL
      AND assignee.status <> 'unassigned'
      AND (
        (assignee.assignment_kind = 'team' AND assignee.team_id = $4::uuid)
        OR (
          assignee.assignment_kind IN ('legacy', 'direct')
          AND assignee.team_id IS NULL
          AND EXISTS (
            SELECT 1
            FROM project_team_members project_member
            JOIN project_teams project_team
              ON project_team.project_id = project_member.project_id
             AND project_team.team_id = project_member.team_id
             AND project_team.left_at IS NULL
            WHERE project_member.project_id = $3::uuid
              AND project_member.team_id = $4::uuid
              AND project_member.user_id = assignee.user_id
              AND project_member.left_at IS NULL
          )
        )
      )
     LEFT JOIN users member ON member.id = assignee.user_id
     WHERE task.status NOT IN ('done', 'cancelled')
     GROUP BY task.id, task.title, task.status
     ORDER BY task.id`,
    [taskId, groupId, projectId, teamId],
  )
  return result.rows
}

function describeIncompleteDescendantTasks(tasks: IncompleteDescendantTask[]): string {
  return tasks.map((task) => {
    const assignees = task.assignees
      .filter((assignee) => assignee.status !== 'completed')
      .map((assignee) => assignee.display_name || assignee.email)
    return assignees.length > 0
      ? `${task.title} (${assignees.join(', ')})`
      : `${task.title} (không có thành viên nào còn phần việc đang mở)`
  }).join('; ')
}

async function completeTeamTaskAssignees(
  client: PoolClient,
  taskId: string,
  groupId: string,
  teamId: string,
  leaderUserId: string,
): Promise<boolean> {
  const result = await client.query<{ user_id: string }>(
    `UPDATE task_assignees
     SET status = 'completed'
     WHERE task_id = $1::uuid
       AND group_id = $2::uuid
       AND team_id = $3::uuid
       AND assignment_kind = 'team'
       AND unassigned_at IS NULL
     RETURNING user_id`,
    [taskId, groupId, teamId],
  )
  return result.rows.some((assignee) => assignee.user_id === leaderUserId)
}

async function ensureUserExists(pool: Pool, email: string): Promise<{ id: string; email: string } | null> {
  const result = await pool.query<{ id: string; email: string }>(
    `SELECT id, email
     FROM users
     WHERE lower(email) = lower($1)
       AND deleted_at IS NULL
     LIMIT 1`,
    [email],
  )

  return result.rows[0] ?? null
}

async function getUserEmailById(pool: Pool, userId: string): Promise<string | null> {
  const result = await pool.query<{ email: string }>(
    `SELECT email
     FROM users
     WHERE id = $1
       AND deleted_at IS NULL
     LIMIT 1`,
    [userId],
  )

  return result.rows[0]?.email ?? null
}

function isValidGroupInput(body: unknown): body is { name: string; description?: string | null } {
  if (!isRecord(body)) {
    return false
  }

  return (
    typeof body.name === 'string' &&
    body.name.trim().length > 0 &&
    body.name.trim().length <= 100 &&
    (!('description' in body) ||
      body.description === null ||
      (typeof body.description === 'string' && body.description.length <= 2000))
  )
}

function isValidProjectInput(body: unknown): body is {
  name: string
  description?: string | null
  startDate?: string | null
  dueAt?: string | null
} {
  return (
    isValidGroupInput(body) &&
    isRecord(body) &&
    (!('startDate' in body) || body.startDate === null || isValidDateOnly(body.startDate)) &&
    (!('dueAt' in body) || body.dueAt === null || isValidIsoDateTime(body.dueAt))
  )
}

function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function isValidIsoDateTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

function isValidTaskInput(body: unknown, requireTitle = true): body is {
  title: string
  description?: string | null
  status?: 'todo' | 'in_progress' | 'done' | 'cancelled'
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  startDate?: string | null
  dueAt?: string | null
  projectId?: string | null
  parentTaskId?: string | null
  assigneeUserIds?: string[]
  assignmentKind?: 'legacy' | 'direct' | 'team' | 'none'
  teamId?: string | null
} {
  if (!isRecord(body)) {
    return false
  }

  if (
    (requireTitle && typeof body.title !== 'string') ||
    ('title' in body &&
      (typeof body.title !== 'string' ||
        body.title.trim().length === 0 ||
        body.title.trim().length > 200))
  ) {
    return false
  }

  if (
    'description' in body &&
    body.description !== null &&
    (typeof body.description !== 'string' || body.description.length > 5000)
  ) {
    return false
  }

  if (
    'status' in body &&
    body.status !== undefined &&
    !['todo', 'in_progress', 'done', 'cancelled'].includes(String(body.status))
  ) {
    return false
  }

  if (
    'priority' in body &&
    body.priority !== undefined &&
    !['low', 'medium', 'high', 'urgent'].includes(String(body.priority))
  ) {
    return false
  }

  if (
    'startDate' in body &&
    body.startDate !== null &&
    !isValidDateOnly(body.startDate)
  ) {
    return false
  }

  if (
    'dueAt' in body &&
    body.dueAt !== null &&
    !isValidTimestamp(body.dueAt)
  ) {
    return false
  }

  if (
    'projectId' in body &&
    body.projectId !== null &&
    (typeof body.projectId !== 'string' || body.projectId.length === 0)
  ) {
    return false
  }

  if (
    'parentTaskId' in body &&
    body.parentTaskId !== null &&
    (typeof body.parentTaskId !== 'string' || !uuidPattern.test(body.parentTaskId))
  ) {
    return false
  }

  if (
    'assigneeUserIds' in body &&
    body.assigneeUserIds !== undefined &&
    (!Array.isArray(body.assigneeUserIds) ||
      body.assigneeUserIds.some((value) => typeof value !== 'string'))
  ) {
    return false
  }

  if (
    'assignmentKind' in body &&
    body.assignmentKind !== undefined &&
    !['legacy', 'direct', 'team', 'none'].includes(String(body.assignmentKind))
  ) {
    return false
  }

  if (
    'teamId' in body &&
    body.teamId !== null &&
    (typeof body.teamId !== 'string' || !uuidPattern.test(body.teamId))
  ) {
    return false
  }

  return true
}

function isValidUserRole(value: unknown): value is GroupRole {
  return typeof value === 'string' && groupRoles.includes(value as GroupRole)
}

function isValidAssignmentUpdateStatus(
  value: unknown,
): value is 'in_progress' | 'completed' {
  return value === 'in_progress' || value === 'completed'
}

function canManageTaskAssignments(
  groupRole: GroupRole,
  projectRole: ProjectRole | null,
): boolean {
  return groupRole === 'owner' || groupRole === 'admin' || projectRole === 'admin'
}

async function logTeamAssignmentStatusChange(
  client: PoolClient,
  teamId: string,
  actorUserId: string,
  assignmentId: string,
  projectId: string,
  status: 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED',
) {
  await client.query(
    `INSERT INTO activity_logs (
       group_id, actor_user_id, event_type, target_type, target_id, metadata
     )
     SELECT $1::uuid, $2::uuid, 'task_team_assignment_status_changed',
       'task_team_assignment', $3::uuid,
       jsonb_build_object(
         'project_id', $4::uuid::text,
         'team_id', $1::uuid::text,
         'status', $5::text
       )
     WHERE NOT EXISTS (
       SELECT 1 FROM activity_logs
       WHERE actor_user_id = $2::uuid
         AND event_type = 'task_team_assignment_status_changed'
         AND target_type = 'task_team_assignment'
         AND target_id = $3::uuid
         AND metadata->>'status' = $5::text
     )`,
    [teamId, actorUserId, assignmentId, projectId, status],
  )
}

interface TeamTaskAssignmentRecord {
  id: string
  task_id: string
  project_id: string
  team_id: string
  status: string
  assigned_at: string
  created_at: string
}

async function lockEligibleProjectTeam(
  client: PoolClient,
  projectId: string,
  teamId: string,
): Promise<{ team_id: string; project_team_leader_user_id: string } | null> {
  const result = await client.query<{
    team_id: string
    project_team_leader_user_id: string
  }>(
    `SELECT pt.team_id, pt.project_team_leader_user_id
     FROM project_teams pt
     JOIN project_team_invitations pti
       ON pti.id = pt.accepted_invitation_id
      AND pti.project_id = pt.project_id
      AND pti.team_id = pt.team_id
      AND pti.status = 'ACCEPTED'
     JOIN project_team_members ptm
       ON ptm.project_id = pt.project_id
      AND ptm.team_id = pt.team_id
      AND ptm.user_id = pt.project_team_leader_user_id
      AND ptm.left_at IS NULL
     JOIN project_access_memberships pam
       ON pam.project_id = ptm.project_id
      AND pam.user_id = ptm.user_id
      AND pam.left_at IS NULL
     JOIN group_memberships gm
       ON gm.group_id = ptm.team_id
      AND gm.user_id = ptm.user_id
      AND gm.left_at IS NULL
     WHERE pt.project_id = $1::uuid
       AND pt.team_id = $2::uuid
       AND pt.left_at IS NULL
       AND pt.project_team_leader_user_id IS NOT NULL
     FOR UPDATE OF pt`,
    [projectId, teamId],
  )
  return result.rows[0] ?? null
}

async function getInheritedProjectTeamId(
  pool: Pool | PoolClient,
  taskId: string,
  projectId: string,
  groupId: string,
): Promise<string | null> {
  const result = await pool.query<{ team_id: string }>(
    `WITH RECURSIVE ancestor_tasks(id, parent_task_id, depth) AS (
       SELECT id, parent_task_id, 0
       FROM tasks
       WHERE id = $1 AND project_id = $2 AND group_id = $3
         AND archived_at IS NULL
       UNION ALL
       SELECT parent.id, parent.parent_task_id, child.depth + 1
       FROM tasks parent
       JOIN ancestor_tasks child ON parent.id = child.parent_task_id
       WHERE parent.project_id = $2 AND parent.group_id = $3
         AND parent.archived_at IS NULL
         AND child.depth < 100
     )
     SELECT tta.team_id
     FROM ancestor_tasks ancestor
     JOIN task_team_assignments tta ON tta.task_id = ancestor.id
     JOIN project_teams pt
       ON pt.project_id = tta.project_id
      AND pt.team_id = tta.team_id
      AND pt.left_at IS NULL
     JOIN project_team_invitations pti
       ON pti.id = pt.accepted_invitation_id
      AND pti.project_id = pt.project_id
      AND pti.team_id = pt.team_id
      AND pti.status = 'ACCEPTED'
     JOIN task_assignees responsibility
       ON responsibility.task_id = tta.task_id
      AND responsibility.group_id = $3
      AND responsibility.user_id = pt.project_team_leader_user_id
      AND responsibility.team_id = tta.team_id
      AND responsibility.assignment_kind = 'team'
      AND responsibility.unassigned_at IS NULL
      AND responsibility.status IN ('assigned', 'in_progress')
     WHERE tta.project_id = $2
       AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
       AND tta.released_at IS NULL
     ORDER BY ancestor.depth
     LIMIT 1`,
    [taskId, projectId, groupId],
  )
  return result.rows[0]?.team_id ?? null
}

async function createTeamTaskAssignment(
  client: PoolClient,
  input: {
    taskId: string
    projectId: string
    teamId: string
    teamLeaderUserId: string
    assignedByUserId: string
  },
): Promise<{ assignment: TeamTaskAssignmentRecord; notification: NotificationEvent | null }> {
  const assignmentResult = await client.query<TeamTaskAssignmentRecord>(
    `INSERT INTO task_team_assignments (
       task_id, project_id, team_id, assigned_by_user_id, status, assigned_at
     )
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'PENDING', now())
     RETURNING id, task_id, project_id, team_id, status, assigned_at, created_at`,
    [input.taskId, input.projectId, input.teamId, input.assignedByUserId],
  )
  const assignment = assignmentResult.rows[0]
  if (!assignment) throw new Error('Task Team Assignment insert did not return a row.')

  await client.query(
    `INSERT INTO activity_logs (
       group_id, actor_user_id, event_type, target_type, target_id, metadata
     )
     SELECT $1::uuid, $2::uuid, 'task_team_assigned',
       'task_team_assignment', $3::uuid,
       jsonb_build_object(
         'project_id', $4::uuid::text,
         'team_id', $1::uuid::text,
         'task_id', $5::uuid::text
       )
     WHERE NOT EXISTS (
       SELECT 1 FROM activity_logs
       WHERE actor_user_id = $2::uuid
         AND event_type = 'task_team_assigned'
         AND target_type = 'task_team_assignment'
         AND target_id = $3::uuid
     )`,
    [input.teamId, input.assignedByUserId, assignment.id, input.projectId, input.taskId],
  )

  const notificationResult = await client.query<NotificationEvent>(
    `INSERT INTO notifications (
       recipient_user_id, group_id, type, target_type, target_id, payload
     )
     SELECT $1::uuid, $2::uuid,
       'TASK_TEAM_ASSIGNMENT_PENDING', 'task_team_assignment', $3::uuid,
       jsonb_build_object(
         'title', 'Task mới đang chờ Team tiếp nhận',
         'message', 'Một Task thuộc Project đã được giao cho Team.'
       )
     WHERE NOT EXISTS (
       SELECT 1 FROM notifications n
       WHERE n.recipient_user_id = $1::uuid
         AND n.type = 'TASK_TEAM_ASSIGNMENT_PENDING'
         AND n.target_type = 'task_team_assignment'
         AND n.target_id = $3::uuid
     )
     RETURNING id, recipient_user_id, group_id, type, target_type,
       target_id, payload, created_at`,
    [input.teamLeaderUserId, input.teamId, assignment.id],
  )

  return {
    assignment,
    notification: notificationResult.rows[0] ?? null,
  }
}

export function createGroupRouter(
  pool: Pool,
  authService: AuthService,
  cookieOptions: {
    httpOnly: boolean
    secure: boolean
    sameSite: 'lax'
    path: string
  },
  invitationOptions: {
    frontendOrigin: string
    emailConfigured: boolean
    sendInvitationEmail: (
      email: string,
      groupName: string,
      inviterName: string,
      role: 'admin' | 'member',
      invitationUrl: string,
    ) => Promise<void>
  },
) {
  const router = Router()
  const requireAuth = createRequireAuth(authService, cookieOptions)
  const notificationHub = getNotificationHub(pool)
  router.use(requireAuth)

  router.get('/', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      role: GroupRole
      archived_at: string | null
      created_at: string
      updated_at: string
    }>(
      `SELECT g.id, g.name, g.description, gm.role, g.archived_at, g.created_at, g.updated_at
       FROM groups g
       JOIN group_memberships gm ON gm.group_id = g.id
       WHERE gm.user_id = $1
         AND gm.left_at IS NULL
       ORDER BY g.updated_at DESC`,
      [userId],
    )

    response.json({ groups: result.rows })
  }))

  router.post('/', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    if (!isValidGroupInput(request.body)) {
      response.status(400).json({
        error: 'invalid_group',
        message: 'Tên nhóm không hợp lệ.',
      })
      return
    }

    const { name, description } = request.body
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query<{
        id: string
        name: string
        description: string | null
      }>(
        `INSERT INTO groups (name, description, created_by_user_id)
         VALUES ($1, $2, $3)
         RETURNING id, name, description`,
        [name.trim(), description ? description.trim() : null, userId],
      )

      const group = result.rows[0]
      if (!group) {
        throw new Error('Group insert did not return a group.')
      }

      await client.query(
        `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
         VALUES ($1, $2, 'owner', now())`,
        [group.id, userId],
      )
      await client.query('COMMIT')

      response.status(201).json({ group })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.get('/:groupId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = typeof request.params.groupId === 'string' ? request.params.groupId : ''
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      created_by_user_id: string
      created_at: string
      updated_at: string
      archived_at: string | null
      role: GroupRole
    }>(
      `SELECT g.id, g.name, g.description, g.created_by_user_id, g.created_at, g.updated_at, g.archived_at, gm.role
       FROM groups g
       JOIN group_memberships gm ON gm.group_id = g.id
       WHERE g.id = $1 AND gm.user_id = $2 AND gm.left_at IS NULL
       LIMIT 1`,
      [groupId, userId],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'group_not_found',
        message: 'Nhóm không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.json({ group: result.rows[0] })
  }))

  router.patch('/:groupId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền cập nhật nhóm.',
      })
      return
    }

    if (!isRecord(request.body)) {
      response.status(400).json({
        error: 'invalid_group',
        message: 'Dữ liệu nhóm không hợp lệ.',
      })
      return
    }

    const updates: string[] = []
    const values: Array<string | null> = [groupId]

    if ('name' in request.body) {
      const name = String(request.body.name).trim()
      if (!name || name.length > 100) {
        response.status(400).json({
          error: 'invalid_group',
          message: 'Tên nhóm phải từ 1 đến 100 ký tự.',
        })
        return
      }
      updates.push(`name = $${values.length + 1}`)
      values.push(name)
    }

    if ('description' in request.body) {
      const description = request.body.description === null ? null : String(request.body.description)
      if (description !== null && description.length > 2000) {
        response.status(400).json({
          error: 'invalid_group',
          message: 'Mô tả nhóm tối đa 2.000 ký tự.',
        })
        return
      }
      updates.push(`description = $${values.length + 1}`)
      values.push(description)
    }

    if (updates.length === 0) {
      response.status(400).json({
        error: 'invalid_group',
        message: 'Hãy nhập ít nhất một thông tin cần cập nhật.',
      })
      return
    }

    updates.push('updated_at = now()')
    const result = await pool.query<{
      id: string
      name: string
      description: string | null
    }>(
      `UPDATE groups
       SET ${updates.join(', ')}
       WHERE id = $1
         AND archived_at IS NULL
       RETURNING id, name, description`,
      values,
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'group_not_found',
        message: 'Nhóm không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.json({ group: result.rows[0] })
  }))

  router.delete('/:groupId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền lưu trữ nhóm.',
      })
      return
    }

    const result = await pool.query(
      `UPDATE groups
       SET archived_at = now(), updated_at = now()
       WHERE id = $1
         AND archived_at IS NULL
       RETURNING id`,
      [groupId],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'group_not_found',
        message: 'Nhóm không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.status(204).end()
  }))

  router.get('/:groupId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      email: string
      display_name: string
      role: GroupRole
      joined_at: string
    }>(
      `SELECT u.id, u.email, u.display_name, gm.role, gm.joined_at
       FROM group_memberships gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = $1
         AND gm.left_at IS NULL
       ORDER BY gm.role DESC, gm.joined_at ASC`,
      [groupId],
    )

    response.json({ members: result.rows })
  }))

  router.post('/:groupId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Chỉ owner/admin mới có thể thêm thành viên.',
      })
      return
    }

    const payload = request.body as Record<string, unknown> | undefined
    const email = getSingleQueryValue(payload?.email)
    const role = getSingleQueryValue(payload?.role) ?? 'member'
    if (!email || !email.includes('@') || !isValidUserRole(role)) {
      response.status(400).json({
        error: 'invalid_member',
        message: 'Email hoặc vai trò thành viên không hợp lệ.',
      })
      return
    }

    const targetUser = await ensureUserExists(pool, email)
    if (!targetUser) {
      response.status(404).json({
        error: 'user_not_found',
        message: 'Không tìm thấy người dùng để thêm vào nhóm.',
      })
      return
    }

    const existing = await getGroupMembership(pool, groupId, targetUser.id)
    if (existing) {
      response.status(409).json({
        error: 'already_member',
        message: 'Người dùng đã là thành viên của nhóm.',
      })
      return
    }

    const result = await pool.query<{ user_id: string; role: GroupRole }>(
      `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, now())
       RETURNING user_id, role`,
      [groupId, targetUser.id, role],
    )

    response.status(201).json({ member: result.rows[0] })
  }))

  router.patch('/:groupId/members/:userId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const targetUserId = getPathParam(request.params.userId)
    if (!targetUserId) {
      response.status(400).json({
        error: 'invalid_user_id',
        message: 'Missing user identifier.',
      })
      return
    }
    const requesterMembership = await getGroupMembership(pool, groupId, userId)
    if (!requesterMembership || !['owner', 'admin'].includes(requesterMembership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền quản lý thành viên.',
      })
      return
    }

    const payload = request.body as Record<string, unknown> | undefined
    const role = getSingleQueryValue(payload?.role)
    if (!role || !isValidUserRole(role)) {
      response.status(400).json({
        error: 'invalid_member',
        message: 'Vai trò thành viên không hợp lệ.',
      })
      return
    }

    if (targetUserId === userId && role !== 'owner' && requesterMembership.role === 'owner') {
      // allow owner to demote themselves only through explicit update; DB constraint still keeps one active owner.
    }

    const member = await getGroupMembership(pool, groupId, targetUserId)
    if (!member) {
      response.status(404).json({
        error: 'member_not_found',
        message: 'Thành viên không tồn tại trong nhóm.',
      })
      return
    }

    if (member.role === 'owner' && role !== 'owner' && requesterMembership.role !== 'owner') {
      response.status(403).json({
        error: 'forbidden',
        message: 'Chỉ owner mới đổi vai trò của owner.',
      })
      return
    }

    const result = await pool.query<{ user_id: string; role: GroupRole }>(
      `UPDATE group_memberships
       SET role = $3
       WHERE group_id = $1
         AND user_id = $2
         AND left_at IS NULL
       RETURNING user_id, role`,
      [groupId, targetUserId, role],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'member_not_found',
        message: 'Không thể cập nhật vai trò của thành viên.',
      })
      return
    }

    response.json({ member: result.rows[0] })
  }))

  router.delete('/:groupId/members/:userId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const targetUserId = getPathParam(request.params.userId)
    if (!targetUserId) {
      response.status(400).json({
        error: 'invalid_user_id',
        message: 'Missing user identifier.',
      })
      return
    }
    const requesterMembership = await getGroupMembership(pool, groupId, userId)
    if (!requesterMembership || !['owner', 'admin'].includes(requesterMembership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền xóa thành viên.',
      })
      return
    }

    const targetMembership = await getGroupMembership(pool, groupId, targetUserId)
    if (!targetMembership) {
      response.status(404).json({
        error: 'member_not_found',
        message: 'Thành viên không tồn tại trong nhóm.',
      })
      return
    }

    if (targetMembership.role === 'owner' && requesterMembership.role !== 'owner') {
      response.status(403).json({
        error: 'forbidden',
        message: 'Chỉ owner mới có thể xóa owner.',
      })
      return
    }

    const activeLeaderProjects = await pool.query<{ project_id: string }>(
      `SELECT pt.project_id
       FROM project_teams pt
       JOIN project_team_members ptm
         ON ptm.project_id = pt.project_id
        AND ptm.team_id = pt.team_id
        AND ptm.user_id = pt.project_team_leader_user_id
       WHERE pt.team_id = $1
         AND pt.project_team_leader_user_id = $2
         AND pt.left_at IS NULL
         AND ptm.left_at IS NULL`,
      [groupId, targetUserId],
    )
    if (activeLeaderProjects.rows.length > 0) {
      response.status(409).json({
        error: 'project_team_leader_replacement_required',
        message: 'Thành viên đang là Project Team Leader. Hãy thay thế Leader trong từng Project trước khi rời Team.',
        projectIds: activeLeaderProjects.rows.map((row) => row.project_id),
      })
      return
    }

    const result = await pool.query(
      `UPDATE group_memberships
       SET left_at = now()
       WHERE group_id = $1
         AND user_id = $2
         AND left_at IS NULL
       RETURNING user_id`,
      [groupId, targetUserId],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'member_not_found',
        message: 'Không thể rời hoặc xóa thành viên.',
      })
      return
    }

    response.status(204).end()
  }))

  router.get('/invitations/received', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      group_id: string
      group_name: string
      inviter_name: string
      role: 'admin' | 'member'
      created_at: string
      expires_at: string
    }>(
      `SELECT gi.id, gi.group_id, g.name AS group_name,
         inviter.display_name AS inviter_name, gi.role, gi.created_at, gi.expires_at
       FROM group_invitations gi
       JOIN groups g ON g.id = gi.group_id AND g.archived_at IS NULL
       JOIN users inviter ON inviter.id = gi.invited_by_user_id
       JOIN users recipient ON lower(recipient.email) = lower(gi.email)
       WHERE recipient.id = $1
         AND recipient.deleted_at IS NULL
         AND gi.accepted_at IS NULL
         AND gi.revoked_at IS NULL
         AND gi.declined_at IS NULL
         AND gi.expires_at > now()
       ORDER BY gi.created_at DESC`,
      [userId],
    )
    response.json({ invitations: result.rows })
  }))

  router.get('/invitations/:token', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const token = getPathParam(request.params.token)
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }
    if (!token) {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Mã lời mời không hợp lệ.',
      })
      return
    }

    const tokenHash = createHash('sha256').update(token).digest()
    const result = await pool.query<{
      id: string
      group_id: string
      group_name: string
      inviter_name: string
      email: string
      role: 'admin' | 'member'
      created_at: string
      expires_at: string
    }>(
      `SELECT gi.id, gi.group_id, g.name AS group_name,
         inviter.display_name AS inviter_name, gi.email, gi.role,
         gi.created_at, gi.expires_at
       FROM group_invitations gi
       JOIN groups g ON g.id = gi.group_id AND g.archived_at IS NULL
       JOIN users inviter ON inviter.id = gi.invited_by_user_id
       WHERE gi.token_hash = $1
         AND gi.accepted_at IS NULL
         AND gi.revoked_at IS NULL
         AND gi.declined_at IS NULL
         AND gi.expires_at > now()
       LIMIT 1`,
      [tokenHash],
    )
    const invitation = result.rows[0]
    if (!invitation) {
      response.status(404).json({
        error: 'invitation_unavailable',
        message: 'Lời mời không hợp lệ, đã hết hạn hoặc không còn hiệu lực.',
      })
      return
    }

    const currentUserEmail = await getUserEmailById(pool, userId)
    if (invitation.email.toLowerCase() !== currentUserEmail?.toLowerCase()) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Lời mời chỉ dành cho tài khoản được mời.',
      })
      return
    }
    response.json({ invitation })
  }))

  router.get('/:groupId/invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền xem lời mời nhóm.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      email: string
      role: GroupRole
      inviter_name: string
      created_at: string
      expires_at: string
      accepted_at: string | null
      revoked_at: string | null
      declined_at: string | null
    }>(
      `SELECT gi.id, gi.email, gi.role, gi.created_at, gi.expires_at,
         gi.accepted_at, gi.revoked_at, gi.declined_at,
         inviter.display_name AS inviter_name
       FROM group_invitations gi
       JOIN users inviter ON inviter.id = gi.invited_by_user_id
       WHERE gi.group_id = $1
         AND gi.accepted_at IS NULL
         AND gi.revoked_at IS NULL
         AND gi.declined_at IS NULL
       ORDER BY gi.created_at DESC`,
      [groupId],
    )

    response.json({ invitations: result.rows })
  }))

  router.post('/:groupId/invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền mời thành viên.',
      })
      return
    }

    const payload = request.body as Record<string, unknown> | undefined
    const email = getSingleQueryValue(payload?.email)
    const role = getSingleQueryValue(payload?.role) ?? 'member'
    if (!email || !email.includes('@') || !isValidUserRole(role) || role === 'owner') {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Email hoặc vai trò lời mời không hợp lệ.',
      })
      return
    }

    const normalizedEmail = email.trim().toLowerCase()
    const existingMembership = await pool.query(
      `SELECT 1 FROM group_memberships gm
       JOIN users u ON u.id = gm.user_id
       WHERE gm.group_id = $1 AND lower(u.email) = $2 AND gm.left_at IS NULL
       LIMIT 1`,
      [groupId, normalizedEmail],
    )
    if (existingMembership.rows[0]) {
      response.status(409).json({
        error: 'already_member',
        message: 'Người dùng này đã là thành viên của nhóm.',
      })
      return
    }
    const existingInvitation = await pool.query(
      `SELECT 1 FROM group_invitations
       WHERE group_id = $1 AND lower(email) = $2
         AND accepted_at IS NULL AND revoked_at IS NULL
         AND declined_at IS NULL AND expires_at > now()
       LIMIT 1`,
      [groupId, normalizedEmail],
    )
    if (existingInvitation.rows[0]) {
      response.status(409).json({
        error: 'invitation_pending',
        message: 'Đã có lời mời đang chờ cho email này.',
      })
      return
    }

    const groupResult = await pool.query<{ name: string; inviter_name: string }>(
      `SELECT g.name, u.display_name AS inviter_name
       FROM groups g JOIN users u ON u.id = $2
       WHERE g.id = $1 AND g.archived_at IS NULL`,
      [groupId, userId],
    )
    const group = groupResult.rows[0]
    if (!group) {
      response.status(404).json({
        error: 'group_not_found',
        message: 'Nhóm không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    const token = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(token).digest()
    const invitationUrl = `${invitationOptions.frontendOrigin}/invite/group?token=${encodeURIComponent(token)}`
    const client = await pool.connect()
    let invitation: { id: string; email: string; role: GroupRole; created_at: string; expires_at: string }
    try {
      await client.query('BEGIN')
      const expiredInvitations = await client.query<{ id: string }>(
        `UPDATE group_invitations
         SET revoked_at = now()
         WHERE group_id = $1 AND lower(email) = $2
           AND accepted_at IS NULL AND revoked_at IS NULL
           AND declined_at IS NULL AND expires_at <= now()`,
        [groupId, normalizedEmail],
      )
      if (expiredInvitations.rows.length > 0) {
        await client.query(
          `UPDATE notifications
           SET processed_at = COALESCE(processed_at, now())
           WHERE invitation_id = ANY($1::uuid[])`,
          [expiredInvitations.rows.map((item) => item.id)],
        )
      }
      const result = await client.query<typeof invitation>(
        `INSERT INTO group_invitations (group_id, invited_by_user_id, email, role, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '7 days')
         RETURNING id, email, role, created_at, expires_at`,
        [groupId, userId, normalizedEmail, role, tokenHash],
      )
      invitation = result.rows[0]
      if (!invitation) {
        throw new Error('Invitation insert did not return an invitation.')
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'group_invitation_created', 'invitation', $3, $4::jsonb)`,
        [groupId, userId, invitation.id, JSON.stringify({ email: normalizedEmail, role })],
      )
      const notificationResult = await client.query<NotificationEvent>(
        `INSERT INTO notifications (
           recipient_user_id, group_id, type, target_type, target_id,
           payload, expires_at, invitation_id
         )
         SELECT recipient.id, gi.group_id, 'GROUP_INVITATION',
           'group_invitation', gi.id,
           jsonb_build_object(
             'title', 'Lời mời tham gia nhóm',
             'message', inviter.display_name || ' đã mời bạn tham gia ' || g.name || '.',
             'inviter_name', inviter.display_name,
             'group_name', g.name,
             'role', gi.role
           ),
           gi.expires_at, gi.id
         FROM group_invitations gi
         JOIN groups g ON g.id = gi.group_id
         JOIN users inviter ON inviter.id = gi.invited_by_user_id
         JOIN users recipient ON lower(recipient.email) = lower(gi.email)
           AND recipient.deleted_at IS NULL
         WHERE gi.id = $1
         ON CONFLICT (invitation_id) WHERE invitation_id IS NOT NULL DO NOTHING
         RETURNING id, recipient_user_id, group_id, type, target_type, target_id, payload, created_at`,
        [invitation.id],
      )
      await client.query('COMMIT')
      for (const notification of notificationResult.rows) {
        notificationHub.publishNotification(notification)
      }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }

    let emailStatus: 'sent' | 'not_configured' | 'failed' = 'not_configured'
    if (invitationOptions.emailConfigured) {
      try {
        await invitationOptions.sendInvitationEmail(
          normalizedEmail,
          group.name,
          group.inviter_name,
          role,
          invitationUrl,
        )
        emailStatus = 'sent'
      } catch {
        emailStatus = 'failed'
      }
    }

    response.status(201).json({
      invitation: { ...invitation, inviter_name: group.inviter_name },
      inviteUrl: invitationUrl,
      emailStatus,
    })
  }))

  router.post('/invitations/:token/accept', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const token = typeof request.params.token === 'string' ? request.params.token : ''
    if (!token) {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Mã lời mời không hợp lệ.',
      })
      return
    }

    const currentUserEmail = await getUserEmailById(pool, userId)
    if (!currentUserEmail) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Tài khoản không còn hoạt động.',
      })
      return
    }

    const tokenHash = createHash('sha256').update(token).digest()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const invitationResult = await client.query<{
        id: string
        group_id: string
        email: string
        role: 'admin' | 'member'
      }>(
        `SELECT gi.id, gi.group_id, gi.email, gi.role
         FROM group_invitations gi
         JOIN groups g ON g.id = gi.group_id AND g.archived_at IS NULL
         WHERE (gi.token_hash = $1 OR gi.id::text = $2)
           AND gi.accepted_at IS NULL
           AND gi.revoked_at IS NULL
           AND gi.declined_at IS NULL
           AND gi.expires_at > now()
         LIMIT 1 FOR UPDATE OF gi`,
        [tokenHash, token],
      )
      const invitation = invitationResult.rows[0]
      if (!invitation) {
        await client.query('ROLLBACK')
        response.status(400).json({
          error: 'invalid_invitation',
          message: 'Lời mời không hợp lệ, đã hết hạn hoặc không còn hiệu lực.',
        })
        return
      }

      if (invitation.email.toLowerCase() !== currentUserEmail.toLowerCase()) {
        await client.query('ROLLBACK')
        response.status(403).json({
          error: 'forbidden',
          message: 'Lời mời chỉ được chấp nhận bởi người dùng được mời.',
        })
        return
      }

      const existing = await client.query<{ left_at: string | null }>(
        `SELECT left_at FROM group_memberships
         WHERE group_id = $1 AND user_id = $2
         FOR UPDATE`,
        [invitation.group_id, userId],
      )
      if (existing.rows[0]?.left_at === null) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'already_member',
          message: 'Bạn đã là thành viên của nhóm.',
        })
        return
      }

      await client.query(
        `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (group_id, user_id) DO UPDATE
         SET role = EXCLUDED.role, joined_at = now(), left_at = NULL`,
        [invitation.group_id, userId, invitation.role],
      )
      const accepted = await client.query(
        `UPDATE group_invitations SET accepted_at = now()
         WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
           AND declined_at IS NULL AND expires_at > now()
         RETURNING id`,
        [invitation.id],
      )
      if (!accepted.rowCount) {
        await client.query('ROLLBACK')
        response.status(400).json({
          error: 'invitation_unavailable',
          message: 'Lời mời đã hết hạn hoặc không còn hiệu lực.',
        })
        return
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'group_invitation_accepted', 'invitation', $3, $4::jsonb)`,
        [invitation.group_id, userId, invitation.id, JSON.stringify({ role: invitation.role })],
      )
      await client.query(
        `UPDATE notifications
         SET processed_at = COALESCE(processed_at, now()),
             read_at = COALESCE(read_at, now())
         WHERE invitation_id = $1 AND recipient_user_id = $2`,
        [invitation.id, userId],
      )
      await client.query('COMMIT')

      response.json({
        message: 'Lời mời đã được chấp nhận.',
        groupId: invitation.group_id,
        role: invitation.role,
      })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.post('/invitations/:invitationId/decline', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !invitationId) {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Lời mời không hợp lệ.',
      })
      return
    }

    const currentUserEmail = await getUserEmailById(pool, userId)
    if (!currentUserEmail) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Tài khoản không còn hoạt động.',
      })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query<{ id: string; group_id: string; email: string }>(
        `SELECT gi.id, gi.group_id, gi.email
         FROM group_invitations gi
         JOIN groups g ON g.id = gi.group_id AND g.archived_at IS NULL
         WHERE gi.id = $1 AND gi.accepted_at IS NULL
           AND gi.revoked_at IS NULL AND gi.declined_at IS NULL
           AND gi.expires_at > now()
         LIMIT 1 FOR UPDATE OF gi`,
        [invitationId],
      )
      const invitation = result.rows[0]
      if (!invitation) {
        await client.query('ROLLBACK')
        response.status(404).json({
          error: 'invitation_unavailable',
          message: 'Lời mời không tồn tại hoặc đã hết hạn.',
        })
        return
      }
      if (invitation.email.toLowerCase() !== currentUserEmail.toLowerCase()) {
        await client.query('ROLLBACK')
        response.status(403).json({
          error: 'forbidden',
          message: 'Chỉ người được mời mới có thể từ chối lời mời này.',
        })
        return
      }
      const declined = await client.query(
        `UPDATE group_invitations SET declined_at = now()
         WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL
           AND declined_at IS NULL AND expires_at > now()
         RETURNING id`,
        [invitation.id],
      )
      if (!declined.rowCount) {
        await client.query('ROLLBACK')
        response.status(404).json({
          error: 'invitation_unavailable',
          message: 'Lời mời đã hết hạn hoặc không còn hiệu lực.',
        })
        return
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id
         )
         VALUES ($1, $2, 'group_invitation_declined', 'invitation', $3)`,
        [invitation.group_id, userId, invitation.id],
      )
      await client.query(
        `UPDATE notifications
         SET processed_at = COALESCE(processed_at, now()),
             read_at = COALESCE(read_at, now())
         WHERE invitation_id = $1 AND recipient_user_id = $2`,
        [invitation.id, userId],
      )
      await client.query('COMMIT')
      response.json({ message: 'Lời mời đã được từ chối.' })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.delete('/:groupId/invitations/:invitationId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !groupId || !invitationId) {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Lời mời không hợp lệ.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Chỉ Owner/Admin mới có thể thu hồi lời mời.',
      })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query<{ id: string }>(
        `UPDATE group_invitations
         SET revoked_at = now()
         WHERE id = $1 AND group_id = $2
           AND accepted_at IS NULL AND revoked_at IS NULL AND declined_at IS NULL
         RETURNING id`,
        [invitationId, groupId],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({
          error: 'invitation_unavailable',
          message: 'Lời mời không tồn tại hoặc đã được xử lý.',
        })
        return
      }
      await client.query(
        `UPDATE notifications
         SET processed_at = COALESCE(processed_at, now())
         WHERE invitation_id = $1`,
        [invitationId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id
         )
         VALUES ($1, $2, 'group_invitation_revoked', 'invitation', $3)`,
        [groupId, userId, invitationId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.status(204).end()
  }))

  router.get('/:groupId/projects', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const archivedValue = getSingleQueryValue(request.query.archived)
    if (
      (request.query.archived !== undefined && archivedValue === undefined) ||
      (archivedValue !== undefined &&
        archivedValue !== 'true' &&
        archivedValue !== 'false')
    ) {
      response.status(400).json({
        error: 'invalid_query',
        message: 'Bộ lọc project đã lưu trữ không hợp lệ.',
      })
      return
    }
    const archived = archivedValue === 'true'
    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      created_by_user_id: string
      created_at: string
      updated_at: string
      archived_at: string | null
      start_date: string | null
      due_at: string | null
      status: 'active' | 'completed'
      completed_at: string | null
      task_total: string
      task_completed: string
      progress: number | null
    }>(
      `SELECT p.id, p.name, p.description, p.created_by_user_id, p.created_at, p.updated_at,
         p.archived_at, p.start_date, p.due_at, p.status, p.completed_at,
         COALESCE((
           SELECT pm.role FROM project_memberships pm
           WHERE pm.project_id = p.id AND pm.user_id = $2 AND pm.left_at IS NULL
           LIMIT 1
         ), 'admin') AS role,
         counts.task_total, counts.task_completed,
         CASE WHEN counts.task_total = 0 THEN NULL
           ELSE round(counts.task_completed::numeric * 100 / counts.task_total)::integer
         END AS progress
       FROM projects p
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS task_total,
           count(*) FILTER (WHERE t.status = 'done')::integer AS task_completed
         FROM tasks t
         WHERE t.project_id = p.id
           AND t.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = t.id AND child.archived_at IS NULL
           )
       ) counts
       WHERE p.group_id = $1
         AND (($3::boolean AND p.archived_at IS NOT NULL)
           OR (NOT $3::boolean AND p.archived_at IS NULL))
         AND (
           EXISTS (
             SELECT 1 FROM project_memberships pm
             WHERE pm.project_id = p.id AND pm.user_id = $2 AND pm.left_at IS NULL
           )
           OR EXISTS (
             SELECT 1 FROM group_memberships gm
             WHERE gm.group_id = p.group_id AND gm.user_id = $2
               AND gm.left_at IS NULL AND gm.role IN ('owner', 'admin')
           )
         )
       ORDER BY p.updated_at DESC`,
      [groupId, userId, archived],
    )

    response.json({ projects: result.rows })
  }))

  router.post('/:groupId/projects', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền tạo project trong nhóm.',
      })
      return
    }

    if (!isValidProjectInput(request.body)) {
      response.status(400).json({
        error: 'invalid_project',
        message: 'Tên project không hợp lệ.',
      })
      return
    }

    const { name, description, startDate, dueAt } = request.body
    const scheduleError = projectScheduleValidationError(startDate, dueAt)
    if (scheduleError) {
      response.status(400).json({ error: 'invalid_project', message: scheduleError })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query<{
        id: string
        name: string
        description: string | null
        group_id: string
      }>(
        `INSERT INTO projects (
           group_id, name, description, created_by_user_id, start_date, due_at
         )
         VALUES ($1, $2, $3, $4, $5::date, $6::timestamptz)
         RETURNING id, group_id, name, description`,
        [groupId, name.trim(), description ? description.trim() : null, userId, startDate ?? null, dueAt ?? null],
      )

      const project = result.rows[0]
      if (!project) {
        throw new Error('Project insert did not return a project.')
      }

      await client.query(
        `INSERT INTO project_memberships (group_id, project_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, 'admin', now())`,
        [groupId, project.id, userId],
      )
      await client.query('COMMIT')

      response.status(201).json({ project })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.get('/:groupId/projects/:projectId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!groupId || !projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const projectScope = await pool.query<{ group_id: string }>(
      `SELECT group_id FROM projects
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [projectId, groupId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại trong nhóm này.',
      })
      return
    }
    const access = await getProjectAccess(pool, projectId, userId)
    if (!access) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền xem project.',
      })
      return
    }

    const result = await pool.query<{
      id: string
      group_id: string
      name: string
      description: string | null
      created_by_user_id: string
      created_at: string
      updated_at: string
      archived_at: string | null
      start_date: string | null
      due_at: string | null
      status: 'active' | 'completed'
      completed_at: string | null
      role: ProjectRole
      is_project_manager: boolean
      task_total: number
      task_completed: number
      progress: number | null
    }>(
      `SELECT p.id, p.group_id, p.name, p.description, p.created_by_user_id,
         p.created_at, p.updated_at, p.archived_at, p.start_date, p.due_at,
         p.status, p.completed_at, COALESCE(pm.role, 'admin') AS role,
         COALESCE(p.project_manager_user_id = $2, false) AS is_project_manager,
         counts.task_total, counts.task_completed,
         CASE WHEN counts.task_total = 0 THEN NULL
           ELSE round(counts.task_completed::numeric * 100 / counts.task_total)::integer
         END AS progress
       FROM projects p
       LEFT JOIN project_memberships pm
         ON pm.project_id = p.id AND pm.user_id = $2 AND pm.left_at IS NULL
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS task_total,
           count(*) FILTER (WHERE t.status = 'done')::integer AS task_completed
         FROM tasks t
         WHERE t.project_id = p.id
           AND t.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = t.id AND child.archived_at IS NULL
           )
       ) counts
       WHERE p.id = $1 AND p.group_id = $3 AND p.archived_at IS NULL
         AND (
           pm.user_id IS NOT NULL
           OR EXISTS (
             SELECT 1 FROM group_memberships gm
             WHERE gm.group_id = p.group_id AND gm.user_id = $2
               AND gm.left_at IS NULL AND gm.role IN ('owner', 'admin')
           )
         )
       LIMIT 1`,
      [projectId, userId, groupId],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.json({ project: result.rows[0] })
  }))

  router.patch('/:groupId/projects/:projectId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!groupId || !projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const projectScope = await pool.query<{ group_id: string }>(
      `SELECT group_id FROM projects
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [projectId, groupId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại trong nhóm này.',
      })
      return
    }
    const access = await getProjectAccess(pool, projectId, userId)
    const groupMembership = await getGroupMembership(pool, groupId, userId)
    if (!access && (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền cập nhật project.',
      })
      return
    }
    if (access && access.role !== 'admin' && (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền cập nhật project.',
      })
      return
    }

    if (!isRecord(request.body)) {
      response.status(400).json({
        error: 'invalid_project',
        message: 'Dữ liệu project không hợp lệ.',
      })
      return
    }

    const updates: string[] = []
    const values: Array<string | null> = [projectId]

    if ('name' in request.body) {
      const name = String(request.body.name).trim()
      if (!name || name.length > 100) {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Tên project không hợp lệ.',
        })
        return
      }
      updates.push(`name = $${values.length + 1}`)
      values.push(name)
    }

    if ('description' in request.body) {
      const description = request.body.description === null ? null : String(request.body.description)
      if (description !== null && description.length > 2000) {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Mô tả project tối đa 2.000 ký tự.',
        })
        return
      }
      updates.push(`description = $${values.length + 1}`)
      values.push(description)
    }

    if ('startDate' in request.body) {
      if (request.body.startDate !== null && !isValidDateOnly(request.body.startDate)) {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Ngày bắt đầu không hợp lệ.',
        })
        return
      }
      updates.push(`start_date = $${values.length + 1}::date`)
      values.push(request.body.startDate as string | null)
    }

    if ('dueAt' in request.body) {
      if (request.body.dueAt !== null && !isValidIsoDateTime(request.body.dueAt)) {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Hạn hoàn thành không hợp lệ.',
        })
        return
      }
      updates.push(`due_at = $${values.length + 1}::timestamptz`)
      values.push(request.body.dueAt as string | null)
    }

    if ('status' in request.body) {
      if (request.body.status !== 'active' && request.body.status !== 'completed') {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Trạng thái project không hợp lệ.',
        })
        return
      }
      if (!groupMembership || !['owner', 'admin'].includes(groupMembership.role)) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Chỉ Owner/Admin mới xác nhận hoàn thành project.',
        })
        return
      }
      updates.push(`status = $${values.length + 1}`)
      values.push(request.body.status)
      updates.push(`completed_at = CASE WHEN $${values.length} = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END`)
    }

    if (updates.length === 0) {
      response.status(400).json({
        error: 'invalid_project',
        message: 'Hãy nhập ít nhất một thông tin cần cập nhật.',
      })
      return
    }

    updates.push('updated_at = now()')
    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      start_date: string | null
      due_at: string | null
      status: string
      completed_at: string | null
    }>(
      `UPDATE projects
       SET ${updates.join(', ')}
       WHERE id = $1
         AND archived_at IS NULL
       RETURNING id, name, description, start_date, due_at, status, completed_at`,
      values,
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.json({ project: result.rows[0] })
  }))

  router.delete('/:groupId/projects/:projectId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!groupId || !projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const projectScope = await pool.query<{ group_id: string }>(
      `SELECT group_id FROM projects
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [projectId, groupId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại trong nhóm này.',
      })
      return
    }
    const access = await getProjectAccess(pool, projectId, userId)
    const groupMembership = await getGroupMembership(pool, groupId, userId)
    if (!access && (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền lưu trữ project.',
      })
      return
    }
    if (access && access.role !== 'admin' && (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền lưu trữ project.',
      })
      return
    }

    const result = await pool.query(
      `UPDATE projects
       SET archived_at = now(), updated_at = now()
       WHERE id = $1
         AND group_id = $2
         AND archived_at IS NULL
       RETURNING id`,
      [projectId, groupId],
    )

    if (!result.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project không tồn tại hoặc đã bị lưu trữ.',
      })
      return
    }

    response.status(204).end()
  }))

  router.post('/:groupId/projects/:projectId/restore', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!groupId || !projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }
    const projectResult = await pool.query<{ id: string }>(
      `SELECT p.id FROM projects p
       JOIN groups g ON g.id = p.group_id
       WHERE p.id = $1 AND p.group_id = $2
         AND p.archived_at IS NOT NULL AND g.archived_at IS NULL`,
      [projectId, groupId],
    )
    if (!projectResult.rows[0]) {
      response.status(404).json({
        error: 'project_not_found',
        message: 'Project đã lưu trữ không tồn tại trong nhóm này.',
      })
      return
    }
    const projectMembership = await pool.query<{ role: ProjectRole }>(
      `SELECT role FROM project_memberships
       WHERE project_id = $1 AND group_id = $2
         AND user_id = $3 AND left_at IS NULL
       LIMIT 1`,
      [projectId, groupId, userId],
    )
    if (
      projectMembership.rows[0]?.role !== 'admin' &&
      !['owner', 'admin'].includes(membership.role)
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền khôi phục project.',
      })
      return
    }
    await pool.query(
      `UPDATE projects
       SET archived_at = NULL, updated_at = now()
       WHERE id = $1 AND group_id = $2 AND archived_at IS NOT NULL`,
      [projectId, groupId],
    )
    response.status(204).end()
  }))

  router.get('/:groupId/projects/:projectId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (
      !userId ||
      !groupId ||
      !projectId ||
      !uuidPattern.test(groupId) ||
      !uuidPattern.test(projectId)
    ) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }

    const projectScope = await pool.query<{ id: string }>(
      `SELECT id FROM projects
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [projectId, groupId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({ error: 'project_not_found', message: 'Project không tồn tại trong nhóm này.' })
      return
    }

    const access = await getProjectAccess(pool, projectId, userId)
    const groupMembership = await getGroupMembership(pool, groupId, userId)
    if (!access && (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền xem thành viên project.' })
      return
    }

    const result = await pool.query<{
      id: string
      email: string
      display_name: string
      role: ProjectRole
      joined_at: string
    }>(
      `SELECT u.id, u.email, u.display_name, pm.role, pm.joined_at
       FROM project_memberships pm
       JOIN users u ON u.id = pm.user_id
       WHERE pm.group_id = $1 AND pm.project_id = $2 AND pm.left_at IS NULL
       ORDER BY pm.joined_at`,
      [groupId, projectId],
    )
    response.json({ members: result.rows })
  }))

  router.post('/:groupId/projects/:projectId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const memberUserId = isRecord(request.body) && typeof request.body.userId === 'string'
      ? request.body.userId
      : ''
    if (
      !userId ||
      !groupId ||
      !projectId ||
      !memberUserId ||
      !uuidPattern.test(groupId) ||
      !uuidPattern.test(projectId) ||
      !uuidPattern.test(memberUserId)
    ) {
      response.status(400).json({ error: 'invalid_project_member', message: 'Thành viên project không hợp lệ.' })
      return
    }

    const groupMembership = await getGroupMembership(pool, groupId, userId)
    const projectAccess = await getProjectAccess(pool, projectId, userId)
    if (
      !groupMembership ||
      (!['owner', 'admin'].includes(groupMembership.role) &&
        !(projectAccess?.group_id === groupId && projectAccess.role === 'admin'))
    ) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền quản lý thành viên project.' })
      return
    }

    const projectScope = await pool.query<{ id: string }>(
      `SELECT id FROM projects
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
       LIMIT 1`,
      [projectId, groupId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({ error: 'project_not_found', message: 'Project không tồn tại trong nhóm này.' })
      return
    }

    const targetMembership = await getGroupMembership(pool, groupId, memberUserId)
    if (!targetMembership) {
      response.status(400).json({ error: 'invalid_project_member', message: 'Thành viên phải đang thuộc nhóm.' })
      return
    }

    const requestedRole = isRecord(request.body) ? request.body.role : undefined
    if (requestedRole !== undefined && requestedRole !== 'admin' && requestedRole !== 'member') {
      response.status(400).json({ error: 'invalid_project_member', message: 'Vai trò project không hợp lệ.' })
      return
    }
    const role: ProjectRole = requestedRole === 'admin' ? 'admin' : 'member'
    const result = await pool.query<{ project_id: string; user_id: string; role: ProjectRole; joined_at: string }>(
      `INSERT INTO project_memberships (group_id, project_id, user_id, role, joined_at, left_at)
       SELECT $1, p.id, $3, $4, now(), NULL
       FROM projects p
       WHERE p.id = $2 AND p.group_id = $1 AND p.archived_at IS NULL
       ON CONFLICT (group_id, project_id, user_id)
       DO UPDATE SET role = EXCLUDED.role, joined_at = now(), left_at = NULL
       WHERE project_memberships.left_at IS NOT NULL
       RETURNING project_id, user_id, role, joined_at`,
      [groupId, projectId, memberUserId, role],
    )
    if (!result.rows[0]) {
      response.status(409).json({ error: 'already_project_member', message: 'Người dùng đã là thành viên project.' })
      return
    }
    response.status(201).json({ member: result.rows[0] })
  }))

  router.delete('/:groupId/projects/:projectId/members/:userId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const memberUserId = getPathParam(request.params.userId)
    if (
      !userId ||
      !groupId ||
      !projectId ||
      !memberUserId ||
      !uuidPattern.test(groupId) ||
      !uuidPattern.test(projectId) ||
      !uuidPattern.test(memberUserId)
    ) {
      response.status(400).json({ error: 'invalid_project_member', message: 'Thành viên project không hợp lệ.' })
      return
    }
    const groupMembership = await getGroupMembership(pool, groupId, userId)
    const projectAccess = await getProjectAccess(pool, projectId, userId)
    if (
      !groupMembership ||
      (!['owner', 'admin'].includes(groupMembership.role) &&
        !(projectAccess?.group_id === groupId && projectAccess.role === 'admin'))
    ) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền quản lý thành viên project.' })
      return
    }
    const leaderProjectTeam = await pool.query<{ team_id: string }>(
      `SELECT pt.team_id
       FROM project_teams pt
       JOIN project_team_members ptm
         ON ptm.project_id = pt.project_id
        AND ptm.team_id = pt.team_id
        AND ptm.user_id = pt.project_team_leader_user_id
       WHERE pt.project_id = $1
         AND pt.project_team_leader_user_id = $2
         AND pt.left_at IS NULL
         AND ptm.left_at IS NULL
       LIMIT 1`,
      [projectId, memberUserId],
    )
    if (!leaderProjectTeam.rows[0]) {
      const result = await pool.query(
        `UPDATE project_memberships
         SET left_at = now()
         WHERE group_id = $1 AND project_id = $2 AND user_id = $3 AND left_at IS NULL
         RETURNING user_id`,
        [groupId, projectId, memberUserId],
      )
      if (!result.rows[0]) {
        response.status(404).json({ error: 'project_member_not_found', message: 'Thành viên project không tồn tại.' })
        return
      }
      response.status(204).end()
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const leader = await client.query<{ team_id: string }>(
        `SELECT pt.team_id
         FROM project_teams pt
         JOIN project_team_members ptm
           ON ptm.project_id = pt.project_id
          AND ptm.team_id = pt.team_id
          AND ptm.user_id = pt.project_team_leader_user_id
         WHERE pt.project_id = $1
           AND pt.project_team_leader_user_id = $2
           AND pt.left_at IS NULL
           AND ptm.left_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [projectId, memberUserId],
      )
      if (leader.rows[0]) {
        const replacementUserId = isRecord(request.body) && typeof request.body.replacementUserId === 'string'
          ? request.body.replacementUserId
          : ''
        if (!uuidPattern.test(replacementUserId) || replacementUserId === memberUserId) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'replacement_required',
            message: 'Phải chỉ định Project Team Member thay thế trước khi rời Project.',
          })
          return
        }
        const replacement = await client.query<{ user_id: string }>(
          `SELECT ptm.user_id
           FROM project_team_members ptm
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
           FOR UPDATE`,
          [projectId, leader.rows[0].team_id, replacementUserId],
        )
        if (!replacement.rows[0]) {
          await client.query('ROLLBACK')
          response.status(400).json({
            error: 'invalid_replacement',
            message: 'Người thay thế phải là Project Team Member đang hoạt động.',
          })
          return
        }
        await client.query(
          `UPDATE project_teams
           SET project_team_leader_user_id = $3,
               updated_at = now()
           WHERE project_id = $1 AND team_id = $2
             AND left_at IS NULL`,
          [projectId, leader.rows[0].team_id, replacementUserId],
        )
      }
      const result = await client.query(
        `UPDATE project_memberships
         SET left_at = now()
         WHERE group_id = $1 AND project_id = $2 AND user_id = $3 AND left_at IS NULL
         RETURNING user_id`,
        [groupId, projectId, memberUserId],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'project_member_not_found', message: 'Thành viên project không tồn tại.' })
        return
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.status(204).end()
  }))

  router.get('/:groupId/tasks', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const projectId = getSingleQueryValue(request.query.projectId)
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership && !projectId) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const archivedValue = getSingleQueryValue(request.query.archived)
    if (
      (request.query.archived !== undefined && archivedValue === undefined) ||
      (archivedValue !== undefined &&
        archivedValue !== 'true' &&
        archivedValue !== 'false')
    ) {
      response.status(400).json({
        error: 'invalid_query',
        message: 'Bộ lọc công việc đã lưu trữ không hợp lệ.',
      })
      return
    }
    const archived = archivedValue === 'true'
    if (projectId) {
      const projectScope = await pool.query<{ group_id: string }>(
        `SELECT group_id FROM projects
         WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
         LIMIT 1`,
        [projectId, groupId],
      )
      const projectAccess = await getProjectAccess(pool, projectId, userId)
      if (
        !projectScope.rows[0] ||
        (projectAccess?.group_id !== groupId &&
          (!membership || !['owner', 'admin'].includes(membership.role)))
      ) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền xem công việc của project này.',
        })
        return
      }
    }

    const result = await pool.query<{
      id: string
      title: string
      description: string | null
      status: string
      priority: string
      start_date: string | null
      started_at: string | null
      due_at: string | null
      created_by_user_id: string
      creator_name: string
      project_id: string | null
      parent_task_id: string | null
      child_count: number
      created_at: string
      updated_at: string
      assignees: Array<{
        id: string
        email: string
        display_name: string
        status: AssignmentStatus
        assigned_at: string | null
        team_id: string | null
        assignment_kind: 'direct' | 'team'
      }>
      team_assignments: Array<{
        id: string
        team_id: string
        status: string
        assigned_at: string
        accepted_at: string | null
        completed_at: string | null
        cancelled_at: string | null
        released_at: string | null
      }>
    }>(
      `SELECT t.id, t.title, t.description, t.status, t.priority, t.start_date,
         t.started_at, t.due_at, t.created_by_user_id,
         creator.display_name AS creator_name, t.project_id, t.parent_task_id,
         t.created_at, t.updated_at,
         (SELECT count(*)::integer FROM tasks child
          WHERE child.parent_task_id = t.id AND child.archived_at IS NULL) AS child_count,
         COALESCE((
           SELECT json_agg(json_build_object(
             'id', u.id,
             'email', u.email,
             'display_name', u.display_name,
             'status', ta.status,
             'assigned_at', ta.assigned_at,
             'team_id', ta.team_id,
             'assignment_kind', ta.assignment_kind
           ) ORDER BY u.display_name)
           FROM task_assignees ta
           JOIN users u ON u.id = ta.user_id
           WHERE ta.task_id = t.id AND ta.unassigned_at IS NULL
           ), '[]'::json) AS assignees,
           COALESCE((
             WITH RECURSIVE task_scope AS (
               SELECT id, parent_task_id
               FROM tasks
               WHERE id = t.id
               UNION ALL
               SELECT parent.id, parent.parent_task_id
               FROM tasks parent
               JOIN task_scope child ON parent.id = child.parent_task_id
             )
             SELECT json_agg(json_build_object(
               'id', tta.id,
               'task_id', tta.task_id,
               'team_id', tta.team_id,
               'status', tta.status,
               'assigned_at', tta.assigned_at,
               'accepted_at', tta.accepted_at,
               'completed_at', tta.completed_at,
               'cancelled_at', tta.cancelled_at,
               'released_at', tta.released_at
             ) ORDER BY tta.assigned_at DESC)
             FROM task_team_assignments tta
             JOIN task_scope scope ON scope.id = tta.task_id
             WHERE tta.project_id = t.project_id
           ), '[]'::json) AS team_assignments
       FROM tasks t
       JOIN users creator ON creator.id = t.created_by_user_id
       WHERE t.group_id = $1
         AND (($3::boolean AND t.archived_at IS NOT NULL)
           OR (NOT $3::boolean AND t.archived_at IS NULL))
         AND (($2::uuid IS NULL AND t.project_id IS NULL) OR t.project_id = $2::uuid)
       ORDER BY t.parent_task_id NULLS FIRST, t.created_at`,
      [groupId, projectId ?? null, archived],
    )

    response.json({ tasks: result.rows })
  }))

  router.post('/:groupId/tasks', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)

    if (!isValidTaskInput(request.body)) {
      response.status(400).json({
        error: 'invalid_task',
        message: 'Dữ liệu công việc nhóm không hợp lệ.',
      })
      return
    }
    const timeError = taskTimeValidationError(request.body)
    if (timeError) {
      response.status(400).json({ error: 'invalid_task_time', message: timeError })
      return
    }

    const {
      title,
      description,
      priority,
      startDate,
      dueAt,
      projectId,
      parentTaskId,
      assigneeUserIds,
      assignmentKind,
      teamId,
    } = request.body
    const submittedAssignmentKind = (
      assignmentKind ??
      (projectId
        ? assigneeUserIds?.length
          ? 'direct'
          : 'none'
        : 'legacy')
    ) as 'legacy' | 'direct' | 'team' | 'none'
    let requestedAssignmentKind =
      projectId && submittedAssignmentKind === 'legacy'
        ? assigneeUserIds?.length
          ? 'direct'
          : 'none'
        : submittedAssignmentKind
    if (requestedAssignmentKind === 'none' && (!projectId || teamId || (assigneeUserIds?.length ?? 0) > 0)) {
      response.status(400).json({
        error: 'invalid_assignment',
        message: 'Task chung của Project không được kèm người nhận hoặc Team.',
      })
      return
    }
    if (requestedAssignmentKind === 'team' && (!teamId || !projectId)) {
      response.status(400).json({
        error: 'invalid_team_assignment',
        message: 'Team assignment phải thuộc Project và có teamId.',
      })
      return
    }
    if (requestedAssignmentKind === 'direct' && !projectId) {
      response.status(400).json({
        error: 'invalid_direct_assignment',
        message: 'Direct assignment chỉ áp dụng cho Task thuộc Project.',
      })
      return
    }
    if (requestedAssignmentKind === 'direct' && (assigneeUserIds?.length ?? 0) === 0) {
      response.status(400).json({
        error: 'assignee_required',
        message: 'Chọn ít nhất một Project Member độc lập hoặc tạo Task chung của Project.',
      })
      return
    }
    if (requestedAssignmentKind === 'direct' && teamId) {
      response.status(400).json({
        error: 'invalid_direct_assignment',
        message: 'Direct assignment không được có teamId.',
      })
      return
    }
    if (requestedAssignmentKind === 'team' && !projectId) {
      response.status(400).json({
        error: 'invalid_team_assignment',
        message: 'Team assignment chỉ áp dụng cho Task thuộc Project.',
      })
      return
    }
    const uniqueAssignees = [...new Set(assigneeUserIds ?? [])]
    let projectRole: ProjectRole | null = null
    let isProjectManager = false
    if (projectId) {
      const projectScope = await pool.query<{ id: string }>(
        `SELECT id FROM projects
         WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
        [projectId, groupId],
      )
      if (!projectScope.rows[0]) {
        response.status(400).json({
          error: 'invalid_project',
          message: 'Project không tồn tại trong nhóm này.',
        })
        return
      }
      const projectAccess = await resolveProjectAccess(pool, projectId, userId)
      projectRole = projectAccess?.groupId === groupId ? projectAccess.role : null
      isProjectManager =
        projectAccess?.groupId === groupId && projectAccess.isProjectManager
    }
    if (parentTaskId) {
      if (!projectId) {
        response.status(400).json({
          error: 'invalid_task_parent',
          message: 'Chỉ công việc thuộc Project mới có thể có công việc con.',
        })
        return
      }
      const parentResult = await pool.query(
        `SELECT id FROM tasks
         WHERE id = $1 AND project_id = $2 AND group_id = $3
           AND archived_at IS NULL`,
        [parentTaskId, projectId, groupId],
      )
      if (!parentResult.rows[0]) {
        response.status(400).json({
          error: 'invalid_task_parent',
          message: 'Công việc cha phải đang hoạt động trong cùng Project.',
        })
        return
      }
    }
    let inheritedTeamId: string | null = null
    let inheritedTeamLeader = false
    if (parentTaskId && projectId) {
      inheritedTeamId = await getInheritedProjectTeamId(
        pool,
        parentTaskId,
        projectId,
        groupId,
      )
      if (inheritedTeamId) {
        inheritedTeamLeader = Boolean(
          await requireProjectTeamLeader(pool, projectId, inheritedTeamId, userId),
        )
        requestedAssignmentKind = 'team'
      }
    }
    if (
      requestedAssignmentKind === 'team' &&
      !inheritedTeamId &&
      (assigneeUserIds?.length ?? 0) > 0
    ) {
      response.status(400).json({
        error: 'invalid_team_assignment',
        message: 'Khi giao Task gốc cho Team, không thể đồng thời chọn thành viên.',
      })
      return
    }
    if (
      !membership &&
      projectRole !== 'admin' &&
      !isProjectManager &&
      !inheritedTeamLeader
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }
    if (
      !canManageTaskAssignments(membership?.role ?? 'member', projectRole) &&
      !isProjectManager &&
      !inheritedTeamLeader
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền tạo công việc trong phạm vi này.',
      })
      return
    }
    if (requestedAssignmentKind === 'team' && !inheritedTeamId && !isProjectManager) {
      response.status(403).json({
        error: 'project_manager_required',
        message: 'Chỉ Project Manager mới được giao Task cho Team.',
      })
      return
    }

    for (const assigneeUserId of uniqueAssignees) {
      if (inheritedTeamId) {
        if (!(await requireProjectTeamMember(pool, projectId!, inheritedTeamId, assigneeUserId))) {
          response.status(400).json({
            error: 'invalid_team_assignee',
            message: 'Người được giao Task con phải là thành viên đang hoạt động của Team nhận Task cha.',
          })
          return
        }
      } else if (requestedAssignmentKind === 'direct') {
        if (!projectId) {
          response.status(400).json({
            error: 'invalid_direct_assignment',
            message: 'Direct assignment chỉ áp dụng cho Task thuộc Project.',
          })
          return
        }
        if (!(await isIndependentProjectMember(pool, projectId, assigneeUserId))) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Direct assignee phải là Project Member độc lập, không thuộc Project Team đang hoạt động.',
          })
          return
        }
      } else {
        if (!(await getGroupMembership(pool, groupId, assigneeUserId))) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Tất cả người được giao phải là thành viên đang hoạt động của nhóm.',
          })
          return
        }
        if (projectId) {
          if (!(await resolveProjectAccess(pool, projectId, assigneeUserId))) {
            response.status(400).json({
              error: 'invalid_assignee',
              message: 'Người được giao công việc thuộc project phải có quyền truy cập project.',
            })
            return
          }
        }
      }
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const taskResult = await client.query<{
        id: string
        title: string
        status: string
        priority: string
        start_date: string | null
        due_at: string | null
        parent_task_id: string | null
      }>(
        `INSERT INTO tasks (
           title, description, status, priority, start_date, due_at,
           created_by_user_id, group_id, project_id, owner_user_id, parent_task_id
         )
         VALUES ($1, $2, 'todo', $3, $4::date, $5::timestamptz, $6, $7, $8, NULL, $9)
         RETURNING id, title, status, priority, start_date, due_at, parent_task_id`,
        [
          title.trim(),
          description?.trim() || null,
          priority ?? 'medium',
          startDate ?? null,
          dueAt ?? null,
          userId,
          groupId,
          projectId ?? null,
          parentTaskId ?? null,
        ],
      )
      const task = taskResult.rows[0]
      if (!task) {
        throw new Error('Task insert did not return a task.')
      }

      let eligibleTeam: { team_id: string; project_team_leader_user_id: string } | null = null
      if (requestedAssignmentKind === 'team' && !inheritedTeamId) {
        eligibleTeam = await lockEligibleProjectTeam(client, projectId!, teamId!)
        if (!eligibleTeam) {
          await client.query('ROLLBACK')
          response.status(422).json({
            error: 'team_not_in_project',
            message: 'Team chưa được chấp nhận vào Project hoặc không có Project Team Leader đang hoạt động.',
          })
          return
        }
      }

      for (const assigneeUserId of uniqueAssignees) {
        await client.query(
          `INSERT INTO task_assignees (
             task_id, group_id, user_id, assigned_by_user_id, assigned_at, status,
             team_id, assignment_kind
           )
           VALUES ($1, $2, $3, $4, now(), 'assigned', $5, $6)`,
          [
            task.id,
            groupId,
            assigneeUserId,
            userId,
            inheritedTeamId,
            requestedAssignmentKind,
          ],
        )
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'task_created', 'task', $3, $4::jsonb)`,
        [groupId, userId, task.id, JSON.stringify({ title: task.title, projectId: projectId ?? null })],
      )
      let createdNotifications: NotificationEvent[] = []
      let createdTeamAssignment: TeamTaskAssignmentRecord | null = null
      if (uniqueAssignees.length > 0) {
        const notificationResult = await client.query<NotificationEvent>(
          `INSERT INTO notifications (
             recipient_user_id, group_id, type, target_type, target_id, payload
           )
           SELECT u.id, $2, 'TASK_ASSIGNED', 'task', $1,
             jsonb_build_object(
               'title', 'Công việc mới được giao',
               'message', 'Bạn được giao công việc "' || $3 || '".'
             )
           FROM users u
           WHERE u.id = ANY($4::uuid[])
           AND u.deleted_at IS NULL
           AND u.id <> $5
           RETURNING id, recipient_user_id, group_id, type, target_type, target_id, payload, created_at`,
          [task.id, groupId, task.title, uniqueAssignees, userId],
        )
        createdNotifications.push(...notificationResult.rows)
      }
      if (eligibleTeam) {
        const teamAssignment = await createTeamTaskAssignment(client, {
          taskId: task.id,
          projectId: projectId!,
          teamId: eligibleTeam.team_id,
          teamLeaderUserId: eligibleTeam.project_team_leader_user_id,
          assignedByUserId: userId,
        })
        createdTeamAssignment = teamAssignment.assignment
        if (teamAssignment.notification) {
          createdNotifications.push(teamAssignment.notification)
        }
      }
      await client.query('COMMIT')
      for (const notification of createdNotifications) {
        notificationHub.publishNotification(notification)
      }

      response.status(201).json({
        task,
        ...(createdTeamAssignment ? { assignment: createdTeamAssignment } : {}),
      })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.patch('/:groupId/tasks/:taskId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const taskId = getPathParam(request.params.taskId)
    if (!taskId) {
      response.status(400).json({
        error: 'invalid_task_id',
        message: 'Missing task identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)

    const taskResult = await pool.query<{
      id: string
      title: string
      status: string
      priority: string
      start_date: Date | string | null
      due_at: string | null
      group_id: string
      project_id: string | null
    }>(
      `SELECT id, title, status, priority, start_date, due_at, group_id, project_id, parent_task_id
       FROM tasks
       WHERE id = $1
         AND group_id = $2
         AND archived_at IS NULL
       LIMIT 1`,
      [taskId, groupId],
    )

    const task = taskResult.rows[0]
    if (!task) {
      response.status(404).json({
        error: 'task_not_found',
        message: 'Công việc không tồn tại trong nhóm.',
      })
      return
    }

    let projectRole: ProjectRole | null = null
    let isProjectManager = false
    let isInheritedTeamLeader = false
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      isProjectManager =
        projectAccess?.group_id === groupId &&
        projectAccess.is_project_manager
      const teamId = await getInheritedProjectTeamId(
        pool,
        taskId,
        task.project_id,
        groupId,
      )
      if (teamId) {
        isInheritedTeamLeader = Boolean(
          await requireProjectTeamLeader(pool, task.project_id, teamId, userId),
        )
        if (isInheritedTeamLeader) {
          const independentAssignment = await pool.query(
            `SELECT 1
             FROM task_assignees
             WHERE task_id = $1
               AND assignment_kind IN ('legacy', 'direct')
               AND unassigned_at IS NULL
             LIMIT 1`,
            [taskId],
          )
          if (independentAssignment.rows[0]) {
            response.status(403).json({
              error: 'independent_assignment_scope',
              message: 'Task được giao độc lập bởi Project Manager; Team Leader không thể chỉnh sửa công việc này.',
            })
            return
          }
        }
      }
      const isGroupManager =
        membership !== null &&
        ['owner', 'admin'].includes(membership.role)
      if (
        !projectRole &&
        !isProjectManager &&
        !isGroupManager &&
        !isInheritedTeamLeader
      ) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền truy cập công việc thuộc project này.',
        })
        return
      }
    }

    if (
      !membership &&
      projectRole !== 'admin' &&
      !isProjectManager &&
      !isInheritedTeamLeader
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }
    if (
      !canManageTaskAssignments(membership?.role ?? 'member', projectRole) &&
      !isProjectManager &&
      !isInheritedTeamLeader
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền chỉnh sửa công việc trong phạm vi này.',
      })
      return
    }

    if (!isValidTaskInput(request.body, false)) {
      response.status(400).json({
        error: 'invalid_task',
        message: 'Dữ liệu công việc không hợp lệ.',
      })
      return
    }

    const payload = request.body
    const timeError = taskTimeValidationError(payload, task)
    if (timeError) {
      response.status(400).json({ error: 'invalid_task_time', message: timeError })
      return
    }
    if (payload.status !== undefined) {
      response.status(400).json({
        error: 'derived_task_status',
        message: 'Trạng thái tổng thể được tính từ trạng thái phần việc của người được giao.',
      })
      return
    }
    if ('parentTaskId' in payload) {
      if (payload.parentTaskId === taskId) {
        response.status(400).json({
          error: 'invalid_task_parent',
          message: 'Công việc không thể là cha của chính nó.',
        })
        return
      }
      if (payload.parentTaskId !== null) {
        if (!task.project_id) {
          response.status(400).json({
            error: 'invalid_task_parent',
            message: 'Chỉ công việc thuộc Project mới có thể có công việc con.',
          })
          return
        }
        const parentResult = await pool.query(
          `WITH RECURSIVE descendants(id) AS (
             SELECT id FROM tasks
             WHERE parent_task_id = $1 AND archived_at IS NULL
             UNION
             SELECT child.id FROM tasks child
             JOIN descendants parent ON child.parent_task_id = parent.id
             WHERE child.archived_at IS NULL
           )
           SELECT parent.id
           FROM tasks parent
           WHERE parent.id = $2
             AND parent.project_id = $3
             AND parent.group_id = $4
             AND parent.archived_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM descendants WHERE id = parent.id)`,
          [taskId, payload.parentTaskId, task.project_id, groupId],
        )
        if (!parentResult.rows[0]) {
          response.status(400).json({
            error: 'invalid_task_parent',
            message: 'Công việc cha phải đang hoạt động trong cùng Project và không tạo vòng lặp.',
          })
          return
        }
      }
    }
    const updateFields: string[] = []
    const values: Array<string | number | null> = [taskId, groupId]

    if (typeof payload?.title === 'string') {
      updateFields.push(`title = $${values.length + 1}`)
      values.push(payload.title.trim())
    }
    if (typeof payload?.description === 'string' || payload?.description === null) {
      updateFields.push(`description = $${values.length + 1}`)
      values.push(payload.description as string | null)
    }
    if (typeof payload?.priority === 'string') {
      updateFields.push(`priority = $${values.length + 1}`)
      values.push(payload.priority)
    }
    if ('parentTaskId' in payload) {
      updateFields.push(`parent_task_id = $${values.length + 1}`)
      values.push(payload.parentTaskId as string | null)
    }
    if (typeof payload?.startDate === 'string' || payload?.startDate === null) {
      updateFields.push(`start_date = $${values.length + 1}::date`)
      values.push(payload.startDate)
    }
    if (typeof payload?.dueAt === 'string' || payload?.dueAt === null) {
      updateFields.push(`due_at = $${values.length + 1}`)
      values.push(payload.dueAt as string | null)
    }

    if (updateFields.length === 0) {
      response.status(400).json({
        error: 'invalid_task',
        message: 'Hãy nhập ít nhất một thông tin cần cập nhật.',
      })
      return
    }

    updateFields.push('updated_at = now()')
    const updateResult = await pool.query<{ id: string; title: string; status: string; priority: string; start_date: string | null; started_at: string | null; due_at: string | null }>(
      `UPDATE tasks
       SET ${updateFields.join(', ')}
       WHERE id = $1
         AND group_id = $2
         AND archived_at IS NULL
       RETURNING id, title, status, priority, start_date, started_at, due_at`,
      values,
    )

    if (!updateResult.rows[0]) {
      response.status(404).json({
        error: 'task_not_found',
        message: 'Công việc không còn tồn tại hoặc đã được lưu trữ.',
      })
      return
    }

    response.json({ task: updateResult.rows[0] })
  }))

  router.patch('/:groupId/tasks/:taskId/assignees/:userId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const groupId = getPathParam(request.params.groupId)
    if (!groupId) {
      response.status(400).json({
        error: 'invalid_group_id',
        message: 'Missing group identifier.',
      })
      return
    }
    const taskId = getPathParam(request.params.taskId)
    if (!taskId) {
      response.status(400).json({
        error: 'invalid_task_id',
        message: 'Missing task identifier.',
      })
      return
    }
    const targetUserId = getPathParam(request.params.userId)
    if (!targetUserId) {
      response.status(400).json({
        error: 'invalid_user_id',
        message: 'Missing user identifier.',
      })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)

    const taskResult = await pool.query<{
      project_id: string | null
      parent_task_id: string | null
    }>(
      `SELECT project_id, parent_task_id FROM tasks
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    if (!taskResult.rows[0]) {
      response.status(404).json({
        error: 'task_not_found',
        message: 'Công việc không tồn tại trong nhóm.',
      })
      return
    }
    let projectRole: ProjectRole | null = null
    let isProjectManager = false
    let canUpdateOwnAssignment = false
    const projectId = taskResult.rows[0].project_id
    if (projectId) {
      const projectAccess = await getProjectAccess(pool, projectId, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      isProjectManager =
        projectAccess?.group_id === groupId &&
        projectAccess.is_project_manager
      if (targetUserId === userId && projectAccess?.group_id === groupId) {
        const ownAssignment = await pool.query(
          `SELECT 1
           FROM task_assignees assignee
           WHERE assignee.task_id = $1
             AND assignee.group_id = $2
             AND assignee.user_id = $3
             AND assignee.unassigned_at IS NULL
             AND (
               (
                 assignee.assignment_kind IN ('legacy', 'direct')
                 AND assignee.team_id IS NULL
               )
               OR (
                 assignee.assignment_kind = 'team'
                 AND EXISTS (
                   SELECT 1
                   FROM project_team_members member
                   WHERE member.project_id = $4
                     AND member.team_id = assignee.team_id
                     AND member.user_id = assignee.user_id
                     AND member.left_at IS NULL
                 )
               )
             )
           LIMIT 1`,
          [taskId, groupId, userId, projectId],
        )
        canUpdateOwnAssignment = Boolean(ownAssignment.rows[0])
      }
      if (
        !projectRole &&
        (!membership || !['owner', 'admin'].includes(membership.role)) &&
        !canUpdateOwnAssignment
      ) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền truy cập công việc thuộc project này.',
        })
        return
      }
    } else if (targetUserId === userId && membership) {
      const ownAssignment = await pool.query(
        `SELECT 1
         FROM task_assignees assignee
         WHERE assignee.task_id = $1
           AND assignee.group_id = $2
           AND assignee.user_id = $3
           AND assignee.unassigned_at IS NULL
         LIMIT 1`,
        [taskId, groupId, userId],
      )
      canUpdateOwnAssignment = Boolean(ownAssignment.rows[0])
    }
    if (
      !membership &&
      projectRole !== 'admin' &&
      !isProjectManager &&
      !canUpdateOwnAssignment
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm hoặc không có quyền quản lý Project này.',
      })
      return
    }
    if (
      !canManageTaskAssignments(membership?.role ?? 'member', projectRole) &&
      !isProjectManager &&
      !(targetUserId === userId && canUpdateOwnAssignment)
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn chỉ có thể cập nhật trạng thái phần việc được giao cho mình.',
      })
      return
    }

    const payload = isRecord(request.body) ? request.body : undefined
    const status = getSingleQueryValue(payload?.status)
    if (!status || !isValidAssignmentUpdateStatus(status)) {
      response.status(400).json({
        error: 'invalid_assignment_status',
        message: 'Trạng thái người được giao không hợp lệ.',
      })
      return
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      let rootTeamId: string | null = null
      if (targetUserId === userId && taskResult.rows[0].parent_task_id === null && projectId) {
        const rootTeamTask = await client.query<{
          project_team_leader_user_id: string
          team_id: string
        }>(
          `SELECT pt.project_team_leader_user_id, assignee.team_id
           FROM task_assignees assignee
           JOIN task_team_assignments tta
             ON tta.task_id = assignee.task_id
            AND tta.project_id = $4
            AND tta.team_id = assignee.team_id
           JOIN project_teams pt
             ON pt.project_id = tta.project_id
            AND pt.team_id = tta.team_id
            AND pt.left_at IS NULL
           WHERE assignee.task_id = $1
             AND assignee.group_id = $2
             AND assignee.user_id = $3
             AND assignee.assignment_kind = 'team'
             AND assignee.unassigned_at IS NULL
             AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
             AND tta.released_at IS NULL
           LIMIT 1
           FOR SHARE OF assignee, tta, pt`,
          [taskId, groupId, targetUserId, projectId],
        )
        rootTeamId = rootTeamTask.rows[0]?.team_id ?? null
        if (
          rootTeamTask.rows[0] &&
          rootTeamTask.rows[0].project_team_leader_user_id !== targetUserId
        ) {
          await client.query('ROLLBACK')
          response.status(403).json({
            error: 'team_leader_responsibility_required',
            message: 'Chỉ Team Leader được cập nhật trách nhiệm của Task gốc; thành viên hãy bắt đầu công việc con được giao.',
          })
          return
        }
      }
      if (status === 'completed') {
        const incompleteTasks = await getIncompleteDescendantTasks(
          client,
          groupId,
          projectId,
          taskId,
          rootTeamId,
        )
        if (incompleteTasks.length > 0) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'incomplete_descendant_tasks',
            message: `Không thể hoàn thành Task khi vẫn còn công việc con chưa hoàn thành: ${describeIncompleteDescendantTasks(incompleteTasks)}.`,
            incompleteTasks,
          })
          return
        }
      }
      const result = await client.query<{
        task_id: string
        user_id: string
        status: AssignmentStatus
      }>(
        `UPDATE task_assignees
         SET status = $4
         WHERE task_id = $1
           AND user_id = $2
           AND group_id = $3
           AND unassigned_at IS NULL
         RETURNING task_id, user_id, status`,
        [taskId, targetUserId, groupId, status],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({
          error: 'assignment_not_found',
          message: 'Phân công không tồn tại hoặc đã bị hủy.',
        })
        return
      }
      if (
        userId === targetUserId &&
        projectId &&
        (status === 'in_progress' || status === 'completed')
      ) {
        const teamAssignment = await client.query<{
          id: string
          status: 'ACCEPTED' | 'IN_PROGRESS' | 'COMPLETED'
          team_id: string
        }>(
          `SELECT tta.id, tta.status, tta.team_id
           FROM task_team_assignments tta
           JOIN tasks t
             ON t.id = tta.task_id
            AND t.project_id = tta.project_id
            AND t.group_id = $3
           JOIN project_teams pt
             ON pt.project_id = tta.project_id
            AND pt.team_id = tta.team_id
            AND pt.left_at IS NULL
           JOIN task_assignees leader_assignment
             ON leader_assignment.task_id = tta.task_id
            AND leader_assignment.group_id = t.group_id
            AND leader_assignment.user_id = $4
            AND leader_assignment.team_id = tta.team_id
            AND leader_assignment.assignment_kind = 'team'
            AND leader_assignment.unassigned_at IS NULL
           WHERE tta.task_id = $1
             AND tta.project_id = $2
             AND pt.project_team_leader_user_id = $4
             AND tta.status IN ('ACCEPTED', 'IN_PROGRESS', 'COMPLETED')
             AND tta.released_at IS NULL
           FOR UPDATE OF tta`,
          [taskId, projectId, groupId, userId],
        )
        const assignment = teamAssignment.rows[0]
        if (assignment?.status === 'COMPLETED' && status === 'in_progress') {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'team_assignment_terminal',
            message: 'Team Assignment đã hoàn thành và không thể mở lại.',
          })
          return
        }
        if (assignment) {
          const transitions: Array<{
            from: 'ACCEPTED' | 'IN_PROGRESS'
            to: 'IN_PROGRESS' | 'COMPLETED'
          }> = assignment.status === 'ACCEPTED'
            ? status === 'in_progress'
              ? [{ from: 'ACCEPTED', to: 'IN_PROGRESS' }]
              : [
                  { from: 'ACCEPTED', to: 'IN_PROGRESS' },
                  { from: 'IN_PROGRESS', to: 'COMPLETED' },
                ]
            : assignment.status === 'IN_PROGRESS' && status === 'completed'
              ? [{ from: 'IN_PROGRESS', to: 'COMPLETED' }]
              : []

          if (transitions.some((transition) => transition.to === 'COMPLETED')) {
            const completedTeamAssignees = await completeTeamTaskAssignees(
              client,
              taskId,
              groupId,
              assignment.team_id,
              userId,
            )
            if (!completedTeamAssignees) {
              await client.query('ROLLBACK')
              response.status(409).json({
                error: 'team_leader_assignment_not_found',
                message: 'Không tìm thấy phân công đang hoạt động của Team Leader cho Task này.',
              })
              return
            }
          }

          for (const transition of transitions) {
            const updatedTeamAssignment = await client.query<{ id: string }>(
              `UPDATE task_team_assignments
               SET status = $4::text,
                   completed_at = CASE
                     WHEN $4::text = 'COMPLETED' THEN COALESCE(completed_at, now())
                     ELSE completed_at
                   END,
                   updated_at = now()
               WHERE id = $1::uuid
                 AND project_id = $2::uuid
                 AND team_id = $3::uuid
                 AND status = $5::text
               RETURNING id`,
              [
                assignment.id,
                projectId,
                assignment.team_id,
                transition.to,
                transition.from,
              ],
            )
            if (!updatedTeamAssignment.rows[0]) {
              await client.query('ROLLBACK')
              response.status(409).json({
                error: 'invalid_team_assignment_transition',
                message: 'Team Assignment đã thay đổi. Tải lại Task trước khi tiếp tục.',
              })
              return
            }
            await logTeamAssignmentStatusChange(
              client,
              assignment.team_id,
              userId,
              assignment.id,
              projectId,
              transition.to,
            )
          }
        }
      }
      await client.query('COMMIT')
      response.json({ assignment: result.rows[0] })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.put('/:groupId/tasks/:taskId/assignees', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const taskId = getPathParam(request.params.taskId)
    if (!userId || !groupId || !taskId) {
      response.status(400).json({ error: 'invalid_task', message: 'Công việc không hợp lệ.' })
      return
    }

    const membership = await getGroupMembership(pool, groupId, userId)

    const taskResult = await pool.query<{
      project_id: string | null
      parent_task_id: string | null
    }>(
      `SELECT project_id, parent_task_id FROM tasks
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    const task = taskResult.rows[0]
    if (!task) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    let projectRole: ProjectRole | null = null
    let isProjectManager = false
    let isInheritedTeamLeader = false
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      isProjectManager =
        projectAccess?.group_id === groupId &&
        projectAccess.is_project_manager
      const teamId = await getInheritedProjectTeamId(
        pool,
        taskId,
        task.project_id,
        groupId,
      )
      if (teamId) {
        isInheritedTeamLeader = Boolean(
          await requireProjectTeamLeader(pool, task.project_id, teamId, userId),
        )
        if (isInheritedTeamLeader) {
          const independentAssignment = await pool.query(
            `SELECT 1
             FROM task_assignees
             WHERE task_id = $1
               AND assignment_kind IN ('legacy', 'direct')
               AND unassigned_at IS NULL
             LIMIT 1`,
            [taskId],
          )
          if (independentAssignment.rows[0]) {
            response.status(403).json({
              error: 'independent_assignment_scope',
              message: 'Task được giao độc lập bởi Project Manager; Team Leader không thể thay đổi phân công này.',
            })
            return
          }
        }
      }
      if (
        !projectRole &&
        !isProjectManager &&
        !['owner', 'admin'].includes(membership?.role ?? 'member') &&
        !isInheritedTeamLeader
      ) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập công việc thuộc project.' })
        return
      }
    }
    if (
      !canManageTaskAssignments(membership?.role ?? 'member', projectRole) &&
      !isProjectManager &&
      !isInheritedTeamLeader
    ) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ người quản lý nhóm hoặc project mới có thể thay đổi người được giao.' })
      return
    }
    if (!isRecord(request.body) ||
      !Array.isArray(request.body.assigneeUserIds) ||
      request.body.assigneeUserIds.some((id) => typeof id !== 'string')) {
      response.status(400).json({
        error: 'invalid_assignees',
        message: 'Danh sách người được giao không hợp lệ.',
      })
      return
    }

    const targetIds = [...new Set(request.body.assigneeUserIds as string[])]
    const submittedAssignmentKind = (
      'assignmentKind' in request.body
        ? request.body.assignmentKind
        : task.project_id ? 'direct' : 'legacy'
    ) as 'legacy' | 'direct' | 'team'
    const assignmentKind =
      task.project_id && submittedAssignmentKind === 'legacy'
        ? 'direct'
        : submittedAssignmentKind
    const transitionToDirect =
      isRecord(request.body) &&
      request.body.assignmentModeTransition === 'team-to-direct'
    const teamId =
      'teamId' in request.body &&
      typeof request.body.teamId === 'string'
        ? request.body.teamId
        : null
    if (!['legacy', 'direct', 'team'].includes(String(assignmentKind))) {
      response.status(400).json({
        error: 'invalid_assignees',
        message: 'Loại phân công không hợp lệ.',
      })
      return
    }
    if (assignmentKind === 'team' && (!teamId || !task.project_id)) {
      response.status(400).json({
        error: 'invalid_team_assignment',
        message: 'Team assignment phải thuộc Project và có teamId.',
      })
      return
    }
    if (assignmentKind === 'team') {
      response.status(409).json({
        error: 'team_assignment_required',
        message: 'Hãy sử dụng Team Assignment để Project Team Leader phân công thành viên.',
      })
      return
    }
    if (assignmentKind === 'direct' && teamId) {
      response.status(400).json({
        error: 'invalid_direct_assignment',
        message: 'Direct assignment không được có teamId.',
      })
      return
    }
    for (const targetId of targetIds) {
      if (assignmentKind === 'direct') {
        if (!task.project_id || !(await isIndependentProjectMember(pool, task.project_id, targetId))) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Direct assignee phải là Project Member độc lập, không thuộc Project Team đang hoạt động.',
          })
          return
        }
      } else {
        if (!(await getGroupMembership(pool, groupId, targetId))) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Người được giao phải là thành viên đang hoạt động của nhóm.',
          })
          return
        }
        if (task.project_id && !(await resolveProjectAccess(pool, task.project_id, targetId))) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Người được giao thuộc project phải có quyền truy cập project.',
          })
          return
        }
      }
    }

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const lockedTask = await client.query<{ parent_task_id: string | null }>(
        `SELECT parent_task_id
         FROM tasks
         WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
         FOR UPDATE`,
        [taskId, groupId],
      )
      if (!lockedTask.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({
          error: 'task_not_found',
          message: 'Công việc không tồn tại trong nhóm.',
        })
        return
      }
      if (
        task.project_id &&
        lockedTask.rows[0].parent_task_id &&
        await getInheritedProjectTeamId(
          client,
          taskId,
          task.project_id,
          groupId,
        )
      ) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'team_scope_assignment_required',
          message: 'Công việc thuộc Team Assignment đang hoạt động. Chỉ có thể giao lại cho thành viên trong Team đó.',
        })
        return
      }
      const activeTeamAssignments = task.project_id &&
        lockedTask.rows[0].parent_task_id === null
        ? await client.query<{ id: string; team_id: string }>(
            `SELECT id, team_id
             FROM task_team_assignments
             WHERE task_id = $1
               AND project_id = $2
               AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
               AND released_at IS NULL
             FOR UPDATE`,
            [taskId, task.project_id],
          )
        : { rows: [] }
      if (activeTeamAssignments.rows.length > 0) {
        if (!transitionToDirect) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'task_assignment_mode_conflict',
            message: 'Task đang được giao cho Team. Chỉ định rõ chuyển sang Direct Assignment để kết thúc Team Assignment trước khi giao cá nhân.',
          })
          return
        }
        if (!isProjectManager) {
          await client.query('ROLLBACK')
          response.status(403).json({
            error: 'project_manager_required',
            message: 'Chỉ Project Manager mới được chuyển Task từ Team Assignment sang Direct Assignment.',
          })
          return
        }
      } else if (transitionToDirect) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'team_assignment_not_active',
          message: 'Không có Team Assignment đang hoạt động để chuyển sang Direct Assignment.',
        })
        return
      }

      const endedTeamAssignments: string[] = []
      if (activeTeamAssignments.rows.length > 0) {
        const ended = await client.query<{ id: string; team_id: string }>(
          `UPDATE task_team_assignments
           SET status = 'CANCELLED',
               cancelled_by_user_id = $3,
               cancelled_at = now(),
               released_at = now(),
               updated_at = now()
           WHERE id = ANY($1::uuid[])
             AND project_id = $2
             AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
             AND released_at IS NULL
           RETURNING id, team_id`,
          [
            activeTeamAssignments.rows.map((assignment) => assignment.id),
            task.project_id,
            userId,
          ],
        )
        endedTeamAssignments.push(...ended.rows.map((assignment) => assignment.team_id))
        for (const assignment of ended.rows) {
          await logTeamAssignmentStatusChange(
            client,
            assignment.team_id,
            userId,
            assignment.id,
            task.project_id!,
            'CANCELLED',
          )
        }
      }

      const endedTeamAssignees = endedTeamAssignments.length > 0
        ? await client.query<{ user_id: string }>(
            `UPDATE task_assignees
             SET unassigned_at = now(), status = 'unassigned'
             WHERE task_id = $1
               AND team_id = ANY($2::uuid[])
               AND assignment_kind = 'team'
               AND unassigned_at IS NULL
             RETURNING user_id`,
            [taskId, endedTeamAssignments],
          )
        : { rows: [] }
      const activeResult = await client.query<{ user_id: string }>(
        `SELECT user_id FROM task_assignees
         WHERE task_id = $1
           AND assignment_kind <> 'team'
           AND unassigned_at IS NULL`,
        [taskId],
      )
      const newlyAssignedIds = targetIds.filter(
        (targetId) => !activeResult.rows.some((row) => row.user_id === targetId),
      )
      for (const active of activeResult.rows) {
        if (!targetIds.includes(active.user_id)) {
          await client.query(
            `UPDATE task_assignees
             SET unassigned_at = now(), status = 'unassigned'
             WHERE task_id = $1
               AND user_id = $2
               AND assignment_kind <> 'team'
               AND unassigned_at IS NULL`,
            [taskId, active.user_id],
          )
        }
      }
      for (const targetId of targetIds) {
        if (newlyAssignedIds.includes(targetId)) {
          await client.query(
            `INSERT INTO task_assignees (
               task_id, group_id, user_id, assigned_by_user_id, assigned_at, status,
               team_id, assignment_kind
             )
             VALUES ($1, $2, $3, $4, now(), 'assigned', $5, $6)`,
            [
              taskId,
              groupId,
              targetId,
              userId,
              null,
              assignmentKind,
            ],
          )
        }
      }
      let createdNotifications: NotificationEvent[] = []
      if (newlyAssignedIds.length > 0) {
        const notificationResult = await client.query<NotificationEvent>(
          `INSERT INTO notifications (
             recipient_user_id, group_id, type, target_type, target_id, payload
           )
           SELECT u.id, $2, 'TASK_ASSIGNED', 'task', $1,
             jsonb_build_object(
               'title', 'Công việc mới được giao',
               'message', 'Bạn được giao công việc "' || t.title || '".'
             )
           FROM users u
           JOIN tasks t ON t.id = $1
           WHERE u.id = ANY($3::uuid[])
             AND u.deleted_at IS NULL
             AND u.id <> $4
           RETURNING id, recipient_user_id, group_id, type, target_type, target_id, payload, created_at`,
          [taskId, groupId, newlyAssignedIds, userId],
        )
        createdNotifications = notificationResult.rows
        await client.query(
          `INSERT INTO activity_logs (
             group_id, actor_user_id, event_type, target_type, target_id, metadata
           )
           VALUES ($1, $2, 'task_assignees_changed', 'task', $3, $4::jsonb)`,
          [groupId, userId, taskId, JSON.stringify({ added_user_ids: newlyAssignedIds })],
        )
      }
      const removedIds = [
        ...activeResult.rows
          .map((row) => row.user_id)
          .filter((activeId) => !targetIds.includes(activeId)),
        ...endedTeamAssignees.rows.map((row) => row.user_id),
      ]
      if (removedIds.length > 0) {
        await client.query(
          `INSERT INTO activity_logs (
             group_id, actor_user_id, event_type, target_type, target_id, metadata
           )
           VALUES ($1, $2, 'task_assignees_changed', 'task', $3, $4::jsonb)`,
          [groupId, userId, taskId, JSON.stringify({ removed_user_ids: removedIds })],
        )
      }
      await client.query('COMMIT')
      for (const notification of createdNotifications) {
        notificationHub.publishNotification(notification)
      }
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ assigneeUserIds: targetIds })
  }))

  router.delete('/:groupId/tasks/:taskId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const taskId = getPathParam(request.params.taskId)
    if (!userId || !groupId || !taskId) {
      response.status(400).json({ error: 'invalid_task', message: 'Công việc không hợp lệ.' })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)

    const taskResult = await pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM tasks
       WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    const task = taskResult.rows[0]
    if (!task) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    let projectRole: ProjectRole | null = null
    let isProjectManager = false
    let isInheritedTeamLeader = false
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      isProjectManager =
        projectAccess?.group_id === groupId &&
        projectAccess.is_project_manager
      const teamId = await getInheritedProjectTeamId(
        pool,
        taskId,
        task.project_id,
        groupId,
      )
      if (teamId) {
        isInheritedTeamLeader = Boolean(
          await requireProjectTeamLeader(pool, task.project_id, teamId, userId),
        )
        if (isInheritedTeamLeader) {
          const independentAssignment = await pool.query(
            `SELECT 1
             FROM task_assignees
             WHERE task_id = $1
               AND assignment_kind IN ('legacy', 'direct')
               AND unassigned_at IS NULL
             LIMIT 1`,
            [taskId],
          )
          if (independentAssignment.rows[0]) {
            response.status(403).json({
              error: 'independent_assignment_scope',
              message: 'Task được giao độc lập bởi Project Manager; Team Leader không thể lưu trữ công việc này.',
            })
            return
          }
        }
      }
      if (
        !projectRole &&
        !isProjectManager &&
        !['owner', 'admin'].includes(membership?.role ?? 'member') &&
        !isInheritedTeamLeader
      ) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập công việc thuộc project.' })
        return
      }
    }
    if (
      !canManageTaskAssignments(membership?.role ?? 'member', projectRole) &&
      !isProjectManager &&
      !isInheritedTeamLeader
    ) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền lưu trữ công việc trong phạm vi này.' })
      return
    }
    const result = await pool.query(
      `WITH RECURSIVE task_tree(id) AS (
         SELECT id FROM tasks
         WHERE id = $1 AND group_id = $2 AND archived_at IS NULL
         UNION ALL
         SELECT child.id
         FROM tasks child
         JOIN task_tree parent ON child.parent_task_id = parent.id
         WHERE child.archived_at IS NULL
       )
       UPDATE tasks task
       SET archived_at = now(), updated_at = now()
       WHERE task.id IN (SELECT id FROM task_tree)
       RETURNING task.id`,
      [taskId, groupId],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    response.status(204).end()
  }))

  router.post('/:groupId/tasks/:taskId/restore', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const taskId = getPathParam(request.params.taskId)
    if (!userId || !groupId || !taskId) {
      response.status(400).json({ error: 'invalid_task', message: 'Công việc không hợp lệ.' })
      return
    }

    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }
    const taskResult = await pool.query<{
      project_id: string | null
      archived_at: string
      parent_archived_at: string | null
      project_archived_at: string | null
      group_archived_at: string | null
    }>(
      `SELECT task.project_id, task.archived_at,
         parent.archived_at AS parent_archived_at,
         project.archived_at AS project_archived_at,
         group_record.archived_at AS group_archived_at
       FROM tasks task
       LEFT JOIN tasks parent ON parent.id = task.parent_task_id
       LEFT JOIN projects project ON project.id = task.project_id
       JOIN groups group_record ON group_record.id = task.group_id
       WHERE task.id = $1 AND task.group_id = $2
         AND task.archived_at IS NOT NULL`,
      [taskId, groupId],
    )
    const task = taskResult.rows[0]
    if (!task) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc đã lưu trữ không tồn tại.' })
      return
    }
    if (
      task.parent_archived_at !== null ||
      task.project_archived_at !== null ||
      task.group_archived_at !== null
    ) {
      response.status(409).json({
        error: 'restore_parent_archived',
        message: 'Khôi phục nhóm, project hoặc công việc cha trước khi khôi phục công việc này.',
      })
      return
    }
    let projectRole: ProjectRole | null = null
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      if (!projectRole && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project này.' })
        return
      }
    }
    if (!canManageTaskAssignments(membership.role, projectRole)) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền khôi phục công việc.' })
      return
    }

    const restored = await pool.query(
      `WITH RECURSIVE task_tree(id) AS (
         SELECT id FROM tasks
         WHERE id = $1 AND group_id = $2 AND archived_at IS NOT NULL
         UNION ALL
         SELECT child.id
         FROM tasks child
         JOIN task_tree parent ON child.parent_task_id = parent.id
         WHERE child.archived_at = (
           SELECT root.archived_at FROM tasks root
           WHERE root.id = $1 AND root.group_id = $2
         )
       )
       UPDATE tasks task
       SET archived_at = NULL, updated_at = now()
       WHERE task.id IN (SELECT id FROM task_tree)`,
      [taskId, groupId],
    )
    if (!restored.rowCount) {
      response.status(409).json({
        error: 'restore_failed',
        message: 'Công việc đã thay đổi. Hãy tải lại danh sách rồi thử lại.',
      })
      return
    }
    response.status(204).end()
  }))

  router.get('/:groupId/projects/:projectId/team-invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!userId || !groupId || !projectId ||
      !uuidPattern.test(groupId) || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    if (!projectAccess || projectAccess.groupId !== groupId) {
      response.status(404).json({ error: 'project_not_found', message: 'Project không tồn tại trong Team này.' })
      return
    }
    if (!projectAccess.isProjectManager) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể xem lời mời Team.' })
      return
    }
    const result = await pool.query(
      `SELECT pti.id, pti.project_id, pti.team_id, pti.status,
         pti.expires_at, pti.created_at, g.name AS team_name
       FROM project_team_invitations pti
       JOIN groups g ON g.id = pti.team_id
       WHERE pti.project_id = $1
       ORDER BY pti.created_at DESC`,
      [projectId],
    )
    response.json({ invitations: result.rows })
  }))

  router.post('/:groupId/projects/:projectId/team-invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    if (!userId || !groupId || !projectId ||
      !uuidPattern.test(groupId) || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_team_invitation', message: 'Project hoặc Team không hợp lệ.' })
      return
    }
    const teamId = isRecord(request.body) && typeof request.body.teamId === 'string'
      ? request.body.teamId
      : ''
    if (!uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_team_id', message: 'Team không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    if (!projectAccess?.isProjectManager) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể mời Team.' })
      return
    }
    const projectScope = await pool.query<{ id: string }>(
      `SELECT id FROM projects
       WHERE id = $1 AND archived_at IS NULL
       LIMIT 1`,
      [projectId],
    )
    if (!projectScope.rows[0]) {
      response.status(404).json({ error: 'project_not_found', message: 'Project không tồn tại.' })
      return
    }
    const team = await pool.query<{ id: string }>(
      `SELECT id FROM groups
       WHERE id = $1 AND archived_at IS NULL
       LIMIT 1`,
      [teamId],
    )
    if (!team.rows[0]) {
      response.status(404).json({ error: 'team_not_found', message: 'Team không tồn tại hoặc đã kết thúc.' })
      return
    }

    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    let invitation: {
      id: string
      project_id: string
      team_id: string
      status: string
      expires_at: string
      created_at: string
    } | null = null
    try {
      await client.query('BEGIN')
      const pending = await client.query<{ id: string }>(
        `SELECT id FROM project_team_invitations
         WHERE project_id = $1 AND team_id = $2 AND status = 'PENDING'
         FOR UPDATE`,
        [projectId, teamId],
      )
      if (pending.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_invitation_pending', message: 'Team đã có lời mời đang chờ.' })
        return
      }
      const participating = await client.query<{ project_id: string }>(
        `SELECT project_id FROM project_teams
         WHERE project_id = $1 AND team_id = $2 AND left_at IS NULL
         FOR UPDATE`,
        [projectId, teamId],
      )
      if (participating.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_already_in_project', message: 'Team đã tham gia Project.' })
        return
      }
      const projectTeamInvitation = await client.query<{
        id: string
        project_id: string
        team_id: string
        status: string
        expires_at: string
        created_at: string
      }>(
        `INSERT INTO project_team_invitations (
           project_id, team_id, invited_by_user_id,
           status, expires_at
         )
         VALUES ($1, $2, $3, 'PENDING', now() + interval '7 days')
         RETURNING id, project_id, team_id, status, expires_at, created_at`,
        [projectId, teamId, userId],
      )
      invitation = projectTeamInvitation.rows[0]
      if (!invitation) throw new Error('Team invitation insert did not return a row.')
      const teamOwners = await client.query<{ user_id: string }>(
        `SELECT user_id
         FROM group_memberships
         WHERE group_id = $1::uuid
           AND role = 'owner'
           AND left_at IS NULL`,
        [teamId],
      )
      for (const owner of teamOwners.rows) {
        const notificationResult = await client.query<NotificationEvent>(
          `INSERT INTO notifications (
             recipient_user_id, group_id, type, target_type, target_id, payload
           )
           VALUES ($1::uuid, $2::uuid, 'PROJECT_TEAM_INVITATION',
             'project_team_invitation', $3::uuid,
             jsonb_build_object(
               'title', 'Lời mời Team tham gia Project',
               'message', 'Team của bạn được mời tham gia một Project.'
             ))
           RETURNING id, recipient_user_id, group_id, type, target_type,
             target_id, payload, created_at`,
          [owner.user_id, teamId, invitation.id],
        )
        notification ??= notificationResult.rows[0] ?? null
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1::uuid, $2::uuid, 'project_team_invitation_created',
           'project_team_invitation', $3::uuid,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text))`,
        [teamId, userId, invitation.id, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (notification) notificationHub.publishNotification(notification)
    response.status(201).json({ invitation })
  }))

  router.get('/:groupId/project-team-invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    if (!userId || !teamId || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_team', message: 'Team không hợp lệ.' })
      return
    }
    const membership = await getGroupMembership(pool, teamId, userId)
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc Team này.' })
      return
    }
    const status = getSingleQueryValue(request.query.status)
    if (status && !['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'].includes(status)) {
      response.status(400).json({ error: 'invalid_status', message: 'Trạng thái lời mời không hợp lệ.' })
      return
    }
    const result = await pool.query(
      `SELECT pti.id, pti.project_id, pti.team_id, pti.status,
         pti.invited_by_user_id, pti.responded_by_user_id,
         pti.cancelled_by_user_id, pti.expires_at, pti.responded_at,
         pti.cancelled_at, pti.created_at, pti.updated_at,
         p.name AS project_name
       FROM project_team_invitations pti
       JOIN projects p ON p.id = pti.project_id
       WHERE pti.team_id = $1
         AND ($2::text IS NULL OR pti.status = $2::text)
       ORDER BY pti.created_at DESC`,
      [teamId, status ?? null],
    )
    response.json({ invitations: result.rows })
  }))

  router.get('/:groupId/projects/:projectId/team-invitations/:invitationId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !teamId || !projectId || !invitationId ||
      !uuidPattern.test(teamId) || !uuidPattern.test(projectId) || !uuidPattern.test(invitationId)) {
      response.status(400).json({ error: 'invalid_team_invitation', message: 'Lời mời không hợp lệ.' })
      return
    }
    const teamMembership = await getGroupMembership(pool, teamId, userId)
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    if (!teamMembership && !projectAccess) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền xem lời mời này.' })
      return
    }
    const result = await pool.query(
      `SELECT id, project_id, team_id, invited_by_user_id,
         responded_by_user_id, cancelled_by_user_id, status,
         expires_at, responded_at, cancelled_at, created_at, updated_at
       FROM project_team_invitations
       WHERE id = $1 AND project_id = $2 AND team_id = $3
       LIMIT 1`,
      [invitationId, projectId, teamId],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: 'invitation_not_found', message: 'Không tìm thấy lời mời.' })
      return
    }
    response.json({ invitation: result.rows[0] })
  }))

  router.post('/:groupId/projects/:projectId/team-invitations/:invitationId/accept', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !teamId || !projectId || !invitationId ||
      !uuidPattern.test(teamId) || !uuidPattern.test(projectId) || !uuidPattern.test(invitationId)) {
      response.status(400).json({ error: 'invalid_team_invitation', message: 'Lời mời không hợp lệ.' })
      return
    }
    if (!(await requireTeamLeader(pool, teamId, userId))) {
      response.status(403).json({ error: 'team_leader_required', message: 'Chỉ Team Leader mới có thể chấp nhận lời mời.' })
      return
    }
    const memberUserIds = isRecord(request.body) && Array.isArray(request.body.memberUserIds)
      ? Array.from(new Set(request.body.memberUserIds.filter((id): id is string =>
        typeof id === 'string' && uuidPattern.test(id))))
      : []
    if (!memberUserIds.includes(userId)) {
      memberUserIds.push(userId)
    }
    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    try {
      await client.query('BEGIN')
      const invitation = await client.query<{
        id: string
        status: string
        expires_at: string
        invited_by_user_id: string
      }>(
        `SELECT id, status, expires_at, invited_by_user_id
         FROM project_team_invitations
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
         FOR UPDATE`,
        [invitationId, projectId, teamId],
      )
      if (!invitation.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_found', message: 'Không tìm thấy lời mời.' })
        return
      }
      const current = invitation.rows[0]
      if (current.status !== 'PENDING') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invitation_not_pending', message: 'Lời mời không còn ở trạng thái PENDING.' })
        return
      }
      if (new Date(current.expires_at).getTime() <= Date.now()) {
        await client.query('ROLLBACK')
        response.status(410).json({ error: 'invitation_expired', message: 'Lời mời đã hết hạn.' })
        return
      }
      const teamMembers = await client.query<{ user_id: string }>(
        `SELECT gm.user_id
         FROM group_memberships gm
         WHERE gm.group_id = $1::uuid
           AND gm.user_id = ANY($2::uuid[])
           AND gm.left_at IS NULL
         FOR SHARE`,
        [teamId, memberUserIds],
      )
      if (teamMembers.rows.length !== memberUserIds.length) {
        await client.query('ROLLBACK')
        response.status(400).json({
          error: 'invalid_team_members',
          message: 'Chỉ có thể chọn thành viên đang hoạt động của Team.',
        })
        return
      }
      await client.query(
        `UPDATE project_team_invitations
         SET status = 'ACCEPTED',
             responded_by_user_id = $4::uuid,
             responded_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           AND status = 'PENDING'
         RETURNING id`,
        [invitationId, projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO project_access_memberships (project_id, user_id, role, joined_at, left_at)
         SELECT $1::uuid, member_user_id, 'member', now(), NULL
         FROM unnest($2::uuid[]) AS members(member_user_id)
         ON CONFLICT (project_id, user_id) DO UPDATE
           SET role = CASE
                 WHEN project_access_memberships.role = 'admin' THEN 'admin'
                 ELSE 'member'
               END,
               joined_at = CASE
                 WHEN project_access_memberships.left_at IS NULL THEN project_access_memberships.joined_at
                 ELSE now()
               END,
               left_at = NULL`,
        [projectId, memberUserIds],
      )
      await client.query(
        `INSERT INTO project_team_members (project_id, team_id, user_id, joined_at)
         SELECT $1::uuid, $2::uuid, member_user_id, now()
         FROM unnest($3::uuid[]) AS members(member_user_id)`,
        [projectId, teamId, memberUserIds],
      )
      await client.query(
        `UPDATE project_teams
         SET project_team_leader_user_id = $3::uuid, updated_at = now()
         WHERE project_id = $1::uuid AND team_id = $2::uuid AND left_at IS NULL`,
        [projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
           VALUES ($1::uuid, $2::uuid, 'project_team_invitation_accepted',
             'project_team_invitation', $3::uuid,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text))`,
        [teamId, userId, invitationId, projectId],
      )
      const notificationResult = await client.query<NotificationEvent>(
        `INSERT INTO notifications (
           recipient_user_id, group_id, type, target_type, target_id, payload
         )
           VALUES ($1::uuid, $2::uuid, 'PROJECT_TEAM_INVITATION_ACCEPTED',
             'project_team_invitation', $3::uuid,
           jsonb_build_object(
             'title', 'Team đã chấp nhận lời mời',
             'message', 'Team đã tham gia Project.'
           ))
         RETURNING id, recipient_user_id, group_id, type, target_type,
           target_id, payload, created_at`,
        [current.invited_by_user_id, teamId, invitationId],
      )
      notification = notificationResult.rows[0] ?? null
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (notification) notificationHub.publishNotification(notification)
    response.json({ invitation: { id: invitationId, status: 'ACCEPTED' } })
  }))

  router.post('/:groupId/projects/:projectId/team-invitations/:invitationId/reject', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !teamId || !projectId || !invitationId) {
      response.status(400).json({ error: 'invalid_team_invitation', message: 'Lời mời không hợp lệ.' })
      return
    }
    if (!(await requireTeamLeader(pool, teamId, userId))) {
      response.status(403).json({ error: 'team_leader_required', message: 'Chỉ Team Leader mới có thể từ chối lời mời.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM project_team_invitations
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
         FOR UPDATE`,
        [invitationId, projectId, teamId],
      )
      if (!current.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_found', message: 'Không tìm thấy lời mời.' })
        return
      }
      if (current.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invitation_not_pending', message: 'Lời mời không còn ở trạng thái PENDING.' })
        return
      }
      await client.query(
        `UPDATE project_team_invitations
         SET status = 'REJECTED',
             responded_by_user_id = $4::uuid,
             responded_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           AND status = 'PENDING'`,
        [invitationId, projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1::uuid, $2::uuid, 'project_team_invitation_rejected',
           'project_team_invitation', $3::uuid,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text))`,
        [teamId, userId, invitationId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ invitation: { id: invitationId, status: 'REJECTED' } })
  }))

  router.post('/:groupId/projects/:projectId/team-invitations/:invitationId/cancel', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    const projectId = getPathParam(request.params.projectId)
    const invitationId = getPathParam(request.params.invitationId)
    if (!userId || !teamId || !projectId || !invitationId) {
      response.status(400).json({ error: 'invalid_team_invitation', message: 'Lời mời không hợp lệ.' })
      return
    }
    const access = await resolveProjectAccess(pool, projectId, userId)
    if (!access?.isProjectManager) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể hủy lời mời.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM project_team_invitations
         WHERE id = $1 AND project_id = $2 AND team_id = $3
         FOR UPDATE`,
        [invitationId, projectId, teamId],
      )
      if (!current.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_found', message: 'Không tìm thấy lời mời.' })
        return
      }
      if (current.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invitation_not_pending', message: 'Lời mời không còn ở trạng thái PENDING.' })
        return
      }
      await client.query(
        `UPDATE project_team_invitations
         SET status = 'CANCELLED',
             cancelled_by_user_id = $4,
             cancelled_at = now(),
             updated_at = now()
         WHERE id = $1 AND project_id = $2 AND team_id = $3
           AND status = 'PENDING'`,
        [invitationId, projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'project_team_invitation_cancelled',
           'project_team_invitation', $3,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text))`,
        [teamId, userId, invitationId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ invitation: { id: invitationId, status: 'CANCELLED' } })
  }))

  router.get('/:groupId/projects/:projectId/teams', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    if (!userId || !projectId || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }
    if (!(await resolveProjectAccess(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project.' })
      return
    }
    const result = await pool.query(
      `SELECT pt.project_id, pt.team_id, pt.responsibility,
         pt.project_team_leader_user_id,
         leader.display_name AS project_team_leader_name,
         leader.email AS project_team_leader_email,
         pt.joined_at, pt.left_at,
         pt.created_at, pt.updated_at, g.name AS team_name
       FROM project_teams pt
       JOIN groups g ON g.id = pt.team_id
      LEFT JOIN users leader
        ON leader.id = pt.project_team_leader_user_id
       AND leader.deleted_at IS NULL
       WHERE pt.project_id = $1
         AND pt.left_at IS NULL
       ORDER BY pt.joined_at`,
      [projectId],
    )
    response.json({ teams: result.rows })
  }))

  router.get('/:groupId/projects/:projectId/teams/:teamId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    if (!userId || !projectId || !teamId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_project_team', message: 'Project Team không hợp lệ.' })
      return
    }
    if (!(await resolveProjectAccess(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project.' })
      return
    }
    const result = await pool.query(
      `SELECT pt.project_id, pt.team_id, pt.responsibility,
         pt.project_team_leader_user_id, pt.joined_at, pt.left_at,
         pt.created_at, pt.updated_at, g.name AS team_name
       FROM project_teams pt
       JOIN groups g ON g.id = pt.team_id
       WHERE pt.project_id = $1 AND pt.team_id = $2
       LIMIT 1`,
      [projectId, teamId],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: 'project_team_not_found', message: 'Project Team không tồn tại.' })
      return
    }
    response.json({ team: result.rows[0] })
  }))

  router.get('/:groupId/projects/:projectId/teams/:teamId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    if (!userId || !projectId || !teamId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_project_team', message: 'Project Team không hợp lệ.' })
      return
    }
    const [projectAccess, teamLeader] = await Promise.all([
      resolveProjectAccess(pool, projectId, userId),
      requireTeamLeader(pool, teamId, userId),
    ])
    if (!projectAccess && !teamLeader) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project.' })
      return
    }
    const activeOnly = getSingleQueryValue(request.query.active) !== 'false'
    const result = await pool.query(
      `SELECT ptm.project_id, ptm.team_id, ptm.user_id,
         ptm.joined_at, ptm.left_at,
         u.display_name, u.email
       FROM project_team_members ptm
       JOIN users u ON u.id = ptm.user_id
       WHERE ptm.project_id = $1
         AND ptm.team_id = $2
         AND ($3::boolean OR ptm.left_at IS NULL)
       ORDER BY ptm.joined_at`,
      [projectId, teamId, activeOnly],
    )
    if (!teamLeader) {
      response.json({ members: result.rows })
      return
    }
    const roster = await pool.query(
      `SELECT gm.user_id, u.display_name, u.email,
         ptm.joined_at, ptm.left_at,
         CASE
           WHEN ptm.user_id IS NULL THEN 'not_joined'
           WHEN ptm.left_at IS NULL THEN 'active'
           ELSE 'left'
         END AS participation_status
       FROM group_memberships gm
       JOIN users u ON u.id = gm.user_id
       LEFT JOIN project_team_members ptm
         ON ptm.project_id = $1
        AND ptm.team_id = gm.group_id
        AND ptm.user_id = gm.user_id
       JOIN project_teams pt
         ON pt.project_id = $1
        AND pt.team_id = gm.group_id
        AND pt.left_at IS NULL
       JOIN projects p
         ON p.id = pt.project_id
        AND p.archived_at IS NULL
       WHERE gm.group_id = $2
         AND gm.left_at IS NULL
         AND u.status = 'active'
         AND u.deleted_at IS NULL
       ORDER BY u.display_name, u.email`,
      [projectId, teamId],
    )
    response.json({ members: result.rows, teamRoster: roster.rows })
  }))

  router.post('/:groupId/projects/:projectId/teams/:teamId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    const body = isRecord(request.body) ? request.body : null
    const memberUserIds = body && Array.isArray(body.userIds)
      ? body.userIds
      : body && typeof body.userId === 'string'
        ? [body.userId]
        : []
    if (!userId || !projectId || !teamId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId) ||
      memberUserIds.length === 0 || memberUserIds.length > 100 ||
      memberUserIds.some((targetId) => typeof targetId !== 'string' || !uuidPattern.test(targetId)) ||
      new Set(memberUserIds).size !== memberUserIds.length) {
      response.status(400).json({ error: 'invalid_project_team_member', message: 'Thành viên Project Team không hợp lệ.' })
      return
    }
    if (!(await requireTeamLeader(pool, teamId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Group Owner mới có thể thêm thành viên vào Project Team.' })
      return
    }
    const client = await pool.connect()
    let addedMembers: Array<{ user_id: string; joined_at: string }> = []
    try {
      await client.query('BEGIN')
      const projectTeam = await client.query<{ project_id: string }>(
        `SELECT pt.project_id
         FROM project_teams pt
         JOIN projects p ON p.id = pt.project_id
         WHERE pt.project_id = $1 AND pt.team_id = $2
           AND pt.left_at IS NULL AND p.archived_at IS NULL
         FOR UPDATE OF pt`,
        [projectId, teamId],
      )
      if (!projectTeam.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_not_in_project', message: 'Team chưa tham gia Project.' })
        return
      }
       const ownerMembership = await client.query<{ user_id: string }>(
         `SELECT user_id FROM group_memberships
          WHERE group_id = $1 AND user_id = $2
            AND role = 'owner' AND left_at IS NULL
          FOR SHARE`,
         [teamId, userId],
      )
       if (!ownerMembership.rows[0]) {
        await client.query('ROLLBACK')
         response.status(403).json({ error: 'forbidden', message: 'Chỉ Group Owner mới có thể thêm thành viên vào Project Team.' })
        return
      }
       const activeTeamMembers = await client.query<{ user_id: string }>(
         `SELECT gm.user_id
          FROM group_memberships gm
          JOIN users u ON u.id = gm.user_id
          WHERE gm.group_id = $1
            AND gm.user_id = ANY($2::uuid[])
            AND gm.left_at IS NULL
            AND u.status = 'active'
            AND u.deleted_at IS NULL
          FOR SHARE OF gm, u`,
         [teamId, memberUserIds],
      )
       if (activeTeamMembers.rows.length !== memberUserIds.length) {
        await client.query('ROLLBACK')
         response.status(400).json({ error: 'invalid_team_member', message: 'Danh sách có người không còn là thành viên Team đang hoạt động.' })
        return
      }
       const duplicate = await client.query<{ user_id: string }>(
        `SELECT user_id FROM project_team_members
          WHERE project_id = $1 AND team_id = $2
            AND user_id = ANY($3::uuid[]) AND left_at IS NULL
          FOR UPDATE`,
         [projectId, teamId, memberUserIds],
      )
       if (duplicate.rows.length > 0) {
        await client.query('ROLLBACK')
         response.status(409).json({ error: 'project_team_member_exists', message: 'Danh sách có thành viên đã tham gia Project Team.' })
        return
      }
       await client.query(
         `INSERT INTO project_access_memberships (
            project_id, user_id, role, joined_at
          )
          SELECT $1, members.user_id, 'member', now()
          FROM unnest($2::uuid[]) AS members(user_id)
          ON CONFLICT (project_id, user_id)
          DO UPDATE SET role = 'member', joined_at = now(), left_at = NULL
          WHERE project_access_memberships.left_at IS NOT NULL`,
         [projectId, memberUserIds],
       )
       const membershipResult = await client.query<{ user_id: string; joined_at: string }>(
         `INSERT INTO project_team_members (
            project_id, team_id, user_id, joined_at
          )
          SELECT $1, $2, members.user_id, now()
          FROM unnest($3::uuid[]) AS members(user_id)
          ON CONFLICT (project_id, team_id, user_id)
          DO UPDATE SET joined_at = EXCLUDED.joined_at, left_at = NULL
          WHERE project_team_members.left_at IS NOT NULL
          RETURNING user_id, joined_at`,
         [projectId, teamId, memberUserIds],
      )
       if (membershipResult.rows.length !== memberUserIds.length) {
         throw new Error('Project Team membership upsert returned an unexpected number of rows.')
       }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
          SELECT $1, $2, 'project_team_member_added',
            'project_team_member', members.member_id,
            jsonb_build_object('project_id', $3::uuid, 'team_id', $1::uuid, 'user_id', members.member_id)
          FROM unnest($4::uuid[]) AS members(member_id)`,
         [teamId, userId, projectId, memberUserIds],
      )
       addedMembers = membershipResult.rows
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    const members = addedMembers.map((member) => ({
      projectId,
      teamId,
      userId: member.user_id,
      joinedAt: member.joined_at,
      leftAt: null,
    }))
    response.status(201).json({
      members,
      ...(members.length === 1 ? { member: members[0] } : {}),
    })
  }))

  router.delete('/:groupId/projects/:projectId/teams/:teamId/members/:userId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    const targetUserId = getPathParam(request.params.userId)
    if (!userId || !projectId || !teamId || !targetUserId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId) || !uuidPattern.test(targetUserId)) {
      response.status(400).json({ error: 'invalid_project_team_member', message: 'Thành viên không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    const teamLeader = await requireTeamLeader(pool, teamId, userId)
    const projectTeamLeader = await requireProjectTeamLeader(pool, projectId, teamId, userId)
    if (!projectAccess?.isProjectManager && !teamLeader && !projectTeamLeader) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền loại thành viên Project Team.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const member = await client.query<{ leader: string | null }>(
        `SELECT pt.project_team_leader_user_id AS leader
         FROM project_team_members ptm
         JOIN project_teams pt
           ON pt.project_id = ptm.project_id
          AND pt.team_id = ptm.team_id
         WHERE ptm.project_id = $1
           AND ptm.team_id = $2
           AND ptm.user_id = $3
           AND ptm.left_at IS NULL
         FOR UPDATE`,
        [projectId, teamId, targetUserId],
      )
      if (!member.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'project_team_member_not_found', message: 'Thành viên không tồn tại.' })
        return
      }
      if (member.rows[0].leader === targetUserId) {
        const replacementUserId = isRecord(request.body) && typeof request.body.replacementUserId === 'string'
          ? request.body.replacementUserId
          : ''
        if (!uuidPattern.test(replacementUserId) || replacementUserId === targetUserId) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'replacement_required',
            message: 'Phải chỉ định Project Team Leader thay thế trước khi loại Leader.',
          })
          return
        }
        const replacement = await client.query<{ user_id: string }>(
          `SELECT user_id FROM project_team_members
           WHERE project_id = $1 AND team_id = $2
             AND user_id = $3 AND left_at IS NULL
           FOR UPDATE`,
          [projectId, teamId, replacementUserId],
        )
        if (!replacement.rows[0]) {
          await client.query('ROLLBACK')
          response.status(400).json({ error: 'invalid_replacement', message: 'Người thay thế phải là Project Team Member đang hoạt động.' })
          return
        }
        await client.query(
          `UPDATE project_teams
           SET project_team_leader_user_id = $3, updated_at = now()
           WHERE project_id = $1 AND team_id = $2
             AND left_at IS NULL`,
          [projectId, teamId, replacementUserId],
        )
        await client.query(
          `UPDATE project_team_members
           SET left_at = now()
           WHERE project_id = $1 AND team_id = $2
             AND user_id = $3 AND left_at IS NULL`,
          [projectId, teamId, targetUserId],
        )
      } else {
        await client.query(
          `UPDATE project_team_members
           SET left_at = now()
           WHERE project_id = $1 AND team_id = $2
             AND user_id = $3 AND left_at IS NULL`,
          [projectId, teamId, targetUserId],
        )
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'project_team_member_removed',
           'project_team_member', $3,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text, 'user_id', $3::text))`,
        [teamId, userId, targetUserId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.status(204).end()
  }))

  router.post('/:groupId/projects/:projectId/teams/:teamId/leave', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    if (!userId || !projectId || !teamId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_project_team', message: 'Project Team không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    const teamLeader = await requireTeamLeader(pool, teamId, userId)
    const projectTeamLeader = await requireProjectTeamLeader(pool, projectId, teamId, userId)
    if (!projectAccess?.isProjectManager && !teamLeader && !projectTeamLeader) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền kết thúc sự tham gia của Team.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query<{ project_id: string }>(
        `UPDATE project_teams
         SET left_at = COALESCE(left_at, now()),
             project_team_leader_user_id = NULL,
             updated_at = now()
         WHERE project_id = $1 AND team_id = $2 AND left_at IS NULL
         RETURNING project_id`,
        [projectId, teamId],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'project_team_not_found', message: 'Project Team không tồn tại hoặc đã kết thúc.' })
        return
      }
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'project_team_left',
           'project_team', $3,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text))`,
        [teamId, userId, teamId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.status(204).end()
  }))

  router.put('/:groupId/projects/:projectId/teams/:teamId/leader', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.teamId)
    const targetUserId = isRecord(request.body) && typeof request.body.userId === 'string'
      ? request.body.userId
      : ''
    if (!userId || !projectId || !teamId || !uuidPattern.test(projectId) ||
      !uuidPattern.test(teamId) || !uuidPattern.test(targetUserId)) {
      response.status(400).json({ error: 'invalid_project_team_leader', message: 'Project Team Leader không hợp lệ.' })
      return
    }
    const access = await resolveProjectAccess(pool, projectId, userId)
    if (!access?.isProjectManager) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới được bổ nhiệm Project Team Leader.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const member = await client.query<{ user_id: string }>(
        `SELECT ptm.user_id
         FROM project_team_members ptm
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
         FOR UPDATE`,
        [projectId, teamId, targetUserId],
      )
      if (!member.rows[0]) {
        await client.query('ROLLBACK')
        response.status(400).json({ error: 'invalid_project_team_leader', message: 'Người được chọn phải là Project Team Member đang hoạt động.' })
        return
      }
      await client.query(
        `UPDATE project_teams
         SET project_team_leader_user_id = $3,
             updated_at = now()
         WHERE project_id = $1 AND team_id = $2
           AND left_at IS NULL
         RETURNING project_id, team_id`,
        [projectId, teamId, targetUserId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'project_team_leader_changed',
           'project_team', $3,
           jsonb_build_object('project_id', $4::text, 'team_id', $1::text, 'user_id', $5::text))`,
        [teamId, userId, teamId, projectId, targetUserId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({
      leader: { projectId, teamId, userId: targetUserId },
    })
  }))

  router.post('/:groupId/projects/:projectId/tasks/:taskId/team-assignments', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const taskId = getPathParam(request.params.taskId)
    const teamId = isRecord(request.body) && typeof request.body.teamId === 'string'
      ? request.body.teamId
      : ''
    if (!userId || !projectId || !taskId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(taskId) || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_team_assignment', message: 'Task hoặc Team không hợp lệ.' })
      return
    }
    const access = await resolveProjectAccess(pool, projectId, userId)
    if (!access?.isProjectManager) {
      response.status(403).json({ error: 'project_manager_required', message: 'Chỉ Project Manager mới được giao Task cho Team.' })
      return
    }
    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    let created: TeamTaskAssignmentRecord | null = null
    try {
      await client.query('BEGIN')
      const task = await client.query<{
        id: string
        parent_task_id: string | null
        group_id: string
      }>(
        `SELECT id, parent_task_id, group_id FROM tasks
         WHERE id = $1 AND project_id = $2 AND archived_at IS NULL
         FOR UPDATE`,
        [taskId, projectId],
      )
      if (!task.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'task_not_found', message: 'Task không tồn tại trong Project.' })
        return
      }
      if (task.rows[0].parent_task_id !== null) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'team_assignment_parent_only',
          message: 'Chỉ Task gốc mới được giao cho Project Team; công việc con được phân công trong phạm vi Team.',
        })
        return
      }
      const projectTeam = await lockEligibleProjectTeam(client, projectId, teamId)
      if (!projectTeam) {
        await client.query('ROLLBACK')
        response.status(422).json({ error: 'team_not_in_project', message: 'Team chưa tham gia Project.' })
        return
      }
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM task_team_assignments
         WHERE task_id = $1 AND project_id = $2
           AND status IN ('PENDING', 'ACCEPTED', 'IN_PROGRESS')
           AND released_at IS NULL
         LIMIT 1
         FOR UPDATE`,
        [taskId, projectId],
      )
      if (existing.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'task_assignment_mode_conflict',
          message: 'Task đã có Team Assignment đang hoạt động. Hãy kết thúc Assignment hiện tại trước khi giao lại cho Team khác.',
        })
        return
      }
      const directAssignees = await client.query<{ user_id: string }>(
        `UPDATE task_assignees
         SET unassigned_at = now(), status = 'unassigned'
         WHERE task_id = $1
           AND assignment_kind IN ('legacy', 'direct')
           AND unassigned_at IS NULL
         RETURNING user_id`,
        [taskId],
      )
      if (directAssignees.rows.length > 0) {
        await client.query(
          `INSERT INTO activity_logs (
             group_id, actor_user_id, event_type, target_type, target_id, metadata
           )
           VALUES ($1, $2, 'task_assignees_changed', 'task', $3, $4::jsonb)`,
          [
            task.rows[0].group_id,
            userId,
            taskId,
            JSON.stringify({
              removed_user_ids: directAssignees.rows.map((assignee) => assignee.user_id),
              assignment_mode: 'team',
            }),
          ],
        )
      }
      const teamAssignment = await createTeamTaskAssignment(client, {
        taskId,
        projectId,
        teamId,
        teamLeaderUserId: projectTeam.project_team_leader_user_id,
        assignedByUserId: userId,
      })
      created = teamAssignment.assignment
      notification = teamAssignment.notification
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    if (notification) notificationHub.publishNotification(notification)
    response.status(201).json({ assignment: created })
  }))

  router.get('/:groupId/projects/:projectId/tasks/:taskId/team-assignments', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const taskId = getPathParam(request.params.taskId)
    if (!userId || !projectId || !taskId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(taskId)) {
      response.status(400).json({ error: 'invalid_team_assignment', message: 'Assignment không hợp lệ.' })
      return
    }
    if (!(await resolveProjectAccess(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project.' })
      return
    }
    const result = await pool.query(
      `SELECT id, task_id, project_id, team_id,
         assigned_by_user_id, accepted_by_user_id, cancelled_by_user_id,
         status, assigned_at, accepted_at, completed_at, cancelled_at,
         released_at, created_at, updated_at
       FROM task_team_assignments
       WHERE task_id = $1 AND project_id = $2
       ORDER BY assigned_at DESC`,
      [taskId, projectId],
    )
    response.json({ assignments: result.rows })
  }))

  router.get('/:groupId/team-task-assignments', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const teamId = getPathParam(request.params.groupId)
    const projectId = getSingleQueryValue(request.query.projectId)
    if (!userId || !teamId || !projectId ||
      !uuidPattern.test(teamId) || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_team', message: 'Team không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    const projectTeamLeader = await requireProjectTeamLeader(pool, projectId, teamId, userId)
    if (!projectAccess?.isProjectManager && !projectTeamLeader) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager hoặc Project Team Leader của Team này mới xem được Inbox.' })
      return
    }
    const result = await pool.query(
      `SELECT tta.id, tta.task_id, tta.project_id, tta.team_id,
         tta.status, tta.assigned_at, tta.accepted_at, tta.completed_at,
         tta.cancelled_at, tta.released_at,
         t.title AS task_title
       FROM task_team_assignments tta
       JOIN tasks t ON t.id = tta.task_id
       JOIN project_teams pt
         ON pt.project_id = tta.project_id
        AND pt.team_id = tta.team_id
        AND pt.left_at IS NULL
       JOIN project_team_invitations pti
         ON pti.id = pt.accepted_invitation_id
        AND pti.status = 'ACCEPTED'
       WHERE tta.team_id = $1::uuid
         AND tta.project_id = $2::uuid
       ORDER BY tta.assigned_at DESC`,
      [teamId, projectId],
    )
    response.json({ assignments: result.rows })
  }))

  router.post('/:groupId/projects/:projectId/team-task-assignments/:assignmentId/accept', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.groupId)
    const assignmentId = getPathParam(request.params.assignmentId)
    if (!userId || !projectId || !teamId || !assignmentId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId) || !uuidPattern.test(assignmentId)) {
      response.status(400).json({ error: 'invalid_team_assignment', message: 'Assignment không hợp lệ.' })
      return
    }
    const assignmentScope = await pool.query<{ team_id: string }>(
      `SELECT team_id FROM task_team_assignments
       WHERE id = $1 AND project_id = $2 AND team_id = $3
       LIMIT 1`,
      [assignmentId, projectId, teamId],
    )
    if (!assignmentScope.rows[0]) {
      response.status(404).json({ error: 'team_assignment_not_found', message: 'Không tìm thấy Team Assignment.' })
      return
    }
    if (!(await requireProjectTeamLeader(pool, projectId, teamId, userId))) {
      response.status(403).json({ error: 'project_team_leader_required', message: 'Chỉ Project Team Leader mới tiếp nhận Task.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{ status: string }>(
        `SELECT status FROM task_team_assignments
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
         FOR UPDATE`,
        [assignmentId, projectId, teamId],
      )
      if (!current.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'team_assignment_not_found', message: 'Không tìm thấy Assignment.' })
        return
      }
      if (current.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_assignment_not_pending', message: 'Assignment không còn PENDING.' })
        return
      }
      const taskScope = await client.query<{ task_id: string; group_id: string }>(
        `SELECT tta.task_id, t.group_id
         FROM task_team_assignments tta
         JOIN tasks t ON t.id = tta.task_id
         WHERE tta.id = $1::uuid
           AND tta.project_id = $2::uuid
           AND tta.team_id = $3::uuid
           AND t.project_id = $2::uuid
           AND t.archived_at IS NULL
         FOR SHARE OF tta`,
        [assignmentId, projectId, teamId],
      )
      if (!taskScope.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'team_assignment_task_not_found', message: 'Task của Team Assignment không hợp lệ.' })
        return
      }
      await client.query(
        `UPDATE task_team_assignments
         SET status = 'ACCEPTED',
             accepted_by_user_id = $4::uuid,
             accepted_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           AND status = 'PENDING'`,
        [assignmentId, projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO task_assignees (
           task_id, group_id, user_id, assigned_by_user_id,
           assigned_at, recorded_at, status, team_id, assignment_kind
         )
         SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid,
           now(), now(), 'assigned', $5::uuid, 'team'
         WHERE NOT EXISTS (
           SELECT 1 FROM task_assignees
           WHERE task_id = $1::uuid
             AND user_id = $3::uuid
             AND assignment_kind = 'team'
             AND team_id = $5::uuid
             AND unassigned_at IS NULL
         )`,
        [
          taskScope.rows[0].task_id,
          taskScope.rows[0].group_id,
          userId,
          userId,
          teamId,
        ],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         SELECT $1::uuid, $2::uuid, 'task_team_assignment_accepted',
           'task_team_assignment', $3::uuid,
           jsonb_build_object(
             'project_id', $4::uuid::text,
             'team_id', $1::uuid::text
           )
         WHERE NOT EXISTS (
           SELECT 1 FROM activity_logs
           WHERE actor_user_id = $2::uuid
             AND event_type = 'task_team_assignment_accepted'
             AND target_type = 'task_team_assignment'
             AND target_id = $3::uuid
         )`,
        [teamId, userId, assignmentId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ assignment: { id: assignmentId, status: 'ACCEPTED' } })
  }))

  router.post('/:groupId/projects/:projectId/team-task-assignments/:assignmentId/reject', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.groupId)
    const assignmentId = getPathParam(request.params.assignmentId)
    if (!userId || !projectId || !teamId || !assignmentId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId) || !uuidPattern.test(assignmentId)) {
      response.status(400).json({ error: 'invalid_team_assignment', message: 'Assignment không hợp lệ.' })
      return
    }
    if (!(await requireProjectTeamLeader(pool, projectId, teamId, userId))) {
      response.status(403).json({ error: 'project_team_leader_required', message: 'Chỉ Project Team Leader mới từ chối Task.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{ status: string }>(
        `SELECT status FROM task_team_assignments
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
         FOR UPDATE`,
        [assignmentId, projectId, teamId],
      )
      if (!current.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'team_assignment_not_found', message: 'Không tìm thấy Assignment.' })
        return
      }
      if (current.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_assignment_not_pending', message: 'Assignment không còn PENDING.' })
        return
      }
      await client.query(
        `UPDATE task_team_assignments
         SET status = 'CANCELLED',
             cancelled_by_user_id = $4::uuid,
             cancelled_at = now(),
             released_at = now(),
             updated_at = now()
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           AND status = 'PENDING'`,
        [assignmentId, projectId, teamId, userId],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         SELECT $1::uuid, $2::uuid, 'task_team_assignment_rejected',
           'task_team_assignment', $3::uuid,
           jsonb_build_object(
             'project_id', $4::uuid::text,
             'team_id', $1::uuid::text
           )
         WHERE NOT EXISTS (
           SELECT 1 FROM activity_logs
           WHERE actor_user_id = $2::uuid
             AND event_type = 'task_team_assignment_rejected'
             AND target_type = 'task_team_assignment'
             AND target_id = $3::uuid
         )`,
        [teamId, userId, assignmentId, projectId],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ assignment: { id: assignmentId, status: 'CANCELLED' } })
  }))

  router.patch('/:groupId/projects/:projectId/team-task-assignments/:assignmentId/status', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const teamId = getPathParam(request.params.groupId)
    const assignmentId = getPathParam(request.params.assignmentId)
    const status = isRecord(request.body) && typeof request.body.status === 'string'
      ? request.body.status
      : ''
    if (!userId || !projectId || !teamId || !assignmentId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(teamId) || !uuidPattern.test(assignmentId) ||
      !['IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(status)) {
      response.status(400).json({ error: 'invalid_team_assignment_status', message: 'Trạng thái Team Assignment không hợp lệ.' })
      return
    }
    const projectAccess = await resolveProjectAccess(pool, projectId, userId)
    const projectTeamLeader = await requireProjectTeamLeader(pool, projectId, teamId, userId)
    if (!projectTeamLeader && !(status === 'CANCELLED' && projectAccess?.isProjectManager)) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Team Leader hoặc Project Manager được cập nhật responsibility.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const current = await client.query<{
        status: string
        task_id: string
        project_team_leader_user_id: string
        task_group_id: string
      }>(
        `SELECT tta.status, tta.task_id, pt.project_team_leader_user_id,
                t.group_id AS task_group_id
         FROM task_team_assignments tta
         JOIN project_teams pt
           ON pt.project_id = tta.project_id
          AND pt.team_id = tta.team_id
         JOIN tasks t
           ON t.id = tta.task_id
          AND t.project_id = tta.project_id
         WHERE tta.id = $1::uuid
           AND tta.project_id = $2::uuid
           AND tta.team_id = $3::uuid
         FOR UPDATE OF tta`,
        [assignmentId, projectId, teamId],
      )
      if (!current.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'team_assignment_not_found', message: 'Không tìm thấy Assignment.' })
        return
      }
      if (status === 'IN_PROGRESS' && current.rows[0].status !== 'ACCEPTED') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invalid_team_assignment_transition', message: 'Chỉ assignment ACCEPTED mới chuyển sang IN_PROGRESS.' })
        return
      }
      if (status === 'COMPLETED' && current.rows[0].status !== 'IN_PROGRESS') {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invalid_team_assignment_transition', message: 'Chỉ assignment IN_PROGRESS mới chuyển sang COMPLETED.' })
        return
      }
      if (status === 'COMPLETED') {
        const incompleteTasks = await getIncompleteDescendantTasks(
          client,
          current.rows[0].task_group_id,
          projectId,
          current.rows[0].task_id,
          teamId,
        )
        if (incompleteTasks.length > 0) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'incomplete_descendant_tasks',
            message: `Không thể hoàn thành trách nhiệm Team khi vẫn còn công việc con chưa hoàn thành: ${describeIncompleteDescendantTasks(incompleteTasks)}.`,
            incompleteTasks,
          })
          return
        }
      }
      if (status === 'CANCELLED' && ['COMPLETED', 'CANCELLED'].includes(current.rows[0].status)) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_assignment_terminal', message: 'Assignment đã ở trạng thái kết thúc.' })
        return
      }
      if (status === 'COMPLETED') {
        const completedTeamAssignees = await completeTeamTaskAssignees(
          client,
          current.rows[0].task_id,
          current.rows[0].task_group_id,
          teamId,
          current.rows[0].project_team_leader_user_id,
        )
        if (!completedTeamAssignees) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'team_leader_assignment_not_found',
            message: 'Không tìm thấy phân công đang hoạt động của Team Leader cho Task này.',
          })
          return
        }
      }
      const updatedAssignment = await client.query<{ id: string }>(
        `UPDATE task_team_assignments
         SET status = $4::text,
             accepted_by_user_id = CASE WHEN $4::text = 'IN_PROGRESS' THEN accepted_by_user_id ELSE accepted_by_user_id END,
             completed_at = CASE WHEN $4::text = 'COMPLETED' THEN now() ELSE completed_at END,
             cancelled_by_user_id = CASE WHEN $4::text = 'CANCELLED' THEN $5::uuid ELSE cancelled_by_user_id END,
             cancelled_at = CASE WHEN $4::text = 'CANCELLED' THEN now() ELSE cancelled_at END,
             released_at = CASE WHEN $4::text = 'CANCELLED' THEN now() ELSE released_at END,
             updated_at = now()
         WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           AND status = CASE
             WHEN $4::text = 'IN_PROGRESS' THEN 'ACCEPTED'
             WHEN $4::text = 'COMPLETED' THEN 'IN_PROGRESS'
             WHEN $4::text = 'CANCELLED' THEN status
             ELSE status
           END
         RETURNING id`,
        [assignmentId, projectId, teamId, status, userId],
      )
      if (!updatedAssignment.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'invalid_team_assignment_transition',
          message: 'Team Assignment đã thay đổi. Tải lại Task trước khi tiếp tục.',
        })
        return
      }
      if (status === 'IN_PROGRESS') {
        const leaderAssignment = await client.query<{ user_id: string }>(
          `UPDATE task_assignees
           SET status = $4
           WHERE task_id = $1::uuid
             AND user_id = $2::uuid
             AND group_id = $5::uuid
             AND team_id = $3::uuid
             AND assignment_kind = 'team'
             AND unassigned_at IS NULL
           RETURNING user_id`,
          [
            current.rows[0].task_id,
            current.rows[0].project_team_leader_user_id,
            teamId,
            'in_progress',
            current.rows[0].task_group_id,
          ],
        )
        if (!leaderAssignment.rows[0]) {
          await client.query('ROLLBACK')
          response.status(409).json({
            error: 'team_leader_assignment_not_found',
            message: 'Không tìm thấy phân công đang hoạt động của Team Leader cho Task này.',
          })
          return
        }
      }
      if (status === 'CANCELLED') {
        await client.query(
          `UPDATE task_assignees
           SET unassigned_at = now(),
               status = 'unassigned'
           WHERE task_id = (
             SELECT task_id
             FROM task_team_assignments
             WHERE id = $1::uuid AND project_id = $2::uuid AND team_id = $3::uuid
           )
             AND team_id = $3::uuid
             AND assignment_kind = 'team'
             AND unassigned_at IS NULL`,
          [assignmentId, projectId, teamId],
        )
      }
      await logTeamAssignmentStatusChange(
        client,
        teamId,
        userId,
        assignmentId,
        projectId,
        status as 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED',
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ assignment: { id: assignmentId, status } })
  }))

  router.put('/:groupId/projects/:projectId/tasks/:taskId/team-assignees', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = getPathParam(request.params.projectId)
    const taskId = getPathParam(request.params.taskId)
    const teamId = getPathParam(request.params.groupId)
    if (!userId || !projectId || !taskId || !teamId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(taskId) || !uuidPattern.test(teamId)) {
      response.status(400).json({ error: 'invalid_team_assignees', message: 'Phân công Team không hợp lệ.' })
      return
    }
    const [teamLeader, projectAccess] = await Promise.all([
      requireProjectTeamLeader(pool, projectId, teamId, userId),
      resolveProjectAccess(pool, projectId, userId),
    ])
    const isProjectManager =
      projectAccess?.isProjectManager === true
    if (!teamLeader && !isProjectManager) {
      response.status(403).json({ error: 'project_manager_or_team_leader_required', message: 'Chỉ Project Manager hoặc Project Team Leader mới phân công thành viên.' })
      return
    }
    const assigneeUserIds = isRecord(request.body) && Array.isArray(request.body.assigneeUserIds)
      ? [...new Set(request.body.assigneeUserIds.filter((id): id is string =>
        typeof id === 'string' && uuidPattern.test(id)))]
      : null
    if (!assigneeUserIds) {
      response.status(400).json({ error: 'invalid_assignees', message: 'Danh sách Assignee không hợp lệ.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const taskScope = await client.query<{ id: string; group_id: string; project_id: string }>(
        `SELECT id, group_id, project_id
         FROM tasks
         WHERE id = $1 AND project_id = $2 AND archived_at IS NULL
         FOR SHARE`,
        [taskId, projectId],
      )
      if (!taskScope.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'task_not_found', message: 'Task không thuộc Project hoặc đã bị lưu trữ.' })
        return
      }
      const assignment = await client.query<{
        team_id: string
        task_id: string
        project_team_leader_user_id: string
      }>(
        `WITH RECURSIVE task_scope AS (
          SELECT id, parent_task_id, 0 AS depth
           FROM tasks
           WHERE id = $1 AND project_id = $2 AND archived_at IS NULL
           UNION ALL
          SELECT parent.id, parent.parent_task_id, child.depth + 1
           FROM tasks parent
           JOIN task_scope child ON parent.id = child.parent_task_id
          WHERE parent.project_id = $2
            AND parent.archived_at IS NULL
            AND child.depth < 100
         )
         SELECT tta.team_id, tta.task_id, pt.project_team_leader_user_id
         FROM task_team_assignments tta
         JOIN task_scope scope ON scope.id = tta.task_id
         JOIN project_teams pt
           ON pt.project_id = tta.project_id
          AND pt.team_id = tta.team_id
          AND pt.left_at IS NULL
         JOIN task_assignees responsibility
           ON responsibility.task_id = tta.task_id
          AND responsibility.group_id = $4
          AND responsibility.user_id = pt.project_team_leader_user_id
          AND responsibility.team_id = tta.team_id
          AND responsibility.assignment_kind = 'team'
          AND responsibility.unassigned_at IS NULL
          AND responsibility.status IN ('assigned', 'in_progress')
         WHERE tta.project_id = $2
           AND tta.team_id = $3
           AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
           AND tta.released_at IS NULL
         ORDER BY scope.depth
         LIMIT 1
         FOR SHARE OF tta, pt`,
        [taskId, projectId, teamId, taskScope.rows[0].group_id],
      )
      if (!assignment.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'team_assignment_not_active', message: 'Task Team Assignment chưa được chấp nhận.' })
        return
      }
      if (assignment.rows[0].task_id === taskId && !isProjectManager) {
        await client.query('ROLLBACK')
        response.status(403).json({
          error: 'team_leader_descendant_assignment_only',
          message: 'Team Leader chỉ phân công thành viên cho công việc con; trách nhiệm của Task gốc được giữ riêng.',
        })
        return
      }
      const independentlyAssigned = await client.query(
        `SELECT 1
         FROM task_assignees
         WHERE task_id = $1
           AND assignment_kind IN ('legacy', 'direct')
           AND unassigned_at IS NULL
         LIMIT 1
         FOR SHARE`,
        [taskId],
      )
      if (independentlyAssigned.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'independent_assignment_scope',
          message: 'Task được giao độc lập bởi Project Manager; Team Leader không thể thay đổi phân công này.',
        })
        return
      }
      await client.query(
        `UPDATE task_assignees
         SET unassigned_at = now(), status = 'unassigned'
         WHERE task_id = $1
           AND team_id = $2
           AND assignment_kind = 'team'
           AND unassigned_at IS NULL
           AND user_id <> ALL(COALESCE($3::uuid[], ARRAY[]::uuid[]))`,
        [taskId, teamId, assigneeUserIds],
      )
      for (const targetUserId of assigneeUserIds) {
        const member = await client.query<{ user_id: string }>(
          `SELECT ptm.user_id
           FROM project_team_members ptm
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
           FOR SHARE`,
          [projectId, teamId, targetUserId],
        )
        if (!member.rows[0]) {
          await client.query('ROLLBACK')
          response.status(400).json({ error: 'invalid_team_assignee', message: 'Người được giao phải là Project Team Member đang hoạt động.' })
          return
        }
        await client.query(
          `INSERT INTO task_assignees (
             task_id, group_id, user_id, assigned_by_user_id,
             assigned_at, recorded_at, status, team_id, assignment_kind
           )
           SELECT $1, $5, $3, $4, now(), now(), 'assigned', $2, 'team'
           WHERE NOT EXISTS (
             SELECT 1 FROM task_assignees
             WHERE task_id = $1
               AND user_id = $3
               AND assignment_kind = 'team'
               AND team_id = $2
               AND unassigned_at IS NULL
           )`,
          [taskId, teamId, targetUserId, userId, taskScope.rows[0].group_id],
        )
      }
      if (
        assignment.rows[0].task_id === taskId &&
        !assigneeUserIds.includes(assignment.rows[0].project_team_leader_user_id)
      ) {
        await client.query('ROLLBACK')
        response.status(409).json({
          error: 'team_leader_responsibility_required',
          message: 'Team Leader phải tiếp tục chịu trách nhiệm trực tiếp với Task gốc. Hãy tạo công việc con để giao phần việc cho thành viên Team.',
        })
        return
      }
      await client.query(
        `INSERT INTO notifications (
           recipient_user_id, group_id, type, target_type, target_id, payload
         )
         SELECT target_id, $2, 'TASK_TEAM_ASSIGNED',
           'task', $1,
           jsonb_build_object(
             'title', 'Bạn được phân công Task',
             'message', 'Project Team Leader đã phân công bạn thực hiện Task.'
           )
         FROM unnest($3::uuid[]) AS target_id
         WHERE NOT EXISTS (
           SELECT 1 FROM notifications n
           WHERE n.recipient_user_id = target_id
             AND n.type = 'TASK_TEAM_ASSIGNED'
             AND n.target_type = 'task'
             AND n.target_id = $1
         )`,
        [taskId, teamId, assigneeUserIds],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         SELECT $1, $2, 'task_team_assignees_changed',
           'task', $3,
           jsonb_build_object(
             'project_id', $4::uuid::text,
             'team_id', $1::uuid::text,
             'assignee_user_ids', $5::jsonb
           )
         WHERE NOT EXISTS (
           SELECT 1 FROM activity_logs
           WHERE actor_user_id = $2
             AND event_type = 'task_team_assignees_changed'
             AND target_type = 'task'
             AND target_id = $3
             AND metadata->>'team_id' = $1::uuid::text
         )`,
        [teamId, userId, taskId, projectId, JSON.stringify(assigneeUserIds)],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({ assignees: assigneeUserIds })
  }))

  router.get('/:groupId/tasks/:taskId/comments', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const taskId = getPathParam(request.params.taskId)
    if (!userId || !groupId || !taskId) {
      response.status(400).json({ error: 'invalid_task', message: 'Công việc không hợp lệ.' })
      return
    }
    const task = await pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM tasks WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    if (!task.rows[0]) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    const access = task.rows[0].project_id
      ? await getProjectAccess(pool, task.rows[0].project_id, userId)
      : null
    if (!membership && !access) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền xem bình luận này.' })
      return
    }
    const comments = await pool.query(
      `SELECT c.id, c.body, c.created_at, c.edited_at, u.id AS author_id,
         u.display_name AS author_name, u.email AS author_email
       FROM task_comments c
       JOIN users u ON u.id = c.author_user_id
       WHERE c.task_id = $1 AND c.deleted_at IS NULL
       ORDER BY c.created_at ASC`,
      [taskId],
    )
    response.json({ comments: comments.rows })
  }))

  router.post('/:groupId/tasks/:taskId/comments', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    const taskId = getPathParam(request.params.taskId)
    const body = isRecord(request.body) ? request.body.body : undefined
    if (!userId || !groupId || !taskId || typeof body !== 'string' || !body.trim() || body.trim().length > 5000) {
      response.status(400).json({ error: 'invalid_comment', message: 'Bình luận phải từ 1 đến 5.000 ký tự.' })
      return
    }
    const task = await pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM tasks WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    if (!task.rows[0]) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    const membership = await getGroupMembership(pool, groupId, userId)
    const access = task.rows[0].project_id
      ? await getProjectAccess(pool, task.rows[0].project_id, userId)
      : null
    if (!membership && !access) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền bình luận trong project này.' })
      return
    }
    const result = await pool.query(
      `INSERT INTO task_comments (task_id, author_user_id, body)
       VALUES ($1, $2, $3)
       RETURNING id, task_id, author_user_id, body, created_at`,
      [taskId, userId, body.trim()],
    )
    await pool.query(
      `INSERT INTO activity_logs (
         group_id, actor_user_id, event_type, target_type, target_id, metadata
       )
       VALUES ($1, $2, 'task_commented', 'task', $3, '{}'::jsonb)`,
      [groupId, userId, taskId],
    )
    response.status(201).json({ comment: result.rows[0] })
  }))

  router.get('/:groupId/activity', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const groupId = getPathParam(request.params.groupId)
    if (!userId || !groupId) {
      response.status(400).json({ error: 'invalid_group_id', message: 'Nhóm không hợp lệ.' })
      return
    }
    const projectId = getSingleQueryValue(request.query.projectId)
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership && !projectId) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }
    if (projectId) {
      const access = await getProjectAccess(pool, projectId, userId)
      if (!access || (access.group_id !== groupId &&
        (!membership || !['owner', 'admin'].includes(membership.role)))) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền xem hoạt động project.' })
        return
      }
    }
    const result = await pool.query(
      `SELECT a.id, a.event_type, a.target_type, a.target_id, a.metadata,
         a.created_at, u.display_name AS actor_name
       FROM activity_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.group_id = $1
         AND ($2::uuid IS NULL OR a.target_id IN (
           SELECT id FROM tasks WHERE project_id = $2
           UNION ALL SELECT $2::uuid
         ))
       ORDER BY a.created_at DESC
       LIMIT 100`,
      [groupId, projectId ?? null],
    )
    response.json({ activities: result.rows })
  }))

  return router
}
