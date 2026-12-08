import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'
import { getNotificationHub } from './notification-hub.js'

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

function isUuid(value: string | undefined): value is string {
  return Boolean(
    value &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      ),
  )
}

function isSafePushEndpoint(value: string): boolean {
  if (value.length > 2048) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const hostname = url.hostname.toLowerCase()
    if (
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname.endsWith('.localhost') ||
      /^10(?:\.\d{1,3}){3}$/.test(hostname) ||
      /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
      /^169\.254(?:\.\d{1,3}){2}$/.test(hostname) ||
      /^192\.168(?:\.\d{1,3}){2}$/.test(hostname) ||
      /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(hostname)
    ) return false
    return true
  } catch {
    return false
  }
}

export function createNotificationRouter(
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
  router.use(createRequireAuth(authService, cookieOptions))
  const hub = getNotificationHub(pool)

  router.get('/push/vapid-public-key', asyncRoute(async (_request, response) => {
    if (!hub.isPushConfigured() || !hub.getPublicKey()) {
      response.status(503).json({
        error: 'push_unavailable',
        message: 'Thông báo đẩy chưa được cấu hình trên máy chủ.',
      })
      return
    }
    response.json({ publicKey: hub.getPublicKey() })
  }))

  router.get('/push/status', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) return
    const result = await pool.query<{ subscription_count: number }>(
      `SELECT count(*)::int AS subscription_count
       FROM push_subscriptions
       WHERE user_id = $1`,
      [userId],
    )
    response.json({
      supportedByServer: hub.isPushConfigured(),
      subscriptionCount: result.rows[0]?.subscription_count ?? 0,
      enabled:
        hub.isPushConfigured() && (result.rows[0]?.subscription_count ?? 0) > 0,
    })
  }))

  router.post('/push/subscriptions', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) return
    if (!hub.isPushConfigured()) {
      response.status(503).json({
        error: 'push_unavailable',
        message: 'Thông báo đẩy chưa được cấu hình trên máy chủ.',
      })
      return
    }
    const subscription = request.body?.subscription ?? request.body
    const endpoint =
      typeof subscription?.endpoint === 'string' ? subscription.endpoint : ''
    const p256dh =
      typeof subscription?.keys?.p256dh === 'string'
        ? subscription.keys.p256dh
        : ''
    const auth =
      typeof subscription?.keys?.auth === 'string'
        ? subscription.keys.auth
        : ''
    if (!endpoint || !p256dh || !auth || !isSafePushEndpoint(endpoint)) {
      response.status(400).json({
        error: 'invalid_subscription',
        message: 'Đăng ký thông báo đẩy không hợp lệ.',
      })
      return
    }
    await pool.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (endpoint)
       DO UPDATE SET
         user_id = EXCLUDED.user_id,
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         updated_at = now()`,
      [userId, endpoint, p256dh, auth],
    )
    response.status(201).json({ subscribed: true })
  }))

  router.delete('/push/subscriptions', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) return
    const endpoint = typeof request.body?.endpoint === 'string'
      ? request.body.endpoint
      : ''
    if (!endpoint) {
      await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1',
        [userId],
      )
    } else {
      await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
        [userId, endpoint],
      )
    }
    response.status(204).end()
  }))

  router.get('/stream', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) return
    response.status(200)
    response.setHeader('Content-Type', 'text/event-stream')
    response.setHeader('Cache-Control', 'no-cache, no-transform')
    response.setHeader('Connection', 'keep-alive')
    response.flushHeaders()
    response.write(`data: ${JSON.stringify({ event: 'connected' })}\n\n`)
    const remove = hub.addClient(userId, response)
    request.on('close', remove)
  }))

  router.get('/', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const [notifications, unread] = await Promise.all([
      pool.query<{
        id: string
        type: string
        group_id: string | null
        target_type: string | null
        target_id: string | null
        payload: Record<string, unknown>
        title: string
        body: string
        read_at: string | null
        processed_at: string | null
        created_at: string
        invitation_id: string | null
        invitation_status: 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'REVOKED' | 'EXPIRED' | null
        group_name: string | null
        inviter_name: string | null
        invitation_role: 'admin' | 'member' | null
        invitation_email: string | null
        invitation_expires_at: string | null
      }>(
        `SELECT n.id, n.type, n.group_id, n.target_type, n.target_id,
           n.payload, n.read_at, n.processed_at, n.created_at,
           n.invitation_id,
           COALESCE(n.payload->>'title', 'Thông báo TaskFlow') AS title,
           COALESCE(n.payload->>'message', '') AS body,
           gi.email AS invitation_email,
           gi.role AS invitation_role,
           COALESCE(gi.expires_at, pti.expires_at) AS invitation_expires_at,
           COALESCE(g.name, team_group.name, pti_project.name) AS group_name,
           inviter.display_name AS inviter_name,
           CASE
             WHEN pti.id IS NOT NULL AND pti.status = 'PENDING' THEN 'PENDING'
             WHEN pti.id IS NOT NULL AND pti.status = 'ACCEPTED' THEN 'ACCEPTED'
             WHEN pti.id IS NOT NULL AND pti.status = 'REJECTED' THEN 'DECLINED'
             WHEN pti.id IS NOT NULL AND pti.status = 'CANCELLED' THEN 'REVOKED'
             WHEN pti.id IS NOT NULL AND pti.expires_at <= now() THEN 'EXPIRED'
             WHEN gi.id IS NULL THEN NULL
             WHEN gi.accepted_at IS NOT NULL THEN 'ACCEPTED'
             WHEN gi.declined_at IS NOT NULL THEN 'DECLINED'
             WHEN gi.revoked_at IS NOT NULL THEN 'REVOKED'
             WHEN gi.expires_at <= now() OR g.archived_at IS NOT NULL THEN 'EXPIRED'
             ELSE 'PENDING'
           END AS invitation_status
         FROM notifications n
         LEFT JOIN group_invitations gi ON gi.id = n.invitation_id
         LEFT JOIN groups g ON g.id = gi.group_id
         LEFT JOIN project_team_invitations pti
           ON n.target_type = 'project_team_invitation'
          AND pti.id = n.target_id
         LEFT JOIN projects pti_project ON pti_project.id = pti.project_id
         LEFT JOIN groups team_group ON team_group.id = pti.team_id
         LEFT JOIN users inviter ON inviter.id = gi.invited_by_user_id
         WHERE n.recipient_user_id = $1
           AND NOT EXISTS (
             SELECT 1
             FROM notification_preferences preference
             WHERE preference.user_id = n.recipient_user_id
               AND preference.event_type = n.type
               AND preference.channel = 'in_app'
               AND preference.enabled = false
           )
         ORDER BY n.created_at DESC
         LIMIT 100`,
        [userId],
      ),
      pool.query<{ unread_count: number }>(
        `SELECT count(*)::int AS unread_count
         FROM notifications
         WHERE recipient_user_id = $1 AND read_at IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM notification_preferences preference
             WHERE preference.user_id = notifications.recipient_user_id
               AND preference.event_type = notifications.type
               AND preference.channel = 'in_app'
               AND preference.enabled = false
           )`,
        [userId],
      ),
    ])

    response.json({
      notifications: notifications.rows,
      unreadCount: unread.rows[0]?.unread_count ?? 0,
    })
  }))

  router.patch('/read-all', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    const result = await pool.query<{ id: string }>(
      `UPDATE notifications
       SET read_at = now()
       WHERE recipient_user_id = $1 AND read_at IS NULL
       RETURNING id`,
      [userId],
    )
    hub.publishRead(
      userId,
      result.rows.map((row) => row.id),
    )
    response.status(204).end()
  }))

  router.post('/read', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) return
    const notificationIds = Array.isArray(request.body?.notificationIds)
      ? request.body.notificationIds.filter(
          (id: unknown): id is string =>
            typeof id === 'string' && isUuid(id),
        )
      : []
    if (notificationIds.length === 0) {
      response.status(400).json({
        error: 'invalid_notification',
        message: 'Danh sách thông báo không hợp lệ.',
      })
      return
    }
    const result = await pool.query<{ id: string }>(
      `UPDATE notifications
       SET read_at = COALESCE(read_at, now())
       WHERE id = ANY($1::uuid[]) AND recipient_user_id = $2
       RETURNING id`,
      [notificationIds, userId],
    )
    const readIds = result.rows.map((row) => row.id)
    if (readIds.length > 0) hub.publishRead(userId, readIds)
    response.json({ readIds })
  }))

  router.patch('/:notificationId/read', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    const notificationId =
      typeof request.params.notificationId === 'string'
        ? request.params.notificationId
        : undefined
    if (!userId) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }
    if (!isUuid(notificationId)) {
      response.status(400).json({
        error: 'invalid_notification',
        message: 'Thông báo không hợp lệ.',
      })
      return
    }

    const result = await pool.query(
      `UPDATE notifications
       SET read_at = COALESCE(read_at, now())
       WHERE id = $1 AND recipient_user_id = $2
       RETURNING id`,
      [notificationId, userId],
    )
    if (!result.rows[0]) {
      response.status(404).json({
        error: 'notification_not_found',
        message: 'Không tìm thấy thông báo.',
      })
      return
    }
    hub.publishRead(userId, [notificationId])

    response.status(204).end()
  }))

  return router
}
