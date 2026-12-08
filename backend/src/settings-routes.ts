import bcrypt from 'bcryptjs'
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

const themeValues = ['light', 'dark', 'system'] as const
type Theme = (typeof themeValues)[number]

const notificationPreferenceGroups = [
  {
    id: 'task_assignments',
    label: 'Phân công công việc',
    description: 'Khi có công việc hoặc Project Team được giao cho bạn.',
    eventTypes: ['TASK_ASSIGNED', 'TASK_TEAM_ASSIGNMENT_PENDING', 'TASK_TEAM_ASSIGNED'],
  },
  {
    id: 'group_invitations',
    label: 'Lời mời tham gia nhóm',
    description: 'Lời mời bạn vào một nhóm.',
    eventTypes: ['GROUP_INVITATION'],
  },
  {
    id: 'project_invitations',
    label: 'Lời mời Project',
    description: 'Lời mời truy cập Project và cập nhật trạng thái lời mời.',
    eventTypes: [
      'PROJECT_ACCESS_INVITATION',
      'PROJECT_ACCESS_INVITATION_CANCELLED',
      'PROJECT_ACCESS_INVITATION_ACCEPTED',
      'PROJECT_ACCESS_INVITATION_REJECTED',
    ],
  },
  {
    id: 'project_team_invitations',
    label: 'Lời mời Project Team',
    description: 'Lời mời Team tham gia Project và xác nhận lời mời.',
    eventTypes: ['PROJECT_TEAM_INVITATION', 'PROJECT_TEAM_INVITATION_ACCEPTED'],
  },
] as const

