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
  email: 'tasks@example.test',
  displayName: 'Task Owner',
}
const ownTaskId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTaskId = 'd17f8fa0-7f6b-4df2-85a4-bab57e976532'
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
  const task = {
    id: ownTaskId,
    title: 'Review quarterly plan',
    description: null,
    status: 'todo',
    priority: 'medium',
    start_date: null,
    started_at: null,
    due_at: null,
    completed_at: null,
    created_at: '2026-10-27T00:00:00.000Z',
    updated_at: '2026-10-27T00:00:00.000Z',
    labels: [],
  }
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values })
      if (text.includes('count(*) FILTER')) {
        return {
          rows: [{ total: '1', todo: '1', in_progress: '0', done: '0' }],
          rowCount: 1,
        }
      }
      if (text.includes('count(*)::text AS total')) {
        return { rows: [{ total: '1' }], rowCount: 1 }
      }
      if (text.includes('ORDER BY') && text.includes('LIMIT $')) {
        return {
          rows: Number(values[values.length - 1]) > 0 ? [] : [task],
          rowCount: Number(values[values.length - 1]) > 0 ? 0 : 1,
        }
      }
      if (text.includes('INSERT INTO tasks')) {
        return { rows: [task], rowCount: 1 }
      }
      const taskId = values[0]
      const ownerId = text.includes('owner_user_id = $2') ? values[1] : undefined
      if (
        (text.includes('FROM tasks task') || text.includes('UPDATE tasks')) &&
        taskId === ownTaskId &&
        ownerId === user.id
      ) {
        return { rows: [task], rowCount: 1 }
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
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe('personal task API', () => {
  let server: TestServer

  before(async () => {
    server = await startTestServer()
  })

  after(async () => {
    await server.close()
  })

  it('requires an authenticated session for the task list', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks`)
    assert.equal(response.status, 401)
  })

  it('returns personal task results and server-derived stats', async () => {
    const response = await fetch(
      `${server.baseUrl}/api/tasks?view=today&dayStart=2026-10-27T00%3A00%3A00.000Z&dayEnd=2026-10-28T00%3A00%3A00.000Z`,
      { headers: { Cookie: server.cookie } },
    )
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.tasks[0].id, ownTaskId)
    assert.equal(result.stats.total, '1')
    assert.equal(result.page, 1)

    const listQuery = server.queries.find((query) =>
      query.text.includes('ORDER BY') && query.text.includes('LIMIT $'),
    )
    assert.ok(listQuery)
    assert.match(listQuery.text, /task\.owner_user_id = \$1/)
    assert.match(listQuery.text, /task\.group_id IS NULL/)
    assert.equal(listQuery.values[0], user.id)
    assert.equal(listQuery.values[4], '2026-10-27T00:00:00.000Z')
    assert.equal(listQuery.values[5], '2026-10-28T00:00:00.000Z')
  })

  it('applies overdue, status, priority, search, sort, and pagination filters', async () => {
    const response = await fetch(
      `${server.baseUrl}/api/tasks?view=overdue&status=in_progress&priority=high&search=20%25_done&sort=created&page=2&pageSize=10`,
      { headers: { Cookie: server.cookie } },
    )
    const result = await response.json()
    const listQuery = server.queries.find(
      (query) =>
        query.text.includes('ORDER BY task.created_at DESC') &&
        query.text.includes('LIMIT $5'),
    )

    assert.equal(response.status, 200)
    assert.deepEqual(result.tasks, [])
    assert.equal(result.total, 1)
    assert.equal(result.page, 2)
    assert.ok(listQuery)
    assert.equal(listQuery.values[0], user.id)
    assert.equal(listQuery.values[1], 'in_progress')
    assert.equal(listQuery.values[2], 'high')
    assert.equal(listQuery.values[3], '%20\\%\\_done%')
    assert.equal(listQuery.values[4], 10)
    assert.equal(listQuery.values[5], 10)
    assert.match(listQuery.text, /task\.due_at < now\(\)/)
    assert.match(listQuery.text, /task\.status NOT IN \('done', 'cancelled'\)/)
  })

  it('derives task ownership from the session when creating a task', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: '  Write proposal  ',
        ownerUserId: otherTaskId,
        createdByUserId: otherTaskId,
      }),
    })
    assert.equal(response.status, 201)

    const insert = server.queries.find((query) =>
      query.text.includes('INSERT INTO tasks'),
    )
    assert.ok(insert)
    assert.equal(insert.values[0], 'Write proposal')
    assert.equal(insert.values[4], null)
    assert.equal(insert.values[6], user.id)
    assert.match(insert.text, /created_by_user_id, owner_user_id/)
    assert.match(insert.text, /start_date, due_at/)
    assert.match(insert.text, /started_at, completed_at/)
    assert.match(insert.text, /CASE WHEN \$3 = 'in_progress' THEN now\(\)/)
  })

  it('creates a task with both planned start date and due time', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Prepare launch',
        startDate: '2026-11-02',
        dueAt: '2026-11-06T09:30:00.000Z',
      }),
    })
    assert.equal(response.status, 201)

    const insert = server.queries
      .slice()
      .reverse()
      .find((query) => query.text.includes('INSERT INTO tasks'))
    assert.ok(insert)
    assert.equal(insert.values[4], '2026-11-02')
    assert.equal(insert.values[5], '2026-11-06T09:30:00.000Z')
    assert.equal(insert.values[6], user.id)
  })

  it('updates or clears the planned start date through the owned-task API', async () => {
    const update = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ startDate: '2026-11-02' }),
    })
    assert.equal(update.status, 200)

    const query = server.queries
      .slice()
      .reverse()
      .find((entry) => entry.text.includes('start_date = $3::date'))
    assert.ok(query)
    assert.deepEqual(query.values, [ownTaskId, user.id, '2026-11-02'])
    assert.match(query.text, /owner_user_id = \$2/)

    const clear = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ startDate: null }),
    })
    assert.equal(clear.status, 200)

    const clearQuery = server.queries[server.queries.length - 1]
    assert.match(clearQuery.text, /start_date = \$3::date/)
    assert.deepEqual(clearQuery.values, [ownTaskId, user.id, null])
  })

  it('rejects invalid planned dates before querying PostgreSQL', async () => {
    const queryCount = server.queries.length
    const invalidStart = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Invalid date', startDate: '2026-02-30' }),
    })
    const invalidDue = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Invalid deadline',
        dueAt: '2026-02-30T09:30:00.000Z',
      }),
    })

    assert.equal(invalidStart.status, 400)
    assert.equal(invalidDue.status, 400)
    assert.equal(server.queries.length, queryCount)
  })

  it('rejects invalid input and does not issue a database query', async () => {
    const queryCount = server.queries.length
    const response = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: '   ' }),
    })

    assert.equal(response.status, 400)
    assert.equal(server.queries.length, queryCount)
  })

  it('updates and archives an owned task without changing its personal scope', async () => {
    const start = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'in_progress' }),
    })
    const complete = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'done' }),
    })
    const reopen = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'todo' }),
    })
    const archive = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'DELETE',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
      },
    })

    assert.equal(start.status, 200)
    assert.equal(complete.status, 200)
    assert.equal(reopen.status, 200)
    assert.equal(archive.status, 204)
    const statusQueries = server.queries.filter(
      (query) =>
        query.text.includes('UPDATE tasks') &&
        query.text.includes('completed_at = CASE'),
    )
    const archiveQuery = server.queries.find(
      (query) =>
        query.text.includes('UPDATE tasks') &&
        query.text.includes('archived_at = now()'),
    )
    assert.equal(statusQueries.length, 3)
    assert.ok(archiveQuery)
    assert.deepEqual(statusQueries.map((query) => query.values[2]), [
      'in_progress',
      'done',
      'todo',
    ])
    assert.ok(statusQueries.every((query) => query.values[0] === ownTaskId))
    assert.ok(statusQueries.every((query) => query.values[1] === user.id))
    assert.match(statusQueries[0].text, /status <> 'in_progress'/)
    assert.match(statusQueries[1].text, /COALESCE\(completed_at, now\(\)\)/)
    assert.match(statusQueries[2].text, /ELSE completed_at/)
    assert.equal(archiveQuery.values[0], ownTaskId)
    assert.equal(archiveQuery.values[1], user.id)
    assert.match(archiveQuery.text, /owner_user_id = \$2/)
  })

  it('does not disclose or update tasks outside the authenticated owner scope', async () => {
    const read = await fetch(`${server.baseUrl}/api/tasks/${otherTaskId}`, {
      headers: { Cookie: server.cookie },
    })
    const update = await fetch(`${server.baseUrl}/api/tasks/${otherTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Attempted change' }),
    })

    assert.equal(read.status, 404)
    assert.equal(update.status, 404)
    const scopedQueries = server.queries.filter(
      (query) =>
        query.values[0] === otherTaskId &&
        (query.text.includes('FROM tasks task') ||
          query.text.includes('UPDATE tasks')),
    )
    assert.equal(scopedQueries.length, 2)
    assert.ok(scopedQueries.every((query) => query.values[1] === user.id))
    assert.ok(scopedQueries.every((query) => /owner_user_id = \$2/.test(query.text)))
  })
})
