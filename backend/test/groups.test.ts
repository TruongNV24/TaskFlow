import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import express from 'express'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const user: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
  email: 'groups@example.test',
  displayName: 'Group Owner',
}
const groupId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const frontendOrigin = 'http://localhost:5173'

interface TestServer {
  baseUrl: string
  cookie: string
  transactionQueries: string[]
  close(): Promise<void>
}

async function startTestServer(): Promise<TestServer> {
  const transactionQueries: string[] = []
  const client = {
    async query(text: string) {
      transactionQueries.push(text)
      if (text.includes('INSERT INTO groups')) {
        return {
          rows: [{ id: groupId, name: 'Platform Team', description: 'Shared work' }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const pool = {
    async query() {
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return client
    },
  } as unknown as Pool

  const authService: AuthService = {
    async authenticate(email, password) {
      return email === user.email && password === 'test-password' ? user : null
    },
    async findActiveUser(userId) {
      return userId === user.id ? user : null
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
      SESSION_SECRET: 'test-session-secret-with-more-than-thirty-two-bytes',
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
    headers: {
      Origin: frontendOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email: user.email, password: 'test-password' }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)

  return {
    baseUrl,
    cookie,
    transactionQueries,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe('group API', () => {
  let server: TestServer

  before(async () => {
    server = await startTestServer()
  })

  after(async () => {
    await server.close()
  })

  it('creates a group and its owner membership in one transaction', async () => {
    const response = await fetch(`${server.baseUrl}/api/groups`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: ' Platform Team ', description: ' Shared work ' }),
    })
    const result = await response.json()

    assert.equal(response.status, 201)
    assert.equal(result.group.id, groupId)
    assert.deepEqual(server.transactionQueries.map((query) => query.trim()), [
      'BEGIN',
      'INSERT INTO groups (name, description, created_by_user_id)\n         VALUES ($1, $2, $3)\n         RETURNING id, name, description',
      "INSERT INTO group_memberships (group_id, user_id, role, joined_at)\n         VALUES ($1, $2, 'owner', now())",
      'COMMIT',
    ])
  })
})