const supportedNotificationTypes = notificationPreferenceGroups.flatMap(
  (group) => group.eventTypes,
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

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

export function createSettingsRouter(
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
    const user = request.authenticatedUser
    if (!user) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const account = await pool.query<{
      created_at: string
      email_verified_at: string | null
    }>(
      `SELECT created_at, email_verified_at
       FROM users
       WHERE id = $1 AND status = 'active' AND deleted_at IS NULL
       LIMIT 1`,
      [user.id],
    )
    if (!account.rows[0]) {
      response.status(404).json({ error: 'account_not_found', message: 'Không tìm thấy tài khoản.' })
      return
    }
    await pool.query(
      `INSERT INTO user_settings (user_id)
       VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [user.id],
    )
    const settings = await pool.query<{ theme: Theme }>(
      'SELECT theme FROM user_settings WHERE user_id = $1',
      [user.id],
    )
    response.json({
      user,
      account: account.rows[0],
      settings: { theme: settings.rows[0]?.theme ?? 'system' },
    })
  }))

  router.patch('/profile', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const displayName = isRecord(request.body) ? request.body.displayName : undefined
    if (
      typeof displayName !== 'string' ||
      displayName.trim().length === 0 ||
      displayName.trim().length > 100 ||
      /[\u0000-\u001f\u007f]/.test(displayName)
    ) {
      response.status(400).json({
        error: 'invalid_profile',
        message: 'Họ tên phải có từ 1 đến 100 ký tự hợp lệ.',
      })
      return
    }
    const result = await pool.query<{ id: string; email: string; display_name: string }>(
      `UPDATE users
       SET display_name = $2, updated_at = now()
       WHERE id = $1 AND status = 'active' AND deleted_at IS NULL
       RETURNING id, email, display_name`,
      [userId, displayName.trim()],
    )
    const updatedUser = result.rows[0]
    if (!updatedUser) {
      response.status(404).json({ error: 'account_not_found', message: 'Không tìm thấy tài khoản.' })
      return
    }
    response.json({
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
        displayName: updatedUser.display_name,
      },
    })
  }))

  router.post(
    '/password',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 5,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: {
        error: 'too_many_attempts',
        message: 'Quá nhiều lần thử đổi mật khẩu. Vui lòng thử lại sau.',
      },
    }),
    asyncRoute(async (request, response) => {
      const userId = request.authenticatedUser?.id
      if (!userId) {
        response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
        return
      }
      const body = isRecord(request.body) ? request.body : {}
      const { currentPassword, newPassword, confirmPassword } = body
      if (
        typeof currentPassword !== 'string' ||
        currentPassword.length === 0 ||
        currentPassword.length > 1024 ||
        typeof newPassword !== 'string' ||
        newPassword.length < 12 ||
        Buffer.byteLength(newPassword, 'utf8') > 72 ||
        typeof confirmPassword !== 'string' ||
        confirmPassword !== newPassword
      ) {
        response.status(400).json({
          error: 'invalid_password',
          message: 'Mật khẩu mới cần dài từ 12 ký tự, tối đa 72 byte và phải khớp xác nhận.',
        })
        return
      }
      const account = await pool.query<{ password_hash: string }>(
        `SELECT password_hash
         FROM users
         WHERE id = $1 AND status = 'active' AND deleted_at IS NULL
         LIMIT 1`,
        [userId],
      )
      const passwordHash = account.rows[0]?.password_hash
      if (!passwordHash || !/^\$2[aby]\$\d{2}\$/.test(passwordHash)) {
        response.status(404).json({ error: 'account_not_found', message: 'Không tìm thấy tài khoản.' })
        return
      }
      if (!(await bcrypt.compare(currentPassword, passwordHash))) {
        response.status(400).json({
          error: 'invalid_current_password',
          message: 'Mật khẩu hiện tại không chính xác.',
        })
        return
      }
      if (await bcrypt.compare(newPassword, passwordHash)) {
        response.status(400).json({
          error: 'password_unchanged',
          message: 'Mật khẩu mới phải khác mật khẩu hiện tại.',
        })
        return
      }
      const newPasswordHash = await bcrypt.hash(newPassword, 12)
      const updated = await pool.query(
        `UPDATE users
         SET password_hash = $2, updated_at = now()
         WHERE id = $1 AND status = 'active' AND deleted_at IS NULL`,
        [userId, newPasswordHash],
      )
      if (updated.rowCount !== 1) {
        response.status(404).json({ error: 'account_not_found', message: 'Không tìm thấy tài khoản.' })
        return
      }
      response.json({ message: 'Mật khẩu đã được cập nhật.' })
    }),
  )

  router.patch('/appearance', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const theme = isRecord(request.body) ? request.body.theme : undefined
    if (typeof theme !== 'string' || !themeValues.includes(theme as Theme)) {
      response.status(400).json({
        error: 'invalid_theme',
        message: 'Giao diện phải là sáng, tối hoặc theo hệ thống.',
      })
      return
    }
    await pool.query(
      `INSERT INTO user_settings (user_id, theme)
       VALUES ($1, $2)
       ON CONFLICT (user_id)
       DO UPDATE SET theme = EXCLUDED.theme, updated_at = now()`,
      [userId, theme],
    )
    response.json({ theme })
  }))

  router.get('/notifications', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const result = await pool.query<{ event_type: string; enabled: boolean }>(
      `SELECT event_type, enabled
       FROM notification_preferences
       WHERE user_id = $1 AND channel = 'in_app'
         AND event_type = ANY($2::text[])`,
      [userId, supportedNotificationTypes],
    )
    const enabledByType = new Map(result.rows.map((row) => [row.event_type, row.enabled]))
    response.json({
      preferences: notificationPreferenceGroups.map((group) => ({
        id: group.id,
        label: group.label,
        description: group.description,
        eventTypes: group.eventTypes,
        enabled: group.eventTypes.some((type) => enabledByType.get(type) !== false),
      })),
    })
  }))

  router.put('/notifications', asyncRoute(async (request, response) => {
    const userId = request.authenticatedUser?.id
    if (!userId) {
      response.status(401).json({ error: 'unauthorized', message: 'Vui lòng đăng nhập để tiếp tục.' })
      return
    }
    const preferences = isRecord(request.body) ? request.body.preferences : undefined
    if (!Array.isArray(preferences) || preferences.length !== notificationPreferenceGroups.length) {
      response.status(400).json({
        error: 'invalid_notification_preferences',
        message: 'Danh sách tùy chọn thông báo không hợp lệ.',
      })
      return
    }
    const enabledByType = new Map<string, boolean>()
    for (const preference of preferences) {
      if (
        !isRecord(preference) ||
        typeof preference.id !== 'string' ||
        typeof preference.enabled !== 'boolean'
      ) {
        response.status(400).json({
          error: 'invalid_notification_preferences',
          message: 'Danh sách tùy chọn thông báo không hợp lệ.',
        })
        return
      }
      const group = notificationPreferenceGroups.find((item) => item.id === preference.id)
      if (!group || enabledByType.has(group.id)) {
        response.status(400).json({
          error: 'invalid_notification_preferences',
          message: 'Danh sách tùy chọn thông báo không hợp lệ.',
        })
        return
      }
      for (const eventType of group.eventTypes) {
        enabledByType.set(eventType, preference.enabled)
      }
    }
    if (enabledByType.size !== supportedNotificationTypes.length) {
      response.status(400).json({
        error: 'invalid_notification_preferences',
        message: 'Danh sách tùy chọn thông báo không hợp lệ.',
      })
      return
    }
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(
        `INSERT INTO notification_preferences (user_id, event_type, channel, enabled)
         SELECT $1, preference.event_type, 'in_app', preference.enabled
         FROM unnest($2::text[], $3::boolean[]) AS preference(event_type, enabled)
         ON CONFLICT (user_id, event_type, channel)
         DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
        [
          userId,
          supportedNotificationTypes,
          supportedNotificationTypes.map((type) => enabledByType.get(type) ?? true),
        ],
      )
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    response.json({
      preferences: notificationPreferenceGroups.map((group) => ({
        id: group.id,
        label: group.label,
        description: group.description,
        eventTypes: group.eventTypes,
        enabled: enabledByType.get(group.eventTypes[0]) ?? true,
      })),
    })
  }))

  return router
}
