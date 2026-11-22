import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool, PoolClient } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'
import { getNotificationHub, type NotificationEvent } from './notification-hub.js'
import { resolveProjectAccess } from './authorization.js'

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invitationStatuses = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED'] as const
type InvitationStatus = (typeof invitationStatuses)[number]
type ProjectRole = 'admin' | 'member'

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

function pathParam(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value : value?.[0]
}

function validProjectInput(body: unknown): body is {
  name: string
  description?: string | null
  responsibility?: string | null
} {
  return isRecord(body) &&
    typeof body.name === 'string' &&
    body.name.trim().length > 0 &&
    body.name.trim().length <= 100 &&
    (!('description' in body) ||
      body.description === null ||
      (typeof body.description === 'string' && body.description.length <= 2000)) &&
    (!('responsibility' in body) ||
      body.responsibility === null ||
      (typeof body.responsibility === 'string' && body.responsibility.length <= 2000))
}

function validProjectTeamInput(body: unknown): body is {
  name: string
  description?: string | null
  responsibility?: string | null
  memberUserIds?: string[]
} {
  return validProjectInput(body) &&
    (!('memberUserIds' in body) ||
      (Array.isArray(body.memberUserIds) &&
        body.memberUserIds.length <= 100 &&
        body.memberUserIds.every((id) => typeof id === 'string' && uuidPattern.test(id)) &&
        new Set(body.memberUserIds).size === body.memberUserIds.length))
}

async function projectManagerContext(pool: Pool, projectId: string, userId: string) {
  const access = await resolveProjectAccess(pool, projectId, userId)
  if (!access?.isProjectManager) return null
  const project = await pool.query<{
    id: string
    name: string
    group_id: string | null
    owner_user_id: string | null
    archived_at: Date | string | null
  }>(
    `SELECT id, name, group_id, owner_user_id, archived_at
     FROM projects
     WHERE id = $1 AND archived_at IS NULL
     LIMIT 1`,
    [projectId],
  )
  return project.rows[0] ?? null
}

