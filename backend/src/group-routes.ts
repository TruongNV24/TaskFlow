import { randomBytes, createHash } from 'node:crypto'
import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'
import { isValidTimestamp, taskTimeValidationError } from './task-time.js'
import { getNotificationHub, type NotificationEvent } from './notification-hub.js'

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
): Promise<{ group_id: string; role: ProjectRole } | null> {
  const result = await pool.query<{ group_id: string; role: ProjectRole }>(
    `SELECT pm.group_id, pm.role
     FROM project_memberships pm
     JOIN projects p ON p.id = pm.project_id
     WHERE pm.project_id = $1
       AND pm.user_id = $2
       AND pm.left_at IS NULL
       AND p.archived_at IS NULL
     LIMIT 1`,
    [projectId, userId],
  )

  return result.rows[0] ?? null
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
    const groupMembership = await getGroupMembership(pool, groupId, userId)
    if (!groupMembership || (access?.group_id !== groupId && !['owner', 'admin'].includes(groupMembership.role))) {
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
      task_total: number
      task_completed: number
      progress: number | null
    }>(
      `SELECT p.id, p.group_id, p.name, p.description, p.created_by_user_id,
         p.created_at, p.updated_at, p.archived_at, p.start_date, p.due_at,
         p.status, p.completed_at, COALESCE(pm.role, 'admin') AS role,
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
    if (
      access?.group_id !== groupId &&
      (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền cập nhật project.',
      })
      return
    }
    if (
      access?.group_id === groupId &&
      access.role !== 'admin' &&
      (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))
    ) {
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
    if (
      access?.group_id !== groupId &&
      (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))
    ) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền lưu trữ project.',
      })
      return
    }
    if (
      access?.group_id === groupId &&
      access.role !== 'admin' &&
      (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))
    ) {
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
    if (
      access?.group_id !== groupId &&
      (!groupMembership || !['owner', 'admin'].includes(groupMembership.role))
    ) {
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
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const projectId = getSingleQueryValue(request.query.projectId)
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
        (projectAccess?.group_id !== groupId && !['owner', 'admin'].includes(membership.role))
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
             'assigned_at', ta.assigned_at
           ) ORDER BY u.display_name)
           FROM task_assignees ta
           JOIN users u ON u.id = ta.user_id
           WHERE ta.task_id = t.id AND ta.unassigned_at IS NULL
         ), '[]'::json) AS assignees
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
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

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
    } = request.body
    const uniqueAssignees = [...new Set(assigneeUserIds ?? [])]
    let projectRole: ProjectRole | null = null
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
      const projectAccess = await getProjectAccess(pool, projectId, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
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
    if (!canManageTaskAssignments(membership.role, projectRole)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền tạo công việc trong phạm vi này.',
      })
      return
    }

    for (const assigneeUserId of uniqueAssignees) {
      if (!(await getGroupMembership(pool, groupId, assigneeUserId))) {
        response.status(400).json({
          error: 'invalid_assignee',
          message: 'Tất cả người được giao phải là thành viên đang hoạt động của nhóm.',
        })
        return
      }
      if (projectId) {
        const projectMember = await pool.query(
          `SELECT 1 FROM project_memberships
           WHERE group_id = $1 AND project_id = $2 AND user_id = $3 AND left_at IS NULL`,
          [groupId, projectId, assigneeUserId],
        )
        if (!projectMember.rows[0]) {
          response.status(400).json({
            error: 'invalid_assignee',
            message: 'Người được giao công việc thuộc project phải có quyền truy cập project.',
          })
          return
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

      for (const assigneeUserId of uniqueAssignees) {
        await client.query(
          `INSERT INTO task_assignees (
             task_id, group_id, user_id, assigned_by_user_id, assigned_at, status
           )
           VALUES ($1, $2, $3, $4, now(), 'assigned')`,
          [task.id, groupId, assigneeUserId, userId],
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
        createdNotifications = notificationResult.rows
      }
      await client.query('COMMIT')
      for (const notification of createdNotifications) {
        notificationHub.publishNotification(notification)
      }

      response.status(201).json({ task })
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
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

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
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      if (!projectRole && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền truy cập công việc thuộc project này.',
        })
        return
      }
    }

    if (!canManageTaskAssignments(membership.role, projectRole)) {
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
    if (!membership) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không thuộc nhóm này.',
      })
      return
    }

    const taskResult = await pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM tasks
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
    if (taskResult.rows[0].project_id) {
      const projectAccess = await getProjectAccess(pool, taskResult.rows[0].project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      if (!projectRole && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền truy cập công việc thuộc project này.',
        })
        return
      }
    }
    if (targetUserId !== userId && !canManageTaskAssignments(membership.role, projectRole)) {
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

    const result = await pool.query<{ task_id: string; user_id: string; status: AssignmentStatus }>(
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
      response.status(404).json({
        error: 'assignment_not_found',
        message: 'Phân công không tồn tại hoặc đã bị hủy.',
      })
      return
    }

    response.json({ assignment: result.rows[0] })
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
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }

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
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      if (!projectRole && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập công việc thuộc project.' })
        return
      }
    }
    if (!canManageTaskAssignments(membership.role, projectRole)) {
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
    for (const targetId of targetIds) {
      if (!(await getGroupMembership(pool, groupId, targetId))) {
        response.status(400).json({
          error: 'invalid_assignee',
          message: 'Người được giao phải là thành viên đang hoạt động của nhóm.',
        })
        return
      }
      if (task.project_id) {
        const projectMember = await pool.query(
          `SELECT 1 FROM project_memberships
           WHERE group_id = $1 AND project_id = $2 AND user_id = $3 AND left_at IS NULL`,
          [groupId, task.project_id, targetId],
        )
        if (!projectMember.rows[0]) {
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
      const activeResult = await client.query<{ user_id: string }>(
        `SELECT user_id FROM task_assignees
         WHERE task_id = $1 AND unassigned_at IS NULL`,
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
             WHERE task_id = $1 AND user_id = $2 AND unassigned_at IS NULL`,
            [taskId, active.user_id],
          )
        }
      }
      for (const targetId of targetIds) {
        if (newlyAssignedIds.includes(targetId)) {
          await client.query(
            `INSERT INTO task_assignees (
               task_id, group_id, user_id, assigned_by_user_id, assigned_at, status
             )
             VALUES ($1, $2, $3, $4, now(), 'assigned')`,
            [taskId, groupId, targetId, userId],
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
      const removedIds = activeResult.rows
        .map((row) => row.user_id)
        .filter((activeId) => !targetIds.includes(activeId))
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
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }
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
    if (task.project_id) {
      const projectAccess = await getProjectAccess(pool, task.project_id, userId)
      projectRole = projectAccess?.group_id === groupId ? projectAccess.role : null
      if (!projectRole && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập công việc thuộc project.' })
        return
      }
    }
    if (!canManageTaskAssignments(membership.role, projectRole)) {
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

  router.get('/:groupId/tasks/:taskId/comments', asyncRoute(async (request, response) => {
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
    const task = await pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM tasks WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
      [taskId, groupId],
    )
    if (!task.rows[0]) {
      response.status(404).json({ error: 'task_not_found', message: 'Công việc không tồn tại trong nhóm.' })
      return
    }
    if (task.rows[0].project_id) {
      const access = await getProjectAccess(pool, task.rows[0].project_id, userId)
      if (access?.group_id !== groupId && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền xem bình luận này.' })
        return
      }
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
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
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
    if (task.rows[0].project_id) {
      const access = await getProjectAccess(pool, task.rows[0].project_id, userId)
      if (access?.group_id !== groupId && !['owner', 'admin'].includes(membership.role)) {
        response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền bình luận trong project này.' })
        return
      }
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
    const membership = await getGroupMembership(pool, groupId, userId)
    if (!membership) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không thuộc nhóm này.' })
      return
    }
    const projectId = getSingleQueryValue(request.query.projectId)
    if (projectId) {
      const access = await getProjectAccess(pool, projectId, userId)
      if (access?.group_id !== groupId && !['owner', 'admin'].includes(membership.role)) {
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
