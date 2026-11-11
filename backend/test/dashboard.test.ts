import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const user: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
  email: 'dashboard@example.test',
  displayName: 'Dashboard User',
}
const frontendOrigin = 'http://localhost:5173'

interface QueryLog {
  text: string
  values: unknown[]
}

interface TestServer {
  baseUrl: string
  cookie: string
  queries: QueryLog[]
  close(): Promise<void>
}

async function startTestServer(): Promise<TestServer> {
  const queries: QueryLog[] = []
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values })
      if (text.includes('generate_series')) {
        return {
          rows: [{ month: '2026-11', created: 2, completed: 1 }],
          rowCount: 1,
        }
      }
      if (text.includes('count(*) FILTER') && text.includes('eligible_tasks')) {
        return {
          rows: [{ total: 3, todo: 1, in_progress: 1, done: 1, overdue: 1 }],
          rowCount: 1,
        }
      }
      if (text.includes('LIMIT 8')) {
        return {
          rows: [{
            id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976531',
            title: 'Review weekly plan',
            status: 'todo',
            priority: 'high',
            due_at: null,
            project_id: null,
            group_id: null,
            project_name: null,
            group_name: null,
            task_type: 'personal',
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM projects project')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM activity_logs activity')) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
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
    queries,
    close: async () => {
      server.close()
      await once(server, 'close')
    },
  }
}

describe('dashboard overview API', () => {
  let testServer: TestServer

  before(async () => {
    testServer = await startTestServer()
  })

  after(async () => {
    await testServer.close()
  })

  it('requires an authenticated session', async () => {
    const response = await fetch(`${testServer.baseUrl}/api/dashboard/overview`)
    assert.equal(response.status, 401)
    assert.equal(testServer.queries.length, 0)
  })

  it('returns dashboard data scoped to the authenticated user', async () => {
    const response = await fetch(
      `${testServer.baseUrl}/api/dashboard/overview?userId=00000000-0000-4000-8000-000000000000`,
      { headers: { Cookie: testServer.cookie } },
    )
    assert.equal(response.status, 200)
    const result = await response.json() as {
      user: { id: string }
      taskStats: { total: number; todo: number; in_progress: number; done: number; overdue: number }
      importantTasks: Array<{ title: string }>
      projects: unknown[]
      monthlyActivity: Array<{ created: number; completed: number }>
      recentActivities: unknown[]
      generatedAt: number
      projectTotal: number
    }

    assert.equal(result.user.id, user.id)
    assert.ok(Number.isFinite(result.generatedAt))
    assert.deepEqual(result.taskStats, {
      total: 3,
      todo: 1,
      in_progress: 1,
      done: 1,
      overdue: 1,
    })
    assert.equal(result.importantTasks[0]?.title, 'Review weekly plan')
    assert.equal(result.monthlyActivity[0]?.created, 2)
    assert.deepEqual(result.projects, [])
    assert.equal(result.projectTotal, 0)
    assert.deepEqual(result.recentActivities, [])
    assert.equal(testServer.queries.length, 5)

    for (const query of testServer.queries) {
      assert.equal(query.values[0], user.id)
    }
    const taskQueries = testServer.queries.filter((query) =>
      query.text.includes('eligible_tasks'),
    )
    assert.ok(taskQueries.every((query) => query.text.includes('task.owner_user_id = $1')))
    assert.ok(taskQueries.every((query) => query.text.includes('assignment.user_id = $1')))
    assert.ok(taskQueries.every((query) => query.text.includes('task.archived_at IS NULL')))
    assert.ok(taskQueries.every((query) => query.text.includes('project_memberships')))
    assert.ok(taskQueries.every((query) => query.text.includes('group_memberships')))
    assert.ok(taskQueries.every((query) => query.text.includes('active_group.archived_at IS NULL')))
    assert.ok(taskQueries.every((query) => query.text.includes("assignment.status = 'completed'")))
    const projectQuery = testServer.queries.find((query) =>
      query.text.includes('FROM projects project'),
    )
    assert.deepEqual(projectQuery?.values, [user.id, 6, 0])
    assert.ok(projectQuery?.text.includes('count(*) OVER ()'))
    assert.ok(projectQuery?.text.includes('team.archived_at IS NULL'))
    const activityQuery = testServer.queries.find((query) =>
      query.text.includes('FROM activity_logs activity'),
    )
    assert.ok(activityQuery?.text.includes('team.archived_at IS NULL'))
  })

  it('rejects invalid project pagination before querying data', async () => {
    testServer.queries.length = 0
    const response = await fetch(
      `${testServer.baseUrl}/api/dashboard/overview?projectPage=1%3Bdrop`,
      { headers: { Cookie: testServer.cookie } },
    )
    assert.equal(response.status, 400)
    assert.equal(testServer.queries.length, 0)
  })
})