async function writeProjectActivity(
  client: PoolClient,
  project: { id: string; group_id: string | null; owner_user_id: string | null },
  actorId: string,
  eventType: string,
  targetType: string,
  targetId: string,
  metadata: Record<string, string>,
) {
  await client.query(
    `INSERT INTO activity_logs (
       scope_owner_user_id, group_id, actor_user_id,
       event_type, target_type, target_id, metadata
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      project.group_id ? null : project.owner_user_id,
      project.group_id,
      actorId,
      eventType,
      targetType,
      targetId,
      JSON.stringify(metadata),
    ],
  )
}

async function insertNotification(
  client: PoolClient,
  projectId: string,
  recipientId: string,
  targetId: string,
  type: string,
  title: string,
  message: string,
) {
  const result = await client.query<NotificationEvent>(
    `INSERT INTO notifications (
       recipient_user_id, group_id, type, target_type, target_id, payload
     )
     SELECT $2, p.group_id, $3, 'project_access_invitation', $4,
       jsonb_build_object('title', $5, 'message', $6, 'project_id', $1::text)
     FROM projects p
     WHERE p.id = $1
     RETURNING id, recipient_user_id, group_id, type, target_type,
       target_id, payload, read_at, created_at`,
    [projectId, recipientId, type, targetId, title, message],
  )
  return result.rows[0] ?? null
}

export function createProjectRouter(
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
  const notificationHub = getNotificationHub(pool)
  router.use(requireAuth)

  router.get('/invitations/received', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const status = typeof request.query.status === 'string' ? request.query.status : undefined
    if (status && !invitationStatuses.includes(status as InvitationStatus)) {
      response.status(400).json({ error: 'invalid_status', message: 'Trạng thái lời mời không hợp lệ.' })
      return
    }
    const result = await pool.query(
      `SELECT i.id, i.project_id, i.invited_by_user_id, i.role, i.status,
         i.expires_at, i.responded_at, i.cancelled_at, i.created_at,
         p.name AS project_name, p.group_id, inviter.display_name AS inviter_name
       FROM project_access_invitations i
       JOIN projects p ON p.id = i.project_id
       JOIN users inviter ON inviter.id = i.invited_by_user_id
       WHERE i.invitee_user_id = $1
         AND ($2::text IS NULL OR i.status = $2::text)
       ORDER BY i.created_at DESC`,
      [userId, status ?? null],
    )
    response.json({ invitations: result.rows })
  }))

  router.post('/invitations/:invitationId/accept', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const invitationId = pathParam(request.params.invitationId)
    if (!userId || !invitationId || !uuidPattern.test(invitationId)) {
      response.status(400).json({ error: 'invalid_invitation', message: 'Lời mời Project không hợp lệ.' })
      return
    }
    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    let project: { id: string; name: string; group_id: string | null; owner_user_id: string | null } | null = null
    try {
      await client.query('BEGIN')
      const invitation = await client.query<{
        id: string
        project_id: string
        invited_by_user_id: string
        role: ProjectRole
        status: InvitationStatus
        expires_at: Date | string
        project_name: string
        group_id: string | null
        owner_user_id: string | null
      }>(
        `SELECT i.id, i.project_id, i.invited_by_user_id, i.role,
           i.status, i.expires_at, p.name AS project_name,
           p.group_id, p.owner_user_id
         FROM project_access_invitations i
         JOIN projects p ON p.id = i.project_id
         WHERE i.id = $1 AND i.invitee_user_id = $2
           AND p.archived_at IS NULL
         FOR UPDATE OF i`,
        [invitationId, userId],
      )
      const row = invitation.rows[0]
      if (!row) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_found', message: 'Không tìm thấy lời mời Project.' })
        return
      }
      if (row.status !== 'PENDING' || new Date(row.expires_at).getTime() <= Date.now()) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invitation_not_pending', message: 'Lời mời không còn hiệu lực.' })
        return
      }
      const access = await client.query(
        `INSERT INTO project_access_memberships (project_id, user_id, role, joined_at, left_at)
         VALUES ($1, $2, $3, now(), NULL)
         ON CONFLICT (project_id, user_id) DO UPDATE
           SET role = EXCLUDED.role, joined_at = now(), left_at = NULL
           WHERE project_access_memberships.left_at IS NOT NULL
         RETURNING user_id`,
        [row.project_id, userId, row.role],
      )
      if (!access.rows[0]) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'project_access_exists', message: 'Bạn đã có quyền truy cập Project.' })
        return
      }
      const updated = await client.query(
        `UPDATE project_access_invitations
         SET status = 'ACCEPTED', responded_by_user_id = $3,
             responded_at = now(), updated_at = now()
         WHERE id = $1 AND project_id = $2 AND status = 'PENDING'
         RETURNING id, status`,
        [invitationId, row.project_id, userId],
      )
      if (!updated.rows[0]) throw new Error('Project invitation changed during acceptance.')
      project = {
        id: row.project_id,
        name: row.project_name,
        group_id: row.group_id,
        owner_user_id: row.owner_user_id,
      }
      notification = await insertNotification(
        client,
        row.project_id,
        row.invited_by_user_id,
        invitationId,
        'PROJECT_ACCESS_INVITATION_ACCEPTED',
        'Lời mời Project đã được chấp nhận',
        `Lời mời tham gia Project "${row.project_name}" đã được chấp nhận.`,
      )
      await writeProjectActivity(client, project, userId, 'project_access_invitation_accepted',
        'project_access_invitation', invitationId, { invitee_user_id: userId })
      await client.query('COMMIT')
      if (notification) notificationHub.publishNotification(notification)
      response.json({ invitation: updated.rows[0] })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.post('/invitations/:invitationId/reject', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const invitationId = pathParam(request.params.invitationId)
    if (!userId || !invitationId || !uuidPattern.test(invitationId)) {
      response.status(400).json({ error: 'invalid_invitation', message: 'Lời mời Project không hợp lệ.' })
      return
    }
    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    try {
      await client.query('BEGIN')
      const invitation = await client.query<{
        id: string
        project_id: string
        invited_by_user_id: string
        project_name: string
        group_id: string | null
        owner_user_id: string | null
      }>(
        `SELECT i.id, i.project_id, i.invited_by_user_id,
           p.name AS project_name, p.group_id, p.owner_user_id
         FROM project_access_invitations i
         JOIN projects p ON p.id = i.project_id
         WHERE i.id = $1 AND i.invitee_user_id = $2
           AND i.status = 'PENDING' AND i.expires_at > now()
         FOR UPDATE OF i`,
        [invitationId, userId],
      )
      const row = invitation.rows[0]
      if (!row) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_found', message: 'Lời mời không còn hiệu lực.' })
        return
      }
      const updated = await client.query(
        `UPDATE project_access_invitations
         SET status = 'REJECTED', responded_by_user_id = $2,
             responded_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'PENDING'
         RETURNING id, status`,
        [invitationId, userId],
      )
      notification = await insertNotification(
        client, row.project_id, row.invited_by_user_id, invitationId,
        'PROJECT_ACCESS_INVITATION_REJECTED', 'Lời mời Project đã bị từ chối',
        `Lời mời tham gia Project "${row.project_name}" đã bị từ chối.`,
      )
      await writeProjectActivity(client, {
        id: row.project_id, group_id: row.group_id, owner_user_id: row.owner_user_id,
      }, userId, 'project_access_invitation_rejected', 'project_access_invitation',
      invitationId, { invitee_user_id: userId })
      await client.query('COMMIT')
      if (notification) notificationHub.publishNotification(notification)
      response.json({ invitation: updated.rows[0] })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.get('/:projectId/teams/available', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    const search = typeof request.query.search === 'string' ? request.query.search.trim() : ''
    if (!userId || !projectId || !uuidPattern.test(projectId) || search.length < 1 || search.length > 100) {
      response.status(400).json({ error: 'invalid_search', message: 'Nhập tên Team để tìm.' })
      return
    }
    if (!(await projectManagerContext(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể tìm Team.' })
      return
    }
    const result = await pool.query(
      `SELECT g.id, g.name, g.description,
         creator.display_name AS owner_name,
         count(gm.user_id)::int AS member_count
       FROM groups g
       JOIN users creator ON creator.id = g.created_by_user_id
       LEFT JOIN group_memberships gm
         ON gm.group_id = g.id
        AND gm.left_at IS NULL
       WHERE g.archived_at IS NULL
         AND g.name ILIKE $2 ESCAPE '\\'
         AND NOT EXISTS (
           SELECT 1 FROM project_teams pt
           WHERE pt.project_id = $1 AND pt.team_id = g.id AND pt.left_at IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM project_team_invitations i
           WHERE i.project_id = $1 AND i.team_id = g.id AND i.status = 'PENDING'
         )
         GROUP BY g.id, g.name, g.description, creator.display_name
       ORDER BY
         CASE
           WHEN lower(g.name) = lower($3) THEN 0
           WHEN lower(g.name) LIKE $3 || '%' THEN 1
           ELSE 2
         END,
         g.name
       LIMIT 20`,
      [projectId, `%${search.replace(/[\\%_]/g, '\\$&')}%`, search.toLowerCase()],
    )
    response.json({ teams: result.rows })
  }))

  router.get('/:projectId/invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    if (!userId || !projectId || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }
    if (!(await projectManagerContext(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể xem lời mời.' })
      return
    }
    const result = await pool.query(
      `SELECT i.id, i.project_id, i.invitee_user_id, u.email,
         u.display_name, i.invited_by_user_id, i.role, i.status,
         i.expires_at, i.responded_at, i.cancelled_at, i.created_at
       FROM project_access_invitations i
       JOIN users u ON u.id = i.invitee_user_id
       WHERE i.project_id = $1
       ORDER BY i.created_at DESC`,
      [projectId],
    )
    response.json({ invitations: result.rows })
  }))

  router.post('/:projectId/invitations', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    const email = isRecord(request.body) && typeof request.body.email === 'string'
      ? request.body.email.trim()
      : ''
    const roleValue = isRecord(request.body) ? request.body.role : undefined
    const role: ProjectRole = roleValue === 'admin' ? 'admin' : 'member'
    if (!userId || !projectId || !uuidPattern.test(projectId) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      (roleValue !== undefined && roleValue !== 'admin' && roleValue !== 'member')) {
      response.status(400).json({ error: 'invalid_invitation', message: 'Thông tin lời mời Project không hợp lệ.' })
      return
    }
    const project = await projectManagerContext(pool, projectId, userId)
    if (!project) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể mời cá nhân.' })
      return
    }
    const invitee = await pool.query<{ id: string; email: string }>(
      `SELECT id, email FROM users
       WHERE lower(email) = lower($1) AND deleted_at IS NULL
       LIMIT 1`,
      [email],
    )
    const target = invitee.rows[0]
    if (!target) {
      response.status(404).json({ error: 'user_not_found', message: 'Không tìm thấy tài khoản có email này.' })
      return
    }
    if (target.id === userId || await resolveProjectAccess(pool, projectId, target.id)) {
      response.status(409).json({ error: 'project_access_exists', message: 'Người dùng đã có quyền truy cập Project.' })
      return
    }

    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    try {
      await client.query('BEGIN')
      const insertion = await client.query(
        `INSERT INTO project_access_invitations (
           project_id, invitee_user_id, invited_by_user_id, role
         )
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (project_id, invitee_user_id)
           WHERE status = 'PENDING'
         DO NOTHING
         RETURNING id, project_id, invitee_user_id, invited_by_user_id,
           role, status, expires_at, created_at`,
        [projectId, target.id, userId, role],
      )
      const invitation = insertion.rows[0]
      if (!invitation) {
        await client.query('ROLLBACK')
        response.status(409).json({ error: 'invitation_pending', message: 'Lời mời Project này đang chờ phản hồi.' })
        return
      }
      notification = await insertNotification(
        client,
        projectId,
        target.id,
        invitation.id,
        'PROJECT_ACCESS_INVITATION',
        'Lời mời tham gia Project',
        `Bạn được mời tham gia Project "${project.name}".`,
      )
      await writeProjectActivity(
        client, project, userId, 'project_access_invitation_created',
        'project_access_invitation', invitation.id, { invitee_user_id: target.id },
      )
      await client.query('COMMIT')
      if (notification) notificationHub.publishNotification(notification)
      response.status(201).json({ invitation })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.post('/:projectId/invitations/:invitationId/cancel', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    const invitationId = pathParam(request.params.invitationId)
    if (!userId || !projectId || !invitationId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(invitationId)) {
      response.status(400).json({ error: 'invalid_invitation', message: 'Lời mời Project không hợp lệ.' })
      return
    }
    if (!(await projectManagerContext(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể hủy lời mời.' })
      return
    }
    const client = await pool.connect()
    let notification: NotificationEvent | null = null
    try {
      await client.query('BEGIN')
      const invitation = await client.query<{
        id: string
        invitee_user_id: string
        project_name: string
        group_id: string | null
        owner_user_id: string | null
      }>(
        `SELECT i.id, i.invitee_user_id, p.name AS project_name,
           p.group_id, p.owner_user_id
         FROM project_access_invitations i
         JOIN projects p ON p.id = i.project_id
         WHERE i.id = $1 AND i.project_id = $2 AND i.status = 'PENDING'
         FOR UPDATE OF i`,
        [invitationId, projectId],
      )
      const row = invitation.rows[0]
      if (!row) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_pending', message: 'Lời mời không còn ở trạng thái chờ.' })
        return
      }
      const result = await client.query(
        `UPDATE project_access_invitations
         SET status = 'CANCELLED', cancelled_by_user_id = $3,
             cancelled_at = now(), updated_at = now()
         WHERE id = $1 AND project_id = $2 AND status = 'PENDING'
         RETURNING id, status`,
        [invitationId, projectId, userId],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'invitation_not_pending', message: 'Lời mời không còn ở trạng thái chờ.' })
        return
      }
      const notificationResult = await client.query<NotificationEvent>(
        `INSERT INTO notifications (
           recipient_user_id, group_id, type, target_type, target_id, payload
         )
         SELECT $2, p.group_id, 'PROJECT_ACCESS_INVITATION_CANCELLED',
           'project_access_invitation', $1,
           jsonb_build_object('title', 'Lời mời Project đã bị hủy',
             'message', 'Lời mời tham gia Project đã bị hủy.',
             'project_id', p.id::text)
         FROM projects p
         WHERE p.id = $3
         RETURNING id, recipient_user_id, group_id, type, target_type,
           target_id, payload, read_at, created_at`,
        [invitationId, row.invitee_user_id, projectId],
      )
      notification = notificationResult.rows[0] ?? null
      await writeProjectActivity(client, {
        id: projectId, group_id: row.group_id, owner_user_id: row.owner_user_id,
      }, userId, 'project_access_invitation_cancelled', 'project_access_invitation',
      invitationId, { invitee_user_id: row.invitee_user_id })
      await client.query('COMMIT')
      if (notification) notificationHub.publishNotification(notification)
      response.json({ invitation: result.rows[0] })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  router.get('/:projectId/members', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    if (!userId || !projectId || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }
    if (!(await resolveProjectAccess(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Bạn không có quyền truy cập Project.' })
      return
    }
    const result = await pool.query(
      `SELECT pam.user_id AS id, u.email, u.display_name, pam.role,
         pam.joined_at, pam.left_at,
         (p.project_manager_user_id = pam.user_id) AS is_project_manager,
         EXISTS (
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
         ) AS is_active_project_team_member
       FROM project_access_memberships pam
       JOIN users u ON u.id = pam.user_id
       JOIN projects p ON p.id = pam.project_id
       WHERE pam.project_id = $1
         AND ($2::boolean OR pam.left_at IS NULL)
       ORDER BY (p.project_manager_user_id = pam.user_id) DESC, pam.joined_at`,
      [projectId, request.query.includeInactive === 'true'],
    )
    response.json({ members: result.rows })
  }))

  router.patch('/:projectId/members/:memberId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    const memberId = pathParam(request.params.memberId)
    const role = isRecord(request.body) ? request.body.role : undefined
    if (!userId || !projectId || !memberId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(memberId) ||
      (role !== 'admin' && role !== 'member')) {
      response.status(400).json({ error: 'invalid_project_member', message: 'Vai trò thành viên Project không hợp lệ.' })
      return
    }
    if (!(await projectManagerContext(pool, projectId, userId))) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể đổi vai trò.' })
      return
    }
    const manager = await pool.query<{ project_manager_user_id: string }>(
      'SELECT project_manager_user_id FROM projects WHERE id = $1',
      [projectId],
    )
    if (manager.rows[0]?.project_manager_user_id === memberId && role !== 'admin') {
      response.status(409).json({ error: 'manager_role_required', message: 'Project Manager phải giữ quyền Project Admin.' })
      return
    }
    const result = await pool.query(
      `UPDATE project_access_memberships
       SET role = $3
       WHERE project_id = $1 AND user_id = $2 AND left_at IS NULL
       RETURNING project_id, user_id, role, joined_at`,
      [projectId, memberId, role],
    )
    if (!result.rows[0]) {
      response.status(404).json({ error: 'project_member_not_found', message: 'Không tìm thấy Project Member đang hoạt động.' })
      return
    }
    response.json({ member: result.rows[0] })
  }))

  router.delete('/:projectId/members/:memberId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    const memberId = pathParam(request.params.memberId)
    if (!userId || !projectId || !memberId ||
      !uuidPattern.test(projectId) || !uuidPattern.test(memberId)) {
      response.status(400).json({ error: 'invalid_project_member', message: 'Project Member không hợp lệ.' })
      return
    }
    const project = await projectManagerContext(pool, projectId, userId)
    if (!project) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể gỡ Project Member.' })
      return
    }
    if (memberId === userId) {
      response.status(409).json({ error: 'manager_cannot_leave', message: 'Project Manager không thể tự gỡ quyền truy cập.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(
        `UPDATE project_access_memberships
         SET left_at = now()
         WHERE project_id = $1 AND user_id = $2 AND left_at IS NULL
           AND user_id <> (
             SELECT project_manager_user_id FROM projects WHERE id = $1
           )
         RETURNING user_id`,
        [projectId, memberId],
      )
      if (!result.rows[0]) {
        await client.query('ROLLBACK')
        response.status(404).json({ error: 'project_member_not_found', message: 'Không tìm thấy Project Member đang hoạt động.' })
        return
      }
      await writeProjectActivity(client, project, userId, 'project_access_member_removed',
        'project_access_membership', memberId, { user_id: memberId })
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.status(204).end()
  }))

  router.get('/:projectId', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    if (!userId || !projectId || !uuidPattern.test(projectId)) {
      response.status(400).json({ error: 'invalid_project', message: 'Project không hợp lệ.' })
      return
    }
    const access = await resolveProjectAccess(pool, projectId, userId)
    if (!access) {
      response.status(404).json({ error: 'project_not_found', message: 'Không tìm thấy Project hoặc bạn không có quyền truy cập.' })
      return
    }
    const result = await pool.query(
      `SELECT p.id, p.group_id, p.owner_user_id, p.name, p.description,
         p.start_date, p.due_at, p.status, p.completed_at,
         p.created_at, p.updated_at, p.archived_at,
         p.project_manager_user_id,
         ($2::text) AS access_role,
         (p.project_manager_user_id = $3) AS is_project_manager,
         CASE WHEN p.group_id IS NULL THEN 'personal' ELSE 'collaborative' END AS project_type,
         counts.task_total, counts.task_completed,
         CASE WHEN counts.task_total = 0 THEN NULL
           ELSE round(counts.task_completed::numeric * 100 / counts.task_total)::integer
         END AS progress
       FROM projects p
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS task_total,
           count(*) FILTER (WHERE t.status = 'done')::integer AS task_completed
         FROM tasks t
         WHERE t.project_id = p.id AND t.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = t.id AND child.archived_at IS NULL
           )
       ) counts
       WHERE p.id = $1 AND p.archived_at IS NULL`,
      [projectId, access.role, userId],
    )
    response.json({ project: result.rows[0] })
  }))

  router.get('/', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const archived = request.query.archived === 'true'
    if (request.query.archived !== undefined &&
      request.query.archived !== 'true' && request.query.archived !== 'false') {
      response.status(400).json({ error: 'invalid_query', message: 'Bộ lọc lưu trữ không hợp lệ.' })
      return
    }
    const search = typeof request.query.search === 'string' ? request.query.search.trim() : ''
    const result = await pool.query(
      `SELECT DISTINCT ON (p.id)
         p.id, p.group_id, p.owner_user_id, p.name, p.description,
         p.status, p.start_date, p.due_at, p.archived_at,
         p.created_at, p.updated_at,
         CASE WHEN p.group_id IS NULL THEN 'personal' ELSE 'collaborative' END AS project_type,
         CASE WHEN p.project_manager_user_id = $1 THEN 'admin'
           ELSE COALESCE(pam.role, pm.role, 'member') END AS role,
         (p.project_manager_user_id = $1) AS is_project_manager,
         counts.task_total, counts.task_completed,
         CASE WHEN counts.task_total = 0 THEN NULL
           ELSE round(counts.task_completed::numeric * 100 / counts.task_total)::integer
         END AS progress
       FROM projects p
       LEFT JOIN project_access_memberships pam
         ON pam.project_id = p.id AND pam.user_id = $1 AND pam.left_at IS NULL
       LEFT JOIN project_memberships pm
         ON pm.project_id = p.id AND pm.user_id = $1 AND pm.left_at IS NULL
       CROSS JOIN LATERAL (
         SELECT count(*)::integer AS task_total,
           count(*) FILTER (WHERE t.status = 'done')::integer AS task_completed
         FROM tasks t
         WHERE t.project_id = p.id AND t.archived_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM tasks child
             WHERE child.parent_task_id = t.id AND child.archived_at IS NULL
           )
       ) counts
       WHERE (($2::boolean AND p.archived_at IS NOT NULL)
          OR (NOT $2::boolean AND p.archived_at IS NULL))
         AND ($3::text = '' OR p.name ILIKE '%' || $3 || '%')
         AND (pam.user_id IS NOT NULL OR pm.user_id IS NOT NULL
           OR p.project_manager_user_id = $1)
       ORDER BY p.id, (pam.user_id IS NOT NULL) DESC, p.updated_at DESC`,
      [userId, archived, search],
    )
    response.json({ projects: result.rows })
  }))

  router.post('/:projectId/teams', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const projectId = pathParam(request.params.projectId)
    if (!userId || !projectId || !uuidPattern.test(projectId) || !validProjectTeamInput(request.body)) {
      response.status(400).json({ error: 'invalid_project_team', message: 'Thông tin Team không hợp lệ.' })
      return
    }
    const project = await projectManagerContext(pool, projectId, userId)
    if (!project) {
      response.status(403).json({ error: 'forbidden', message: 'Chỉ Project Manager mới có thể tạo Team trong Project.' })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const memberUserIds = request.body.memberUserIds ?? []
      if (memberUserIds.includes(userId)) {
        await client.query('ROLLBACK')
        response.status(400).json({ error: 'invalid_team_members', message: 'Project Manager đã là Team Leader, không cần thêm lại.' })
        return
      }
      if (memberUserIds.length > 0) {
        const accessibleMembers = await client.query<{ user_id: string }>(
          `SELECT user_id
           FROM project_access_memberships
           WHERE project_id = $1 AND user_id = ANY($2::uuid[]) AND left_at IS NULL
           FOR SHARE`,
          [projectId, memberUserIds],
        )
        if (accessibleMembers.rows.length !== memberUserIds.length) {
          await client.query('ROLLBACK')
          response.status(403).json({ error: 'invalid_team_members', message: 'Chỉ có thể thêm Project Member đang hoạt động vào Team.' })
          return
        }
      }
      const group = await client.query<{ id: string; name: string; description: string | null }>(
        `INSERT INTO groups (name, description, created_by_user_id)
         VALUES ($1, $2, $3)
         RETURNING id, name, description`,
        [request.body.name.trim(), request.body.description?.trim() || null, userId],
      )
      const team = group.rows[0]
      if (!team) throw new Error('Team creation did not return a row.')
      await client.query(
        `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
         VALUES ($1, $2, 'owner', now())`,
        [team.id, userId],
      )
      await client.query(
        `INSERT INTO group_memberships (group_id, user_id, role, joined_at)
         SELECT $1, members.user_id, 'member', now()
         FROM unnest($2::uuid[]) AS members(user_id)`,
        [team.id, memberUserIds],
      )
      const invitation = await client.query<{ id: string }>(
        `INSERT INTO project_team_invitations (
           project_id, team_id, invited_by_user_id, status, expires_at
         )
         VALUES ($1, $2, $3, 'PENDING', now() + interval '7 days')
         RETURNING id`,
        [projectId, team.id, userId],
      )
      const invitationId = invitation.rows[0]?.id
      if (!invitationId) throw new Error('Team invitation insert did not return a row.')
      await client.query(
        `UPDATE project_team_invitations
         SET status = 'ACCEPTED', responded_by_user_id = $2,
             responded_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'PENDING'`,
        [invitationId, userId],
      )
      await client.query(
        `UPDATE project_teams
         SET responsibility = $3, updated_at = now()
         WHERE project_id = $1 AND team_id = $2`,
        [projectId, team.id, request.body.responsibility?.trim() ?? ''],
      )
      await client.query(
        `INSERT INTO activity_logs (
           group_id, actor_user_id, event_type, target_type, target_id, metadata
         )
         VALUES ($1, $2, 'project_team_created',
           'project_team', $1,
           jsonb_build_object('project_id', $3::text, 'team_id', $1::text))`,
        [team.id, userId, projectId],
      )
      await client.query('COMMIT')
      response.status(201).json({
        team: {
          project_id: projectId,
          team_id: team.id,
          team_name: team.name,
          responsibility: request.body.responsibility?.trim() ?? '',
          project_team_leader_user_id: null,
        },
      })
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }))

  return router
}
