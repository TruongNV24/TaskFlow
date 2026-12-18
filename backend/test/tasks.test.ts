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
const ownProjectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976531'
const projectParentTaskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
const projectChildTaskId = 'a27f8fa0-7f6b-4df2-85a4-bab57e976531'
const frontendOrigin = 'http://localhost:5173'
const pastStartDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10)
const pastDueAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()
const futureStartDate = new Date(Date.now() + 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10)
const futureDueAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString()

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
    project_id: null,
    parent_task_id: null,
    child_count: 0,
    labels: [],
  }
  const project = {
    id: ownProjectId,
    name: 'Personal project',
    description: null,
    start_date: null,
    due_at: null,
    status: 'active',
    completed_at: null,
    created_at: '2026-10-27T00:00:00.000Z',
    updated_at: '2026-10-27T00:00:00.000Z',
    task_total: 1,
    task_completed: 0,
    progress: 0,
  }
  const projectTasks = [
    { ...task, id: projectParentTaskId, project_id: ownProjectId, parent_task_id: null, child_count: 1 },
    { ...task, id: projectChildTaskId, project_id: ownProjectId, parent_task_id: projectParentTaskId, child_count: 0 },
  ]
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values })
      if (text.includes('SELECT p.id') && text.includes('FROM projects p')) {
        return { rows: [project], rowCount: 1 }
      }
      if (text.includes('INSERT INTO projects')) {
        return { rows: [project], rowCount: 1 }
      }
      if (text.includes('parent_archived_at') && text.includes('archived_at IS NOT NULL')) {
        return values[0] === ownTaskId && values[1] === user.id
          ? {
              rows: [{
                archived_at: new Date('2026-11-10T12:00:00.123Z'),
                parent_archived_at: null,
                project_archived_at: null,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('JOIN projects project') && text.includes('FROM tasks task')) {
        return { rows: projectTasks, rowCount: projectTasks.length }
      }
      if (text.includes('SELECT id FROM projects')) {
        return values[0] === ownProjectId && values[1] === user.id
          ? { rows: [{ id: ownProjectId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id FROM tasks') && text.includes('project_id = $2')) {
        return values[0] === projectParentTaskId &&
          values[1] === ownProjectId &&
          values[2] === user.id
          ? { rows: [{ id: projectParentTaskId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id FROM tasks') && text.includes('project_id IS NULL')) {
        return values[0] === ownTaskId && values[1] === user.id
          ? { rows: [{ id: ownTaskId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT parent.id') && text.includes('FROM tasks parent')) {
        return values[1] === projectParentTaskId &&
          values[2] === ownProjectId &&
          values[3] === user.id
          ? { rows: [{ id: projectParentTaskId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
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
        const isProjectTask = /project_id, parent_task_id\s*\)/.test(text)
        return {
          rows: [{
            ...task,
            project_id: isProjectTask ? values[7] ?? null : null,
            parent_task_id: isProjectTask ? values[8] ?? null : values[7] ?? null,
          }],
          rowCount: 1,
        }
      }
      const taskId = values[0]
      const ownerId = text.includes('owner_user_id = $2') ? values[1] : undefined
      if (text.includes('SELECT project_id') && text.includes('FROM tasks')) {
        return taskId === ownTaskId && ownerId === user.id
          ? {
              rows: [{
                project_id: null,
                status: 'todo',
                start_date: pastStartDate,
                due_at: pastDueAt,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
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
        query.text.includes('LIMIT $6'),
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
    assert.equal(listQuery.values[4], false)
    assert.equal(listQuery.values[5], 10)
    assert.equal(listQuery.values[6], 10)
    assert.match(listQuery.text, /task\.due_at < now\(\)/)
    assert.match(listQuery.text, /END NOT IN \('done', 'cancelled'\)/)
    assert.match(listQuery.text, /JOIN project_access_memberships access/)
    assert.match(listQuery.text, /assignment\.assignment_kind = 'team'/)
    assert.match(listQuery.text, /assignment\.team_id/)
    assert.match(listQuery.text, /member\.left_at IS NULL/)
    assert.match(listQuery.text, /task\.parent_task_id IS NOT NULL/)
    assert.match(listQuery.text, /team\.project_team_leader_user_id = assignment\.user_id/)
  })

  it('lists archived personal tasks only when requested', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks?archived=true`, {
      headers: { Cookie: server.cookie },
    })
    assert.equal(response.status, 200)
    const query = server.queries
      .slice()
      .reverse()
      .find((entry) => entry.text.includes('FROM tasks task') && entry.text.includes('LIMIT $'))
    assert.ok(query)
    assert.match(query.text, /task\.archived_at IS NOT NULL/)
    assert.equal(query.values[4], true)
  })

  it('restores an archived personal task and its cascade without round-tripping timestamp precision', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}/restore`, {
      method: 'POST',
      headers: { Cookie: server.cookie, Origin: frontendOrigin },
    })

    assert.equal(response.status, 204, await response.clone().text())
    const restoreQuery = server.queries
      .slice()
      .reverse()
      .find((entry) => entry.text.includes('WITH RECURSIVE task_tree'))
    assert.ok(restoreQuery)
    assert.deepEqual(restoreQuery.values, [ownTaskId, user.id])
    assert.match(restoreQuery.text, /root\.archived_at FROM tasks root/)
    assert.match(restoreQuery.text, /child\.archived_at = \(/)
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

  it('creates a personal task under an active task owned by the signed-in user', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Personal child task',
        parentTaskId: ownTaskId,
      }),
    })
    const result = await response.json()

    assert.equal(response.status, 201)
    assert.equal(result.task.parent_task_id, ownTaskId)
    const insert = server.queries
      .slice()
      .reverse()
      .find((query) => query.text.includes('INSERT INTO tasks'))
    assert.ok(insert)
    assert.equal(insert.values[7], ownTaskId)
    assert.match(insert.text, /created_by_user_id, owner_user_id, parent_task_id/)
  })

  it('lists project task hierarchies and rejects a parent outside the project', async () => {
    const projectResponse = await fetch(`${server.baseUrl}/api/tasks/projects`, {
      headers: { Cookie: server.cookie },
    })
    const projectResult = await projectResponse.json()
    assert.equal(projectResponse.status, 200)
    assert.equal(projectResult.projects[0].id, ownProjectId)

    const taskResponse = await fetch(
      `${server.baseUrl}/api/tasks/projects/${ownProjectId}/tasks`,
      { headers: { Cookie: server.cookie } },
    )
    const taskResult = await taskResponse.json()
    assert.equal(taskResponse.status, 200)
    assert.deepEqual(
      taskResult.tasks.map((projectTask: { id: string; parent_task_id: string | null }) => [
        projectTask.id,
        projectTask.parent_task_id,
      ]),
      [
        [projectParentTaskId, null],
        [projectChildTaskId, projectParentTaskId],
      ],
    )

    const insertCountBefore = server.queries.filter((query) =>
      query.text.includes('INSERT INTO tasks'),
    ).length
    const invalidParentResponse = await fetch(
      `${server.baseUrl}/api/tasks/projects/${ownProjectId}/tasks`,
      {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Child with invalid parent',
          parentTaskId: otherTaskId,
        }),
      },
    )
    assert.equal(invalidParentResponse.status, 400)
    assert.equal(
      server.queries.filter((query) => query.text.includes('INSERT INTO tasks')).length,
      insertCountBefore,
    )

    const childResponse = await fetch(
      `${server.baseUrl}/api/tasks/projects/${ownProjectId}/tasks`,
      {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Child with valid parent',
          parentTaskId: projectParentTaskId,
        }),
      },
    )
    const childResult = await childResponse.json()
    assert.equal(childResponse.status, 201)
    assert.equal(childResult.task.parent_task_id, projectParentTaskId)
  })

  it('creates a personal project with lifecycle fields in a valid insert statement', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks/projects`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Completed project',
        status: 'completed',
        startDate: futureStartDate,
        dueAt: futureDueAt,
      }),
    })
    assert.equal(response.status, 201)
    const insert = server.queries
      .slice()
      .reverse()
      .find((query) => query.text.includes('INSERT INTO projects'))
    assert.ok(insert)
    assert.match(insert.text, /group_id, status, completed_at\s*\)/)
    assert.equal(insert.values[0], 'Completed project')
    assert.equal(insert.values[5], 'completed')
    assert.equal(insert.values[2], futureStartDate)
    assert.equal(insert.values[3], futureDueAt)
  })

  it('rejects personal projects with past start dates or an end before the start', async () => {
    const pastStart = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const laterStart = new Date(Date.now() + 72 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const earlierEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const createProject = (body: Record<string, unknown>) =>
      fetch(`${server.baseUrl}/api/tasks/projects`, {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    const past = await createProject({
      name: 'Past project',
      startDate: pastStart,
      dueAt: futureDueAt,
    })
    const inverted = await createProject({
      name: 'Inverted project',
      startDate: laterStart,
      dueAt: earlierEnd,
    })

    assert.equal(past.status, 400)
    assert.equal(inverted.status, 400)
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
        startDate: futureStartDate,
        dueAt: futureDueAt,
      }),
    })
    assert.equal(response.status, 201)

    const insert = server.queries
      .slice()
      .reverse()
      .find((query) => query.text.includes('INSERT INTO tasks'))
    assert.ok(insert)
    assert.equal(insert.values[4], futureStartDate)
    assert.equal(insert.values[5], futureDueAt)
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
      body: JSON.stringify({
        startDate: futureStartDate,
        dueAt: futureDueAt,
      }),
    })
    assert.equal(update.status, 200, await update.text())

    const query = server.queries
      .slice()
      .reverse()
      .find((entry) => entry.text.includes('start_date = $3::date'))
    assert.ok(query)
    assert.deepEqual(query.values, [
      ownTaskId,
      user.id,
      futureStartDate,
      futureDueAt,
    ])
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

  it('allows unrelated edits to preserve an existing past schedule', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Updated legacy task',
        startDate: pastStartDate,
        dueAt: pastDueAt,
      }),
    })

    assert.equal(response.status, 200)
  })

  it('rejects past and inverted schedules for personal and project task creation', async () => {
    const queryCount = server.queries.length
    const laterStartDate = new Date(Date.now() + 72 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const earlierDueAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const personalStart = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Past start', startDate: pastStartDate }),
    })
    const personalDue = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Past due', dueAt: pastDueAt }),
    })
    const invertedPersonal = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Inverted personal schedule',
        startDate: laterStartDate,
        dueAt: earlierDueAt,
      }),
    })
    const projectChild = await fetch(
      `${server.baseUrl}/api/tasks/projects/${ownProjectId}/tasks`,
      {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Past project child',
          startDate: pastStartDate,
          parentTaskId: projectParentTaskId,
        }),
      },
    )
    const invertedProjectChild = await fetch(
      `${server.baseUrl}/api/tasks/projects/${ownProjectId}/tasks`,
      {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Inverted project child',
          startDate: laterStartDate,
          dueAt: earlierDueAt,
          parentTaskId: projectParentTaskId,
        }),
      },
    )

    assert.equal(personalStart.status, 400)
    assert.equal(personalDue.status, 400)
    assert.equal(projectChild.status, 400)
    assert.equal(invertedPersonal.status, 400)
    assert.equal((await invertedPersonal.json()).error, 'invalid_task_time')
    assert.equal(invertedProjectChild.status, 400)
    assert.equal(server.queries.length, queryCount)
  })

  it('rejects edits that change a task to an inverted schedule', async () => {
    const laterStartDate = new Date(Date.now() + 72 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const response = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        startDate: laterStartDate,
        dueAt: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
      }),
    })

    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'invalid_task_time')
  })

  it('accepts a due time on the same local calendar date with a UTC offset', async () => {
    const utcPlusSevenMinutes = 7 * 60
    const localTomorrow = new Date(Date.now() + utcPlusSevenMinutes * 60_000)
    localTomorrow.setUTCDate(localTomorrow.getUTCDate() + 1)
    const startDate = localTomorrow.toISOString().slice(0, 10)
    const dueAt = `${startDate}T00:15:00+07:00`
    const response = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Same local-day schedule',
        startDate,
        dueAt,
      }),
    })

    assert.equal(response.status, 201)
    const insert = server.queries
      .slice()
      .reverse()
      .find((query) => query.text.includes('INSERT INTO tasks'))
    assert.ok(insert)
    assert.equal(insert.values[4], startDate)
    assert.equal(insert.values[5], dueAt)
  })

  it('allows editing a task title when the submitted status matches its derived status', async () => {
    const response = await fetch(`${server.baseUrl}/api/tasks/${ownTaskId}`, {
      method: 'PATCH',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Updated parent title', status: 'todo' }),
    })

    assert.equal(response.status, 200)
    assert.equal(
      server.queries.some((query) =>
        query.text.includes('SELECT 1 FROM tasks') &&
        query.text.includes('parent_task_id = $1'),
      ),
      false,
    )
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
    const ambiguousDue = await fetch(`${server.baseUrl}/api/tasks`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: 'Deadline without timezone',
        dueAt: '2026-11-18T09:30',
      }),
    })

    assert.equal(invalidStart.status, 400)
    assert.equal(invalidDue.status, 400)
    assert.equal(ambiguousDue.status, 400)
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
    assert.ok(statusQueries.length >= 3)
    assert.ok(archiveQuery)
    assert.deepEqual(statusQueries.slice(-3).map((query) => query.values[2]), [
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
          query.text.includes('SELECT project_id') ||
          query.text.includes('UPDATE tasks')),
    )
    assert.equal(scopedQueries.length, 2)
    assert.ok(scopedQueries.every((query) => query.values[1] === user.id))
    assert.ok(scopedQueries.every((query) => /owner_user_id = \$2/.test(query.text)))
  })
})
