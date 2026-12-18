import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AiChatCompletion, AiChatRequest } from '../src/ai-chat-routes.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const user: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
  email: 'ai-chat@example.test',
  displayName: 'AI Chat User',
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
  completions: AiChatRequest[]
  taskInsertCount: number
  setQueryFailure(value: boolean): void
  close(): Promise<void>
}

async function startTestServer(
  aiChatComplete: AiChatCompletion = async () => 'Done',
): Promise<TestServer> {
  const queries: QueryLog[] = []
  const completions: AiChatRequest[] = []
  let taskInsertCount = 0
  let queryFailure = false
  const pool = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values })
      if (queryFailure) {
        throw new Error('Simulated TaskFlow context query failure.')
      }
      if (text.includes('INSERT INTO tasks')) {
        taskInsertCount += 1
        return {
          rows: [{
            id: `agent-task-${taskInsertCount}`,
            title: values[0],
            description: values[1],
            status: values[2],
            priority: values[3],
            start_date: values[4],
            due_at: values[5],
            started_at: null,
            completed_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            project_id: null,
            parent_task_id: values[7],
            child_count: 0,
            labels: [],
          }],
          rowCount: 1,
        }
      }
      if (text.includes('WITH eligible_tasks')) {
        return {
          rows: [{
            incomplete: 2,
            overdue: 1,
            upcoming: 1,
            tasks: [{ id: 'task-1', title: 'Review release', assignment_type: 'personal' }],
          }],
          rowCount: 1,
        }
      }
      if (text.includes('active_task_count')) {
        return {
          rows: [{
            id: 'project-1',
            name: 'Release project',
            active_task_count: 4,
            completed_task_count: 2,
            progress_percent: 50,
            incomplete_count: 1,
            overdue_count: 1,
            total_count: 1,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('member_workloads')) {
        return {
          rows: [{
            project_id: 'project-1',
            team_id: 'team-1',
            team_name: 'Release team',
            is_team_leader: true,
            pending_count: 1,
            completed_count: 6,
            assignment_total: 12,
            task_details_truncated: true,
            progress_percent: 50,
            incomplete_count: 1,
            overdue_count: 1,
            tasks: [{ id: 'task-2', assignment_status: 'PENDING' }],
            member_workloads: {
              member_total: 1,
              member_details_truncated: false,
              members: [{ display_name: 'Team member', incomplete_count: 1 }],
            },
            total_count: 1,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM notifications')) {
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
    aiChatRateLimitMax: 100,
    aiChatComplete: async (input) => {
      completions.push(input)
      return aiChatComplete(input)
    },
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
    completions,
    get taskInsertCount() {
      return taskInsertCount
    },
    setQueryFailure(value) {
      queryFailure = value
    },
    close: async () => {
      server.close()
      await once(server, 'close')
    },
  }
}

async function ask(server: TestServer, message: string) {
  return fetch(`${server.baseUrl}/api/ai/chat`, {
    method: 'POST',
    headers: {
      Origin: frontendOrigin,
      Cookie: server.cookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message, history: [] }),
  })
}

async function postAi(
  server: TestServer,
  path: string,
  body: Record<string, unknown>,
) {
  return fetch(`${server.baseUrl}/api/ai/${path}`, {
    method: 'POST',
    headers: {
      Origin: frontendOrigin,
      Cookie: server.cookie,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

describe('AI TaskFlow context', () => {
  let server: TestServer

  before(async () => {
    server = await startTestServer()
  })

  after(async () => {
    await server.close()
  })

  it('uses authenticated personal task data and the dashboard counting rules', async () => {
    const response = await ask(server, 'How many tasks do I need to complete?')

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 1)
    assert.deepEqual(server.queries[0]?.values, [user.id])
    assert.match(server.queries[0]?.text ?? '', /task\.archived_at IS NULL/)
    assert.match(server.queries[0]?.text ?? '', /task\.status <> 'cancelled'/)
    assert.match(server.queries[0]?.text ?? '', /child\.archived_at IS NULL/)
    assert.match(server.queries[0]?.text ?? '', /task\.owner_user_id = \$1/)
    assert.match(server.queries[0]?.text ?? '', /assignment\.unassigned_at IS NULL/)
    assert.match(server.queries[0]?.text ?? '', /assignment\.user_id = \$1/)
    assert.match(server.queries[0]?.text ?? '', /assignment\.status = 'completed'/)
    assert.match(server.queries[0]?.text ?? '', /assignment\.status IN \('in_progress', 'blocked'\)/)
    assert.match(server.queries[0]?.text ?? '', /due_at >= now\(\).*interval '7 days'/s)
    assert.match(server.queries[0]?.text ?? '', /project_access_memberships/)
    assert.deepEqual(server.completions[0]?.taskflowContext?.userWorkload, {
      incomplete: 2,
      overdue: 1,
      upcoming: 1,
      tasks: [{ id: 'task-1', title: 'Review release', assignment_type: 'personal' }],
      taskDetailsTruncated: true,
    })
    assert.equal(server.completions[0]?.taskflowContext?.projects, undefined)
    assert.equal(server.completions[0]?.taskflowContext?.teams, undefined)
  })

  it('retrieves projects only through authorized, active memberships', async () => {
    server.queries.length = 0
    const response = await ask(server, 'Which projects have overdue tasks?')

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 1)
    const query = server.queries[0]
    assert.deepEqual(query?.values, [user.id])
    assert.match(query?.text ?? '', /project_access_memberships/)
    assert.match(query?.text ?? '', /project_memberships/)
    assert.match(query?.text ?? '', /project\.archived_at IS NULL/)
    assert.match(query?.text ?? '', /task\.archived_at IS NULL/)
    assert.match(query?.text ?? '', /NOT IN \('done', 'cancelled'\)/)
    assert.match(query?.text ?? '', /round\(counts\.task_completed::numeric \* 100 \/ counts\.task_total\)/)
    assert.equal(server.completions.at(-1)?.taskflowContext?.projects?.[0]?.progress_percent, 50)
    assert.equal(server.completions.at(-1)?.taskflowContext?.userWorkload, undefined)
  })

  it('limits Team data and member workloads to a user participating in that project Team or its Project Manager', async () => {
    server.queries.length = 0
    const response = await ask(server, 'What tasks are assigned to my team?')

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 1)
    const query = server.queries[0]
    assert.deepEqual(query?.values, [user.id])
    assert.match(query?.text ?? '', /current_member\.team_id = project_team\.team_id/)
    assert.match(query?.text ?? '', /current_member\.user_id = \$1/)
    assert.match(query?.text ?? '', /project\.project_manager_user_id = \$1/)
    assert.match(query?.text ?? '', /project_team\.project_team_leader_user_id = \$1/)
    assert.match(query?.text ?? '', /status IN \('PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED'\)/)
    assert.match(query?.text ?? '', /released_at IS NULL/)
    assert.match(query?.text ?? '', /DISTINCT ON \(assignment\.task_id, assignment\.team_id\)/)
    assert.match(query?.text ?? '', /child\.parent_task_id = parent\.task_id/)
    assert.match(query?.text ?? '', /child\.parent_task_id = task\.id/)
    assert.match(query?.text ?? '', /child\.parent_task_id = task_member\.id/)
    assert.match(query?.text ?? '', /WHERE status IN \('PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED'\)/)
    assert.match(query?.text ?? '', /current_group_member\.left_at IS NULL/)
    assert.match(query?.text ?? '', /team_task\.status <> 'cancelled'/)
    assert.match(query?.text ?? '', /assignment_counts\.assignment_total > 10 AS task_details_truncated/)
    assert.equal(server.completions.at(-1)?.taskflowContext?.teams?.[0]?.progress_percent, 50)
    assert.equal(server.completions.at(-1)?.taskflowContext?.teams?.[0]?.task_details_truncated, true)
    assert.equal(server.completions.at(-1)?.taskflowContext?.projects, undefined)
  })

  it('does not query TaskFlow data for ordinary questions', async () => {
    server.queries.length = 0
    const response = await ask(
      server,
      'Explain project management methods and task prioritization.',
    )

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 0)
    assert.equal(server.completions.at(-1)?.taskflowContext, undefined)
  })

  it('retrieves notifications only for the authenticated recipient when requested', async () => {
    server.queries.length = 0
    const response = await ask(server, 'Do I have any notifications?')

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 1)
    assert.match(server.queries[0]?.text ?? '', /recipient_user_id = \$1/)
    assert.deepEqual(server.queries[0]?.values, [user.id])
    assert.deepEqual(server.completions.at(-1)?.taskflowContext?.notifications, [])
    assert.equal(server.completions.at(-1)?.taskflowContext?.notificationsTruncated, false)
    assert.equal(server.completions.at(-1)?.taskflowContext?.userWorkload, undefined)
  })

  it('does not ask Gemini to guess when TaskFlow context retrieval fails', async () => {
    server.queries.length = 0
    const completionCount = server.completions.length
    server.setQueryFailure(true)

    try {
      const response = await ask(server, 'How many tasks do I need to complete?')
      assert.equal(response.status, 503)
      assert.equal((await response.json()).error, 'taskflow_context_unavailable')
      assert.equal(server.completions.length, completionCount)
    } finally {
      server.setQueryFailure(false)
    }
  })
})

describe('AI personal task Agent', () => {
  let server: TestServer

  before(async () => {
    server = await startTestServer()
  })

  after(async () => {
    await server.close()
  })

  it('asks for a missing title and continues the same pending action when supplied', async () => {
    const first = await ask(server, 'Tạo công việc cá nhân cho tôi')
    const clarification = await first.json()
    assert.equal(first.status, 200)
    assert.equal(clarification.intent, 'CREATE_PERSONAL_TASK')
    assert.equal(clarification.preview, undefined)
    assert.match(clarification.reply, /tên công việc/i)
    assert.equal(server.taskInsertCount, 0)
    assert.equal(typeof clarification.pendingActionToken, 'string')

    const followUp = await postAi(server, 'chat', {
      message: 'Test Agent 1',
      history: [],
      pendingActionToken: clarification.pendingActionToken,
    })
    const result = await followUp.json()
    assert.equal(result.intent, 'EDIT_PENDING_PERSONAL_TASK')
    assert.equal(result.preview.title, 'Test Agent 1')
    assert.equal(result.preview.validationStatus, 'valid')
    assert.equal(server.taskInsertCount, 0)
  })

  it('recognizes a general request to create a task and asks for its title', async () => {
    const response = await ask(server, 'Tôi muốn bạn tạo công việc.')
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.intent, 'CREATE_PERSONAL_TASK')
    assert.equal(result.preview, undefined)
    assert.equal(typeof result.pendingActionToken, 'string')
    assert.match(result.reply, /tên công việc/i)
    assert.equal(server.taskInsertCount, 0)
  })

  it('does not accept a generic command phrase as a title from Gemini output', async () => {
    const modelServer = await startTestServer(async () =>
      JSON.stringify({ title: 'Tạo công việc cá nhân cho tôi' }),
    )
    try {
      const response = await ask(modelServer, 'Tạo công việc cá nhân cho tôi')
      const result = await response.json()
      assert.equal(result.intent, 'CREATE_PERSONAL_TASK')
      assert.equal(result.preview, undefined)
      assert.match(result.reply, /tên công việc/i)
      assert.equal(modelServer.taskInsertCount, 0)
    } finally {
      await modelServer.close()
    }
  })

  it('routes a complete Vietnamese request into a structured preview', async () => {
    const response = await ask(
      server,
      'Tạo công việc cá nhân: Test Agent 1, hạn 12 giờ ngày mai, mức độ ưu tiên thấp.',
    )
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.intent, 'CREATE_PERSONAL_TASK')
    assert.equal(result.preview.title, 'Test Agent 1')
    assert.equal(result.preview.priority, 'low')
    assert.equal(result.preview.validationStatus, 'valid')
    assert.match(result.preview.dueAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.equal(new Date(result.preview.dueAt).getUTCHours(), 12)
    assert.equal(server.taskInsertCount, 0)
  })

  it('routes English personal task requests into structured previews', async () => {
    const response = await ask(
      server,
      'Create a personal task named "Review API" with priority low.',
    )
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.intent, 'CREATE_PERSONAL_TASK')
    assert.equal(result.preview.title, 'Review API')
    assert.equal(result.preview.priority, 'low')
    assert.equal(result.preview.validationStatus, 'valid')
  })

  it('asks for clarification instead of guessing ambiguous or invalid dates', async () => {
    for (const [message, expected] of [
      ['Tạo công việc: Check date, hạn 03/04/2027.', /chưa rõ/i],
      ['Tạo công việc: Check date, hạn 31/02/2027.', /không hợp lệ/i],
    ] as const) {
      const response = await ask(server, message)
      const result = await response.json()
      assert.equal(response.status, 200)
      assert.equal(result.preview, undefined)
      assert.equal(typeof result.pendingActionToken, 'string')
      assert.match(result.reply, expected)
    }
    assert.equal(server.taskInsertCount, 0)
  })

  it('edits the title, due date, and priority of a pending preview and rejects its old token', async () => {
    const first = await ask(server, 'Create a personal task named "Old title".')
    const prepared = await first.json()
    const oldToken = prepared.preview.confirmationToken

    const edited = await postAi(server, 'prepare', {
      message:
        'Change the pending task: tên công việc là Test Agent 1, hạn từ bây giờ cho tới ngày mai, ưu tiên thấp',
      pendingActionToken: oldToken,
      timezoneOffsetMinutes: 0,
    })
    const updated = await edited.json()

    assert.equal(edited.status, 200)
    assert.equal(updated.intent, 'EDIT_PENDING_PERSONAL_TASK')
    assert.equal(updated.preview.title, 'Test Agent 1')
    assert.equal(updated.preview.priority, 'low')
    assert.equal(updated.preview.validationStatus, 'valid')
    assert.notEqual(updated.preview.confirmationToken, oldToken)
    assert.ok(Date.parse(updated.preview.dueAt) > Date.now())

    const oldConfirmation = await postAi(server, 'confirm', {
      confirmationToken: oldToken,
    })
    assert.equal(oldConfirmation.status, 410)
  })

  it('cancels a pending action without inserting a task', async () => {
    const first = await ask(server, 'Create a personal task named "Cancel me".')
    const prepared = await first.json()
    const cancelled = await postAi(server, 'cancel', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(cancelled.status, 200)
    assert.equal((await cancelled.json()).cancelled, true)
    const confirm = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(confirm.status, 410)
    assert.equal(server.taskInsertCount, 0)
  })

  it('creates exactly one task after confirmation and rejects replay', async () => {
    const first = await ask(server, 'Create a personal task named "Confirm once".')
    const prepared = await first.json()
    const token = prepared.preview.confirmationToken
    const confirmed = await postAi(server, 'confirm', { confirmationToken: token })
    assert.equal(confirmed.status, 201)
    const created = await confirmed.json()
    assert.equal(created.task.title, 'Confirm once')
    assert.equal(server.taskInsertCount, 1)

    const replay = await postAi(server, 'confirm', { confirmationToken: token })
    assert.equal(replay.status, 410)
    assert.equal(server.taskInsertCount, 1)
  })

  it('preserves read-only routing and refuses project or Team creation', async () => {
    server.queries.length = 0
    const readOnly = await ask(server, 'How many tasks do I need to complete?')
    assert.equal(readOnly.status, 200)
    assert.equal(server.queries.length, 1)

    for (const message of [
      'Create a project called Release',
      'Tạo nhóm mới tên Engineering',
      'Create a task in my project',
    ]) {
      const response = await ask(server, message)
      const result = await response.json()
      assert.equal(result.intent, 'UNSUPPORTED_ACTION')
      assert.equal(result.preview, undefined)
    }
    assert.equal(server.taskInsertCount, 1)
  })
})
