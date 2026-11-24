import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService } from '../src/auth.js'
import { E2E_DATABASE_NAME } from '../src/database.js'

const frontendOrigin = 'http://localhost:5173'

interface TestServer {
  baseUrl: string
  databaseQueries: string[]
  close(): Promise<void>
}

async function startServer(databaseName: string): Promise<TestServer> {
  const databaseQueries: string[] = []
  const pool = {
    async query(query: string) {
      databaseQueries.push(query)
      return { rows: [{ database_name: databaseName }] }
    },
  } as unknown as Pool
  const authService: AuthService = {
    async authenticate() { return null },
    async findActiveUser() { return null },
    async register() { return { status: 'created' } },
    async verifyEmail() { return false },
  }
  const app = createApp({
    environment: {
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-session-secret-with-more-than-thirty-two-bytes',
      FRONTEND_ORIGIN: frontendOrigin,
      TASKFLOW_E2E_MODE: 'true',
      DB_NAME: E2E_DATABASE_NAME,
    },
    authService,
    pool,
    sessionStore: new session.MemoryStore(),
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    databaseQueries,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

describe('E2E database safety guard', () => {
  const servers: TestServer[] = []

  after(async () => {
    await Promise.all(servers.map((server) => server.close()))
  })

  it('blocks mutations before route handling when connected to taskflow', async () => {
    const server = await startServer('taskflow')
    servers.push(server)
    const response = await fetch(`${server.baseUrl}/api/groups`, {
      method: 'POST',
      headers: { Origin: frontendOrigin },
    })

    assert.equal(response.status, 503)
    assert.equal((await response.json()).error, 'e2e_database_guard')
    assert.equal(server.databaseQueries.length, 1)
  })

  it('checks the actual database before accepting requests to the approved clone', async () => {
    const server = await startServer(E2E_DATABASE_NAME)
    servers.push(server)
    const response = await fetch(`${server.baseUrl}/api/health`)

    assert.equal(response.status, 200)
    assert.equal(server.databaseQueries.length, 1)
  })
})
