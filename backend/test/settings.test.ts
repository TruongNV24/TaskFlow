import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import bcrypt from 'bcryptjs'
import express from 'express'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'
import { NotificationHub } from '../src/notification-hub.js'

const user: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
  email: 'settings@example.test',
  displayName: 'Settings User',
}
const otherUserId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const frontendOrigin = 'http://localhost:5173'
const sessionSecret = 'test-session-secret-with-more-than-thirty-two-bytes'

interface TestServer {
  baseUrl: string
  cookie: string
  queries: Array<{ text: string; values: unknown[] }>
  close(): Promise<void>
}

async function startTestServer(): Promise<TestServer> {
  const queries: Array<{ text: string; values: unknown[] }> = []
  const notificationPreferences = new Map<string, boolean>()
  let passwordHash = await bcrypt.hash('current-password-123', 4)
  let displayName = user.displayName
  let theme = 'system'
  const preferenceGroups = [
    { id: 'task_assignments', types: ['TASK_ASSIGNED', 'TASK_TEAM_ASSIGNMENT_PENDING', 'TASK_TEAM_ASSIGNED'] },
    { id: 'group_invitations', types: ['GROUP_INVITATION'] },
    { id: 'project_invitations', types: ['PROJECT_ACCESS_INVITATION', 'PROJECT_ACCESS_INVITATION_CANCELLED', 'PROJECT_ACCESS_INVITATION_ACCEPTED', 'PROJECT_ACCESS_INVITATION_REJECTED'] },
    { id: 'project_team_invitations', types: ['PROJECT_TEAM_INVITATION', 'PROJECT_TEAM_INVITATION_ACCEPTED'] },
  ]
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values })
      if (text.includes('SELECT created_at, email_verified_at')) {
        return {
          rows: values[0] === user.id
            ? [{ created_at: '2026-01-01T00:00:00.000Z', email_verified_at: '2026-01-02T00:00:00.000Z' }]
            : [],
          rowCount: values[0] === user.id ? 1 : 0,
        }
      }
      if (text.includes('SELECT theme FROM user_settings')) {
        return { rows: [{ theme }], rowCount: 1 }
      }
      if (text.includes('INSERT INTO user_settings (user_id, theme)')) {
        theme = String(values[1])
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('UPDATE users') && text.includes('SET display_name')) {
        if (values[0] !== user.id) return { rows: [], rowCount: 0 }
        displayName = String(values[1])
        return { rows: [{ id: user.id, email: user.email, display_name: displayName }], rowCount: 1 }
      }
      if (text.includes('SELECT password_hash')) {
        return values[0] === user.id
          ? { rows: [{ password_hash: passwordHash }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('UPDATE users') && text.includes('SET password_hash')) {
        if (values[0] !== user.id) return { rows: [], rowCount: 0 }
        passwordHash = String(values[1])
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('FROM notification_preferences') && text.includes('SELECT event_type, enabled')) {
        const eventTypes = values[1] as string[]
        return {
          rows: eventTypes.flatMap((eventType) => {
            const enabled = notificationPreferences.get(eventType)
            return enabled === undefined ? [] : [{ event_type: eventType, enabled }]
          }),
          rowCount: notificationPreferences.size,
        }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return {
        async query(text: string, values: unknown[] = []) {
          queries.push({ text, values })
          if (text.includes('INSERT INTO notification_preferences')) {
            const eventTypes = values[1] as string[]
            const enabled = values[2] as boolean[]
            eventTypes.forEach((eventType, index) => {
              notificationPreferences.set(eventType, enabled[index] ?? true)
            })
          }
          return { rows: [], rowCount: 1 }
        },
        release() {},
      }
    },
  } as unknown as Pool
  const authService: AuthService = {
    async authenticate(email, password) {
      if (email !== user.email || !(await bcrypt.compare(password, passwordHash))) return null
      return { ...user, displayName }
    },
    async findActiveUser(userId) {
      return userId === user.id ? { ...user, displayName } : null
    },
    async register() {
      return { status: 'created' }
    },
    async verifyEmail() {
      return false
    },
  }
  const app = createApp({
    environment: {
      NODE_ENV: 'test',
      SESSION_SECRET: sessionSecret,
      FRONTEND_ORIGIN: frontendOrigin,
    },
    authService,
    pool,
    sessionStore: new session.MemoryStore(),
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${address.port}`
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: frontendOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: 'current-password-123' }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)

  return {
    baseUrl,
    cookie,
    queries,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

describe('settings API', () => {
  let server: TestServer

  before(async () => {
    server = await startTestServer()
  })

  after(async () => {
    await server.close()
  })

  function request(path: string, init: RequestInit = {}) {
    return fetch(`${server.baseUrl}/api/settings${path}`, {
      ...init,
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
    })
  }

  it('requires authentication and loads only the signed-in user settings', async () => {
    const unauthorized = await fetch(`${server.baseUrl}/api/settings`)
    assert.equal(unauthorized.status, 401)

    const response = await request('/')
    const result = await response.json()
    assert.equal(response.status, 200)
    assert.deepEqual(result.user, user)
    assert.equal(result.settings.theme, 'system')
    assert.equal(result.account.email_verified_at, '2026-01-02T00:00:00.000Z')
    assert.deepEqual(server.queries.at(-1)?.values, [user.id])
  })

  it('updates the own display name without allowing email or account ID changes', async () => {
    const response = await request('/profile', {
      method: 'PATCH',
      body: JSON.stringify({
        displayName: '  Updated Name  ',
        email: 'attacker@example.test',
        userId: otherUserId,
      }),
    })
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.deepEqual(result.user, {
      id: user.id,
      email: user.email,
      displayName: 'Updated Name',
    })
    const update = server.queries.findLast((query) => query.text.includes('SET display_name'))
    assert.deepEqual(update?.values, [user.id, 'Updated Name'])

    const invalid = await request('/profile', {
      method: 'PATCH',
      body: JSON.stringify({ displayName: '  ' }),
    })
    assert.equal(invalid.status, 400)
  })

  it('validates current password and saves a confirmed new password', async () => {
    const wrongCurrent = await request('/password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: 'wrong-current-password',
        newPassword: 'new-password-123',
        confirmPassword: 'new-password-123',
      }),
    })
    assert.equal(wrongCurrent.status, 400)

    const changed = await request('/password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: 'current-password-123',
        newPassword: 'new-password-123',
        confirmPassword: 'new-password-123',
        userId: otherUserId,
      }),
    })
    assert.equal(changed.status, 200)
    assert.deepEqual(
      server.queries.findLast((query) => query.text.includes('SET password_hash'))?.values.slice(0, 1),
      [user.id],
    )
    const login = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: frontendOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: 'new-password-123' }),
    })
    assert.equal(login.status, 200)
  })

  it('persists validated themes for the signed-in account only', async () => {
    const response = await request('/appearance', {
      method: 'PATCH',
      body: JSON.stringify({ theme: 'dark', userId: otherUserId }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(server.queries.findLast((query) => query.text.includes('INSERT INTO user_settings (user_id, theme)'))?.values, [user.id, 'dark'])
    const persisted = await request('/')
    assert.equal((await persisted.json()).settings.theme, 'dark')

    const invalid = await request('/appearance', {
      method: 'PATCH',
      body: JSON.stringify({ theme: 'neon' }),
    })
    assert.equal(invalid.status, 400)
  })

  it('loads and saves only supported in-app notification preference groups', async () => {
    const initial = await request('/notifications')
    const initialResult = await initial.json()
    assert.equal(initial.status, 200)
    assert.equal(initialResult.preferences.length, 4)
    assert.ok(initialResult.preferences.every((item: { enabled: boolean }) => item.enabled))

    const preferences = initialResult.preferences.map((item: { id: string }) => ({
      id: item.id,
      enabled: item.id !== 'group_invitations',
    }))
    const saved = await request('/notifications', {
      method: 'PUT',
      body: JSON.stringify({ preferences, userId: otherUserId }),
    })
    const savedResult = await saved.json()
    assert.equal(saved.status, 200)
    assert.equal(savedResult.preferences.find((item: { id: string }) => item.id === 'group_invitations').enabled, false)
    assert.deepEqual(server.queries.findLast((query) => query.text.includes('INSERT INTO notification_preferences'))?.values[0], user.id)
    const loadedAgain = await request('/notifications')
    const reloadedPreferences = await loadedAgain.json()
    assert.equal(
      reloadedPreferences.preferences.find((item: { id: string }) => item.id === 'group_invitations').enabled,
      false,
    )
    const inbox = await fetch(`${server.baseUrl}/api/notifications`, {
      headers: { Cookie: server.cookie },
    })
    assert.equal(inbox.status, 200)
    const listQuery = server.queries.findLast((query) => query.text.includes('FROM notifications n'))
    assert.match(listQuery?.text ?? '', /notification_preferences/)

    const invalid = await request('/notifications', {
      method: 'PUT',
      body: JSON.stringify({ preferences: [{ id: 'comments', enabled: false }] }),
    })
    assert.equal(invalid.status, 400)
  })
})

describe('notification preference delivery', () => {
  it('does not send disabled in-app notification events to connected clients', async () => {
    let preferenceQuery: { text: string; values: unknown[] } | null = null
    const pool = {
      async query(text: string, values: unknown[] = []) {
        preferenceQuery = { text, values }
        return { rows: [{ enabled: false }], rowCount: 1 }
      },
    } as unknown as Pool
    const hub = new NotificationHub(pool, {})
    const messages: string[] = []
    const response = {
      writableEnded: false,
      write: (message: string) => messages.push(message),
      end() {},
    }
    const disconnect = hub.addClient(user.id, response as never)
    hub.publishNotification({
      id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976531',
      recipient_user_id: user.id,
      type: 'TASK_ASSIGNED',
      target_type: 'task',
      target_id: 'e17f8fa0-7f6b-4df2-85a4-bab57e976531',
      payload: { title: 'Assigned task' },
      created_at: new Date().toISOString(),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    disconnect()

    assert.deepEqual(messages, [])
    assert.deepEqual(preferenceQuery?.values, [user.id, 'TASK_ASSIGNED'])
  })
})
