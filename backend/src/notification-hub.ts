import type { Pool } from 'pg'
import * as webPush from 'web-push'

export interface NotificationEvent {
  id: string
  recipient_user_id: string
  type: string
  group_id?: string | null
  target_type: string | null
  target_id: string | null
  payload: Record<string, unknown>
  read_at?: string | null
  created_at: string
}

type SseClient = {
  response: import('express').Response
  heartbeat: NodeJS.Timeout
}

const hubs = new WeakMap<Pool, NotificationHub>()

export class NotificationHub {
  private clients = new Map<string, Set<SseClient>>()
  private pushConfigured = false
  private vapidPublicKey: string | undefined

  constructor(
    private pool: Pool,
    environment: NodeJS.ProcessEnv = process.env,
  ) {
    const publicKey = environment.VAPID_PUBLIC_KEY
    const privateKey = environment.VAPID_PRIVATE_KEY
    const subject = environment.VAPID_SUBJECT
    if (publicKey && privateKey && subject) {
      try {
        webPush.setVapidDetails(subject, publicKey, privateKey)
        this.vapidPublicKey = publicKey
        this.pushConfigured = true
      } catch {
        console.error('Browser push is disabled because VAPID settings are invalid.')
      }
    }
  }

  isPushConfigured() {
    return this.pushConfigured
  }

  getPublicKey() {
    return this.vapidPublicKey
  }

  addClient(userId: string, response: import('express').Response) {
    const heartbeat = setInterval(() => {
      response.write(': heartbeat\n\n')
    }, 25_000)
    const client = { response, heartbeat }
    const userClients = this.clients.get(userId) ?? new Set<SseClient>()
    userClients.add(client)
    this.clients.set(userId, userClients)
    return () => {
      clearInterval(heartbeat)
      userClients.delete(client)
      if (userClients.size === 0) this.clients.delete(userId)
      if (!response.writableEnded) response.end()
    }
  }

  publishNotification(notification: NotificationEvent) {
    console.info('[taskflow-push] notification_committed', {
      notificationId: notification.id,
      recipientUserId: notification.recipient_user_id,
      type: notification.type,
    })
    void this.deliverNotification(notification).catch((error: unknown) => {
      console.error(
        '[taskflow-push] dispatch_failed',
        this.getSafeErrorMetadata(error),
      )
    })
  }

  publishRead(userId: string, notificationIds: string[]) {
    this.sendToUser(userId, { event: 'notifications-read', notificationIds })
  }

  private sendToUser(userId: string, payload: object) {
    const clients = this.clients.get(userId)
    if (!clients) return
    for (const client of clients) {
      client.response.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
  }

  private async deliverNotification(notification: NotificationEvent) {
    const preference = await this.pool.query<{ enabled: boolean }>(
      `SELECT enabled
       FROM notification_preferences
       WHERE user_id = $1 AND event_type = $2 AND channel = 'in_app'
       LIMIT 1`,
      [notification.recipient_user_id, notification.type],
    )
    if (preference.rows[0]?.enabled === false) {
      return
    }
    this.sendToUser(notification.recipient_user_id, {
      event: 'notification',
      notification,
    })
    await this.sendPush(notification)
  }

  private async sendPush(notification: NotificationEvent) {
    const context = {
      notificationId: notification.id,
      recipientUserId: notification.recipient_user_id,
      type: notification.type,
    }
    if (!this.pushConfigured) {
      console.info('[taskflow-push] skipped_not_configured', context)
      return
    }
    let subscriptions
    try {
      subscriptions = await this.pool.query<{
        id: string
        endpoint: string
        p256dh: string
        auth: string
      }>(
        `SELECT id, endpoint, p256dh, auth
         FROM push_subscriptions
         WHERE user_id = $1`,
        [notification.recipient_user_id],
      )
    } catch (error) {
      console.error(
        '[taskflow-push] subscription_lookup_failed',
        context,
        this.getSafeErrorMetadata(error),
      )
      return
    }
    console.info('[taskflow-push] subscriptions_loaded', {
      ...context,
      subscriptionCount: subscriptions.rows.length,
    })
    if (subscriptions.rows.length === 0) {
      console.info('[taskflow-push] skipped_no_subscription', context)
      return
    }

    const title = String(notification.payload.title ?? 'Thông báo TaskFlow')
    const body = String(notification.payload.message ?? 'Bạn có một cập nhật mới.')
    const payload = JSON.stringify({
      title,
      body,
      url: notification.target_type === 'task' && notification.target_id
        ? `/tasks/${notification.target_id}`
        : notification.target_type === 'group_invitation' && notification.group_id
          ? `/invite/group`
          : notification.target_type === 'project_access_invitation'
            ? '/projects'
          : '/',
    })

    await Promise.all(subscriptions.rows.map(async (subscription) => {
      try {
        const result = await webPush.sendNotification({
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        }, payload)
        console.info('[taskflow-push] service_accepted', {
          ...context,
          subscriptionId: subscription.id,
          statusCode: result.statusCode,
        })
      } catch (error) {
        const metadata = this.getSafeErrorMetadata(error)
        const statusCode = metadata.statusCode ?? 0
        if (statusCode === 404 || statusCode === 410) {
          try {
            const result = await this.pool.query(
              'DELETE FROM push_subscriptions WHERE id = $1',
              [subscription.id],
            )
            console.warn('[taskflow-push] expired_subscription_removed', {
              ...context,
              subscriptionId: subscription.id,
              removed: result.rowCount === 1,
              statusCode,
            })
          } catch (cleanupError) {
            console.error(
              '[taskflow-push] expired_subscription_cleanup_failed',
              {
                ...context,
                subscriptionId: subscription.id,
                statusCode,
                ...this.getSafeErrorMetadata(cleanupError),
              },
            )
          }
        } else {
          console.error('[taskflow-push] service_rejected', {
            ...context,
            subscriptionId: subscription.id,
            ...metadata,
          })
        }
      }
    }))
  }

  private getSafeErrorMetadata(error: unknown) {
    if (typeof error !== 'object' || error === null) {
      return { errorName: 'UnknownError' }
    }
    const record = error as {
      name?: unknown
      code?: unknown
      statusCode?: unknown
    }
    return {
      errorName: typeof record.name === 'string' ? record.name : 'Error',
      ...(typeof record.code === 'string' ? { errorCode: record.code } : {}),
      ...(typeof record.statusCode === 'number'
        ? { statusCode: record.statusCode }
        : {}),
    }
  }
}

export function getNotificationHub(
  pool: Pool,
  environment: NodeJS.ProcessEnv = process.env,
) {
  let hub = hubs.get(pool)
  if (!hub) {
    hub = new NotificationHub(pool, environment)
    hubs.set(pool, hub)
  }
  return hub
}
