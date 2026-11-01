import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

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
           gi.expires_at AS invitation_expires_at,
           g.name AS group_name,
           inviter.display_name AS inviter_name,
           CASE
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
         LEFT JOIN users inviter ON inviter.id = gi.invited_by_user_id
         WHERE n.recipient_user_id = $1
         ORDER BY n.created_at DESC
         LIMIT 100`,
        [userId],
      ),
      pool.query<{ unread_count: number }>(
        `SELECT count(*)::int AS unread_count
         FROM notifications
         WHERE recipient_user_id = $1 AND read_at IS NULL`,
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

    await pool.query(
      `UPDATE notifications
       SET read_at = now()
       WHERE recipient_user_id = $1 AND read_at IS NULL`,
      [userId],
    )
    response.status(204).end()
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

    response.status(204).end()
  }))

  return router
}
