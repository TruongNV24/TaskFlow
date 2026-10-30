import { randomBytes, createHash } from 'node:crypto'
import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

const groupRoles = ['owner', 'admin', 'member'] as const
const projectRoles = ['admin', 'member'] as const
const taskAssignmentStatuses = ['assigned', 'in_progress', 'completed', 'blocked'] as const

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
     WHERE pm.project_id = $1
       AND pm.user_id = $2
       AND pm.left_at IS NULL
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

function isValidProjectInput(body: unknown): body is { name: string; description?: string | null } {
  return isValidGroupInput(body)
}

function isValidTaskInput(body: unknown): body is {
  title: string
  description?: string | null
  status?: 'todo' | 'in_progress' | 'done' | 'cancelled'
  priority?: 'low' | 'medium' | 'high' | 'urgent'
  dueAt?: string | null
  projectId?: string | null
  assigneeUserIds?: string[]
} {
  if (!isRecord(body)) {
    return false
  }

  if (typeof body.title !== 'string' || body.title.trim().length === 0 || body.title.trim().length > 200) {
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
    'dueAt' in body &&
    body.dueAt !== null &&
    typeof body.dueAt !== 'string'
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

function isValidAssignmentStatus(value: unknown): value is AssignmentStatus {
  return typeof value === 'string' && taskAssignmentStatuses.includes(value as AssignmentStatus)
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
) {
  const router = Router()
  const requireAuth = createRequireAuth(authService, cookieOptions)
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
      created_at: string
      expires_at: string
      accepted_at: string | null
      revoked_at: string | null
    }>(
      `SELECT id, email, role, created_at, expires_at, accepted_at, revoked_at
       FROM group_invitations
       WHERE group_id = $1
         AND accepted_at IS NULL
         AND revoked_at IS NULL
       ORDER BY created_at DESC`,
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

    const token = randomBytes(32).toString('base64url')
    const tokenHash = createHash('sha256').update(token).digest()
    const result = await pool.query<{ id: string; email: string; role: GroupRole; expires_at: string }>(
      `INSERT INTO group_invitations (group_id, invited_by_user_id, email, role, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '7 days')
       RETURNING id, email, role, expires_at`,
      [groupId, userId, email.trim().toLowerCase(), role, tokenHash],
    )

    response.status(201).json({
      invitation: result.rows[0],
      inviteToken: token,
      inviteUrl: `http://localhost:5173/invite/group?token=${encodeURIComponent(token)}`,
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

    const tokenHash = createHash('sha256').update(token).digest()
    const invitationResult = await pool.query<{
      id: string
      group_id: string
      email: string
      role: GroupRole
    }>(
      `SELECT id, group_id, email, role
       FROM group_invitations
       WHERE token_hash = $1
         AND accepted_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > now()
       LIMIT 1`,
      [tokenHash],
    )

    const invitation = invitationResult.rows[0]
    if (!invitation) {
      response.status(400).json({
        error: 'invalid_invitation',
        message: 'Lời mời không hợp lệ hoặc đã hết hạn.',
      })
      return
    }

    const currentUserEmail = await getUserEmailById(pool, userId)
    if (invitation.email.toLowerCase() !== currentUserEmail?.toLowerCase()) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Lời mời chỉ được chấp nhận bởi người dùng được mời.',
      })
      return
    }

    const existing = await getGroupMembership(pool, invitation.group_id, userId)
    if (existing) {
      response.status(409).json({
        error: 'already_member',
        message: 'Bạn đã là thành viên của nhóm.',
      })
      return
    }

    await pool.query(
      `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (group_id, user_id) DO UPDATE SET role = EXCLUDED.role, left_at = NULL`,
      [invitation.group_id, userId, invitation.role],
    )

    await pool.query(
      `UPDATE group_invitations
       SET accepted_at = now()
       WHERE id = $1`,
      [invitation.id],
    )

    response.json({
      message: 'Lời mời đã được chấp nhận.',
      groupId: invitation.group_id,
      role: invitation.role,
    })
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

    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      created_by_user_id: string
      created_at: string
      updated_at: string
      archived_at: string | null
    }>(
      `SELECT p.id, p.name, p.description, p.created_by_user_id, p.created_at, p.updated_at, p.archived_at
       FROM projects p
       WHERE p.group_id = $1
         AND p.archived_at IS NULL
       ORDER BY p.updated_at DESC`,
      [groupId],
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

    const { name, description } = request.body
    const result = await pool.query<{
      id: string
      name: string
      description: string | null
      group_id: string
    }>(
      `INSERT INTO projects (group_id, name, description, created_by_user_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, group_id, name, description`,
      [groupId, name.trim(), description ? description.trim() : null, userId],
    )

    const project = result.rows[0]
    await pool.query(
      `INSERT INTO project_memberships (group_id, project_id, user_id, role, joined_at)
       VALUES ($1, $2, $3, 'admin', now())`,
      [groupId, project.id, userId],
    )

    response.status(201).json({ project })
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

    const projectId = getPathParam(request.params.projectId)
    if (!projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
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
      role: ProjectRole
    }>(
      `SELECT p.id, p.group_id, p.name, p.description, p.created_by_user_id, p.created_at, p.updated_at, p.archived_at, pm.role
       FROM projects p
       JOIN project_memberships pm ON pm.project_id = p.id AND pm.user_id = $2
       WHERE p.id = $1 AND p.archived_at IS NULL AND pm.left_at IS NULL
       LIMIT 1`,
      [projectId, userId],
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

    const projectId = getPathParam(request.params.projectId)
    if (!projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const access = await getProjectAccess(pool, projectId, userId)
    if (!access || !['admin'].includes(access.role)) {
      const groupMembership = await getGroupMembership(pool, access?.group_id ?? getPathParam(request.params.groupId) ?? '', userId)
      if (!groupMembership || !['owner', 'admin'].includes(groupMembership.role)) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền cập nhật project.',
        })
        return
      }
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
    }>(
      `UPDATE projects
       SET ${updates.join(', ')}
       WHERE id = $1
         AND archived_at IS NULL
       RETURNING id, name, description`,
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

    const projectId = getPathParam(request.params.projectId)
    if (!projectId) {
      response.status(400).json({
        error: 'invalid_project_id',
        message: 'Missing project identifier.',
      })
      return
    }
    const access = await getProjectAccess(pool, projectId, userId)
    if (!access || !['admin'].includes(access.role)) {
      const groupMembership = await getGroupMembership(pool, access?.group_id ?? getPathParam(request.params.groupId) ?? '', userId)
      if (!groupMembership || !['owner', 'admin'].includes(groupMembership.role)) {
        response.status(403).json({
          error: 'forbidden',
          message: 'Bạn không có quyền lưu trữ project.',
        })
        return
      }
    }

    const result = await pool.query(
      `UPDATE projects
       SET archived_at = now(), updated_at = now()
       WHERE id = $1
         AND archived_at IS NULL
       RETURNING id`,
      [projectId],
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

    const result = await pool.query<{
      id: string
      title: string
      description: string | null
      status: string
      priority: string
      due_at: string | null
      created_by_user_id: string
      project_id: string | null
      created_at: string
      updated_at: string
      assignee_count: string
    }>(
      `SELECT t.id, t.title, t.description, t.status, t.priority, t.due_at, t.created_by_user_id, t.project_id, t.created_at, t.updated_at,
         COALESCE((SELECT count(*) FROM task_assignees ta WHERE ta.task_id = t.id AND ta.unassigned_at IS NULL), 0) AS assignee_count
       FROM tasks t
       WHERE t.group_id = $1
         AND t.archived_at IS NULL
       ORDER BY t.updated_at DESC`,
      [groupId],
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
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Bạn không có quyền tạo công việc nhóm.',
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

    const { title, description, status, priority, dueAt, projectId, assigneeUserIds } = request.body
    const taskResult = await pool.query<{ id: string; title: string; status: string; priority: string; due_at: string | null }>(
      `INSERT INTO tasks (
         title, description, status, priority, due_at, created_by_user_id, group_id, project_id, owner_user_id
       )
       VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, NULL)
       RETURNING id, title, status, priority, due_at`,
      [title.trim(), description ? description.trim() : null, status ?? 'todo', priority ?? 'medium', dueAt ?? null, userId, groupId, projectId ?? null],
    )

    const task = taskResult.rows[0]
    const assignees = Array.from(new Set(assigneeUserIds ?? []))
    for (const assigneeUserId of assignees) {
      const isMember = await getGroupMembership(pool, groupId, assigneeUserId)
      if (!isMember) {
        continue
      }

      await pool.query(
        `INSERT INTO task_assignees (task_id, group_id, user_id, assigned_by_user_id, assigned_at, status)
         VALUES ($1, $2, $3, $4, now(), 'assigned')
         ON CONFLICT (task_id, user_id)
         WHERE unassigned_at IS NULL
         DO UPDATE SET status = 'assigned', assigned_by_user_id = EXCLUDED.assigned_by_user_id, assigned_at = now()`,
        [task.id, groupId, assigneeUserId, userId],
      )
    }

    response.status(201).json({ task })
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

    const taskResult = await pool.query<{ id: string; title: string; status: string; priority: string; due_at: string | null; group_id: string }>(
      `SELECT id, title, status, priority, due_at, group_id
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

    if (request.body && typeof request.body === 'object' && 'status' in request.body && request.body.status === 'done') {
      const assigneeResult = await pool.query<{ status: string }>(
        `SELECT status
         FROM task_assignees
         WHERE task_id = $1
           AND unassigned_at IS NULL`,
        [taskId],
      )
      if (assigneeResult.rows.some((item) => item.status !== 'completed')) {
        response.status(400).json({
          error: 'task_not_ready',
          message: 'Chỉ hoàn thành công việc khi tất cả người được giao đã hoàn thành.',
        })
        return
      }
    }

    const payload = request.body as Record<string, unknown> | undefined
    const updateFields: string[] = []
    const values: Array<string | number | null> = [taskId]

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
    if (typeof payload?.status === 'string') {
      updateFields.push(`status = $${values.length + 1}`)
      values.push(payload.status)
      if (payload.status === 'done') {
        updateFields.push(`completed_at = now()`)
      }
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
    const updateResult = await pool.query<{ id: string; title: string; status: string; priority: string; due_at: string | null }>(
      `UPDATE tasks
       SET ${updateFields.join(', ')}
       WHERE id = $1
         AND group_id = $2
         AND archived_at IS NULL
       RETURNING id, title, status, priority, due_at`,
      [...values, groupId],
    )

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
    if (!membership || !['owner', 'admin'].includes(membership.role)) {
      response.status(403).json({
        error: 'forbidden',
        message: 'Chỉ owner/admin mới cập nhật trạng thái phân công.',
      })
      return
    }

    const payload = request.body as Record<string, unknown> | undefined
    const status = getSingleQueryValue(payload?.status)
    if (!status || !isValidAssignmentStatus(status)) {
      response.status(400).json({
        error: 'invalid_assignment_status',
        message: 'Trạng thái người được giao không hợp lệ.',
      })
      return
    }

    const result = await pool.query<{ task_id: string; user_id: string; status: AssignmentStatus }>(
      `UPDATE task_assignees
       SET status = $4,
           completed_at = CASE WHEN $4 = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END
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

    const remaining = await pool.query<{ status: string }>(
      `SELECT status
       FROM task_assignees
       WHERE task_id = $1
         AND unassigned_at IS NULL`,
      [taskId],
    )
    if (remaining.rows.length > 0 && remaining.rows.every((item) => item.status === 'completed')) {
      await pool.query(
        `UPDATE tasks
         SET status = 'done', completed_at = COALESCE(completed_at, now()), updated_at = now()
         WHERE id = $1 AND group_id = $2 AND archived_at IS NULL`,
        [taskId, groupId],
      )
    }

    response.json({ assignment: result.rows[0] })
  }))

  return router
}
