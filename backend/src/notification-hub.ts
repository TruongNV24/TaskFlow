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
    this.vapidPublicKey = publicKey
    if (publicKey && privateKey && subject) {
      webPush.setVapidDetails(subject, publicKey, privateKey)
      this.pushConfigured = true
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
    this.sendToUser(notification.recipient_user_id, {
      event: 'notification',
      notification,
    })
    void this.sendPush(notification)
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

  private async sendPush(notification: NotificationEvent) {
    if (!this.pushConfigured) return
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
      console.error('Failed to load browser push subscriptions.', error)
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
          : '/',
    })

    await Promise.all(subscriptions.rows.map(async (subscription) => {
      try {
        await webPush.sendNotification({
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        }, payload)
      } catch (error) {
        const statusCode =
          typeof error === 'object' && error !== null && 'statusCode' in error
            ? Number(error.statusCode)
            : 0
        if (statusCode === 404 || statusCode === 410) {
          try {
            await this.pool.query(
              'DELETE FROM push_subscriptions WHERE id = $1',
              [subscription.id],
            )
          } catch (cleanupError) {
            console.error('Failed to remove expired push subscription.', cleanupError)
          }
        } else {
          console.error('Failed to send browser push notification.', error)
        }
      }
    }))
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
