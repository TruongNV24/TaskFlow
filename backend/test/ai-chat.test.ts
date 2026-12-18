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
const otherUser: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976532',
  email: 'ai-chat-other@example.test',
  displayName: 'Other AI Chat User',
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
  personalTaskUpdateCount: number
  otherCookie: string
  setPersonalTasks(tasks: PersonalTaskFixture[]): void
  setQueryFailure(value: boolean): void
  close(): Promise<void>
}

interface PersonalTaskFixture {
  id: string
  title: string
  description: string | null
  due_at: string | null
  priority: 'low' | 'medium' | 'high' | 'urgent'
  updated_at: string
  start_date: string | null
  owner_user_id: string
  status: string
}

async function startTestServer(
  aiChatComplete: AiChatCompletion = async () => 'Done',
): Promise<TestServer> {
  const queries: QueryLog[] = []
  const completions: AiChatRequest[] = []
  let taskInsertCount = 0
  let personalTaskUpdateCount = 0
  let queryFailure = false
  let personalTasks: PersonalTaskFixture[] = []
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
      if (text.includes('UPDATE tasks') && text.includes('owner_user_id')) {
        personalTaskUpdateCount += 1
        const task = personalTasks.find(
          (item) => item.id === values[0] && item.owner_user_id === values[1],
        )
        if (!task || task.updated_at !== values[2]) {
          return { rows: [], rowCount: 0 }
        }
        if (values[3]) task.title = String(values[4])
        if (values[5]) task.description = values[6] as string | null
        if (values[7]) task.due_at = values[8] as string | null
        if (values[9]) task.priority = values[10] as PersonalTaskFixture['priority']
        task.updated_at = new Date(Date.parse(task.updated_at) + 1000).toISOString()
        return {
          rows: [{
            ...task,
            started_at: null,
            completed_at: null,
            created_at: '2026-01-01T00:00:00.000Z',
            project_id: null,
            parent_task_id: null,
            child_count: 0,
            labels: [],
          }],
          rowCount: 1,
        }
      }
      if (
        text.includes('FROM tasks') &&
        text.includes('lower(title) = lower($1)')
      ) {
        return {
          rows: personalTasks.filter(
            (task) =>
              task.owner_user_id === values[1] &&
              task.title.toLocaleLowerCase() ===
                String(values[0]).toLocaleLowerCase(),
          ).slice(0, 6),
          rowCount: personalTasks.length,
        }
      }
      if (
        text.includes('FROM tasks') &&
        text.includes('id = $1 AND owner_user_id = $2')
      ) {
        return {
          rows: personalTasks.filter(
            (task) =>
              task.id === values[0] && task.owner_user_id === values[1],
          ),
          rowCount: 1,
        }
      }
      if (text.includes('WITH eligible_tasks')) {
        return {
          rows: [{
            total: 3,
            completed: 1,
            incomplete: 2,
            overdue: 1,
            upcoming: 1,
            tasks: [{ id: 'task-1', title: 'Review release', assignment_type: 'personal' }],
          }],
          rowCount: 1,
        }
      }
      if (text.includes('total_task_count')) {
        return {
          rows: [{
            id: 'project-1',
            name: 'TaskFlow',
            is_project_manager: true,
            project_role: 'Project Manager',
            total_task_count: 4,
            completed_task_count: 2,
            progress_percent: 50,
            incomplete_count: 2,
            overdue_count: 1,
            total_count: 1,
            managed_project_count: 1,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('personal_team_role')) {
        return {
          rows: [{
            team_id: 'personal-team-16',
            team_name: 'Nhóm 16',
            personal_team_role: 'Team Member',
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
            project_name: 'TaskFlow',
            team_name: 'Nhóm phát triển phần mềm',
            is_project_team_leader: false,
            project_member_count: 2,
            project_members: [
              {
                display_name: 'Project member 1',
                project_team_role: 'Project Team Leader',
              },
              {
                display_name: 'Project member 2',
                project_team_role: 'Project Team Member',
              },
            ],
            project_members_truncated: false,
            pending_count: 1,
            completed_count: 6,
            assignment_total: 12,
            incomplete_count: 6,
            overdue_count: 1,
            task_details_truncated: true,
            progress_percent: 50,
            tasks: [{ id: 'task-2', assignment_status: 'PENDING' }],
            member_workloads: {
              member_total: 2,
              member_details_truncated: false,
              members: [
                { display_name: 'Team member 1', incomplete_count: 1 },
                { display_name: 'Team member 2', incomplete_count: 1 },
              ],
            },
            total_count: 1,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('AS project_team_role')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM notifications')) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Pool

  const authService: AuthService = {
    async authenticate(email, password) {
      return password === 'test-password'
        ? email === user.email
          ? user
          : email === otherUser.email
            ? otherUser
            : null
        : null
    },
    async findActiveUser(userId) {
      return userId === user.id ? user : userId === otherUser.id ? otherUser : null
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
  const otherLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      Origin: frontendOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email: otherUser.email,
      password: 'test-password',
    }),
  })
  assert.equal(otherLogin.status, 200)
  const otherCookie = otherLogin.headers.get('set-cookie')?.split(';')[0]
  assert.ok(otherCookie)

  return {
    baseUrl,
    cookie,
    queries,
    completions,
    get taskInsertCount() {
      return taskInsertCount
    },
    get personalTaskUpdateCount() {
      return personalTaskUpdateCount
    },
    otherCookie,
    setPersonalTasks(tasks) {
      personalTasks = tasks.map((task) => ({ ...task }))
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

function personalTask(
  overrides: Partial<PersonalTaskFixture> = {},
): PersonalTaskFixture {
  return {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976540',
    title: 'Test Agent 1',
    description: 'Original description',
    due_at: null,
    priority: 'medium',
    updated_at: '2026-12-01T10:00:00.000Z',
    start_date: null,
    owner_user_id: user.id,
    status: 'todo',
    ...overrides,
  }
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
    assert.match(server.queries[0]?.text ?? '', /count\(\*\) FILTER \(WHERE user_status = 'done'\)/)
    assert.match(server.queries[0]?.text ?? '', /count\(\*\) FILTER \(WHERE user_status NOT IN \('done', 'cancelled'\)\)/)
    assert.match(server.queries[0]?.text ?? '', /due_at >= now\(\).*interval '7 days'/s)
    assert.match(server.queries[0]?.text ?? '', /project_access_memberships/)
    assert.deepEqual(server.completions[0]?.taskflowContext?.userWorkload, {
      total: 3,
      completed: 1,
      incomplete: 2,
      overdue: 1,
      upcoming: 1,
      tasks: [{ id: 'task-1', title: 'Review release', assignment_type: 'personal' }],
      taskDetailsTruncated: true,
    })
    assert.equal(
      server.completions[0]?.taskflowContext?.accessibleProjects,
      undefined,
    )
    assert.equal(
      server.completions[0]?.taskflowContext?.projectParticipatingTeams,
      undefined,
    )
    const workload = server.completions[0]?.taskflowContext?.userWorkload
    assert.equal(workload?.completed + workload?.incomplete, workload?.total)
    assert.ok(workload?.overdue <= workload.incomplete)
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
    assert.match(query?.text ?? '', /count\(\*\) FILTER \(\s*WHERE task\.status <> 'cancelled'/s)
    assert.match(query?.text ?? '', /count\(\*\) FILTER \(WHERE task\.status = 'done'\)/)
    assert.match(query?.text ?? '', /round\(counts\.task_completed::numeric \* 100 \/ counts\.task_total\)/)
    assert.equal(
      server.completions.at(-1)?.taskflowContext?.accessibleProjects?.[0]
        ?.progress_percent,
      50,
    )
    assert.equal(
      server.completions.at(-1)?.taskflowContext?.managedProjects?.[0]
        ?.project_role,
      'Project Manager',
    )
    const project =
      server.completions.at(-1)?.taskflowContext?.accessibleProjects?.[0]
    assert.equal(
      Number(project?.completed_task_count) +
        Number(project?.incomplete_count),
      project?.total_task_count,
    )
    assert.ok(Number(project?.overdue_count) <= Number(project?.incomplete_count))
    assert.equal(server.completions.at(-1)?.taskflowContext?.userWorkload, undefined)
  })

  it('limits Team data and member workloads to a user participating in that project Team or its Project Manager', async () => {
    server.queries.length = 0
    const response = await ask(server, 'What tasks are assigned to my team?')

    assert.equal(response.status, 200)
    assert.equal(server.queries.length, 3)
    const query = server.queries.find(({ text }) =>
      text.includes('member_workloads'),
    )
    assert.ok(query)
    assert.deepEqual(query?.values, [user.id])
    assert.match(query?.text ?? '', /current_member\.team_id = project_team\.team_id/)
    assert.match(query?.text ?? '', /current_member\.user_id = \$1/)
    assert.match(query?.text ?? '', /project\.project_manager_user_id = \$1/)
    assert.match(query?.text ?? '', /project_team\.project_team_leader_user_id = \$1/)
    assert.match(query?.text ?? '', /project_member_summary\.member_count/)
    assert.match(query?.text ?? '', /project_member\.left_at IS NULL/)
    assert.match(query?.text ?? '', /Project Team Leader/)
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
    assert.match(query?.text ?? '', /count\(DISTINCT task\.id\)::integer AS assignment_total/)
    assert.match(query?.text ?? '', /count\(DISTINCT task\.id\) FILTER \(\s*WHERE assignment\.status <> 'COMPLETED'/s)
    const team =
      server.completions.at(-1)?.taskflowContext?.projectParticipatingTeams?.[0]
    assert.equal(team?.progress_percent, 50)
    assert.equal(team?.task_details_truncated, true)
    assert.equal(
      Number(team?.completed_count) + Number(team?.incomplete_count),
      team?.assignment_total,
    )
    assert.ok(Number(team?.overdue_count) <= Number(team?.incomplete_count))
    assert.equal(
      server.completions.at(-1)?.taskflowContext?.accessibleProjects,
      undefined,
    )
  })

  it('keeps personal Team membership separate from project Team participation and project role', async () => {
    server.queries.length = 0
    const personalResponse = await ask(server, 'Which Teams do I belong to?')
    assert.equal(personalResponse.status, 200)
    const personalContext = server.completions.at(-1)?.taskflowContext
    assert.deepEqual(
      personalContext?.personalTeams?.map(({ team_name }) => team_name),
      ['Nhóm 16'],
    )
    assert.equal(personalContext?.projectParticipatingTeams, undefined)
    assert.equal(personalContext?.projectTeamMemberships, undefined)
    assert.equal(server.queries.length, 1)
    assert.match(server.queries[0]?.text ?? '', /membership\.user_id = \$1/)
    assert.match(server.queries[0]?.text ?? '', /membership\.left_at IS NULL/)

    server.queries.length = 0
    const roleResponse = await ask(server, 'What is my role in TaskFlow?')
    assert.equal(roleResponse.status, 200)
    const roleContext = server.completions.at(-1)?.taskflowContext
    assert.equal(roleContext?.managedProjects?.[0]?.name, 'TaskFlow')
    assert.equal(roleContext?.managedProjects?.[0]?.project_role, 'Project Manager')
    assert.equal(roleContext?.personalTeams, undefined)
    assert.equal(server.queries.length, 1)

    server.queries.length = 0
    const projectResponse = await ask(
      server,
      'Which Teams participate in my TaskFlow project?',
    )
    assert.equal(projectResponse.status, 200)
    const context = server.completions.at(-1)?.taskflowContext
    assert.deepEqual(
      context?.personalTeams?.map(({ team_name }) => team_name),
      ['Nhóm 16'],
    )
    assert.equal(
      context?.personalTeams?.some(
        ({ team_name }) => team_name === 'Nhóm phát triển phần mềm',
      ),
      false,
    )
    assert.equal(context?.managedProjects?.[0]?.name, 'TaskFlow')
    assert.equal(
      context?.managedProjects?.[0]?.project_role,
      'Project Manager',
    )
    assert.equal(
      context?.projectParticipatingTeams?.[0]?.team_name,
      'Nhóm phát triển phần mềm',
    )
    assert.equal(
      context?.projectParticipatingTeams?.[0]?.project_member_count,
      2,
    )
    assert.deepEqual(
      context?.projectParticipatingTeams?.[0]?.project_members,
      [
        {
          display_name: 'Project member 1',
          project_team_role: 'Project Team Leader',
        },
        {
          display_name: 'Project member 2',
          project_team_role: 'Project Team Member',
        },
      ],
    )
    assert.deepEqual(context?.projectTeamMemberships, [])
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

  it('prepares and confirms a multi-field personal task update while preserving unrequested fields', async () => {
    server.setPersonalTasks([
      personalTask({
        due_at: '2027-01-05T05:00:00.000Z',
      }),
    ])
    const response = await ask(
      server,
      'Update Test Agent 1: rename it to Test Agent 2, change the description to "Updated by AI Agent", and set priority to high.',
    )
    const prepared = await response.json()

    assert.equal(response.status, 200)
    assert.equal(prepared.intent, 'UPDATE_PERSONAL_TASK')
    assert.equal(prepared.preview.actionType, 'UPDATE_PERSONAL_TASK')
    assert.deepEqual(prepared.preview.changedFields, [
      'title',
      'description',
      'priority',
    ])
    assert.equal(prepared.preview.currentValues.title, 'Test Agent 1')
    assert.equal(prepared.preview.proposedValues.title, 'Test Agent 2')
    assert.equal(
      prepared.preview.proposedValues.description,
      'Updated by AI Agent',
    )
    assert.equal(prepared.preview.proposedValues.priority, 'high')
    assert.equal(
      prepared.preview.proposedValues.dueAt,
      '2027-01-05T05:00:00.000Z',
    )
    assert.equal(server.personalTaskUpdateCount, 0)

    const confirmed = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    const result = await confirmed.json()
    assert.equal(confirmed.status, 200)
    assert.equal(result.task.title, 'Test Agent 2')
    assert.equal(result.task.description, 'Updated by AI Agent')
    assert.equal(result.task.priority, 'high')
    assert.equal(result.task.due_at, '2027-01-05T05:00:00.000Z')
    assert.equal(server.personalTaskUpdateCount, 1)

    const replay = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(replay.status, 410)
    assert.equal(server.personalTaskUpdateCount, 1)
  })

  it('routes Vietnamese updates for an existing personal task', async () => {
    server.setPersonalTasks([personalTask()])
    const response = await ask(
      server,
      'Cập nhật Test Agent 1: đổi tên thành Test Agent Việt, ưu tiên cao.',
    )
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.intent, 'UPDATE_PERSONAL_TASK')
    assert.equal(result.preview.proposedValues.title, 'Test Agent Việt')
    assert.equal(result.preview.proposedValues.priority, 'high')
    assert.deepEqual(result.preview.changedFields, ['title', 'priority'])
  })

  it('finds an existing task by ID, handles duplicate titles, and reports missing tasks', async () => {
    const updateCount = server.personalTaskUpdateCount
    const first = personalTask()
    const second = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976541',
    })
    server.setPersonalTasks([first, second])
    const ambiguous = await ask(
      server,
      `Update ${first.title}: set priority to high.`,
    )
    const ambiguity = await ambiguous.json()
    assert.equal(ambiguity.preview, undefined)
    assert.match(ambiguity.reply, /nhiều công việc trùng tên/i)
    assert.match(ambiguity.reply, new RegExp(first.id))
    assert.match(ambiguity.reply, new RegExp(second.id))
    assert.equal(server.personalTaskUpdateCount, updateCount)

    const selected = await postAi(server, 'chat', {
      message: `${second.id}`,
      history: [],
      pendingActionToken: ambiguity.pendingActionToken,
    })
    const selectedResult = await selected.json()
    assert.equal(selected.status, 200)
    assert.equal(selectedResult.preview.taskId, second.id)
    assert.equal(selectedResult.preview.proposedValues.priority, 'high')

    server.setPersonalTasks([first])
    const byId = await ask(
      server,
      `Update ${first.id}: set priority to low.`,
    )
    const idPreview = await byId.json()
    assert.equal(idPreview.preview.taskId, first.id)
    assert.equal(idPreview.preview.proposedValues.priority, 'low')

    const missing = await ask(
      server,
      'Update Missing task title: set priority to low.',
    )
    const missingResult = await missing.json()
    assert.equal(missingResult.preview, undefined)
    assert.match(missingResult.reply, /không tìm thấy/i)
  })

  it('clarifies ambiguous dates, parses UTC+7 dates, and does not invent deadlines', async () => {
    server.setPersonalTasks([
      personalTask({
        due_at: null,
      }),
    ])
    const ambiguous = await postAi(server, 'chat', {
      message: 'Update Test Agent 1: change due date to 12/11/2027.',
      history: [],
      timezoneOffsetMinutes: -420,
    })
    const clarification = await ambiguous.json()
    assert.equal(clarification.preview, undefined)
    assert.match(clarification.reply, /ngày tháng chưa rõ/i)

    const clarified = await postAi(server, 'chat', {
      message: '12 giờ ngày mai',
      history: [],
      pendingActionToken: clarification.pendingActionToken,
      timezoneOffsetMinutes: -420,
    })
    const clarifiedResult = await clarified.json()
    assert.equal(clarifiedResult.preview.proposedValues.dueAt !== null, true)
    assert.equal(new Date(clarifiedResult.preview.proposedValues.dueAt).getUTCHours(), 5)

    const localTomorrow = new Date(Date.now() + 420 * 60_000)
    localTomorrow.setUTCDate(localTomorrow.getUTCDate() + 1)
    const expectedMidnight = new Date(
      Date.UTC(
        localTomorrow.getUTCFullYear(),
        localTomorrow.getUTCMonth(),
        localTomorrow.getUTCDate(),
        0,
        30,
      ) -
        420 * 60_000,
    ).toISOString()
    const midnight = await postAi(server, 'chat', {
      message: 'Update Test Agent 1: change due date to 00:30 tomorrow.',
      history: [],
      timezoneOffsetMinutes: -420,
    })
    const midnightResult = await midnight.json()
    assert.equal(
      midnightResult.preview.proposedValues.dueAt,
      expectedMidnight,
    )

    const withoutDate = await ask(
      server,
      'Update Test Agent 1: set priority to low.',
    )
    const noDateResult = await withoutDate.json()
    assert.equal(noDateResult.preview.proposedValues.dueAt, null)
    assert.deepEqual(noDateResult.preview.changedFields, ['priority'])
  })

  it('rejects confirmation when the target task changed after the preview', async () => {
    const updateCount = server.personalTaskUpdateCount
    const original = personalTask()
    server.setPersonalTasks([original])
    const response = await ask(
      server,
      'Update Test Agent 1: set priority to high.',
    )
    const prepared = await response.json()
    server.setPersonalTasks([
      personalTask({
        priority: 'low',
        updated_at: '2026-12-01T10:00:01.000Z',
      }),
    ])

    const confirmed = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(confirmed.status, 409)
    assert.equal(server.personalTaskUpdateCount, updateCount)
  })

  it('invalidates edited and cancelled update tokens and enforces owner and expiry checks', async () => {
    const updateCount = server.personalTaskUpdateCount
    server.setPersonalTasks([personalTask()])
    const first = await ask(
      server,
      'Update Test Agent 1: set priority to high.',
    )
    const prepared = await first.json()
    const oldToken = prepared.preview.confirmationToken
    const edited = await postAi(server, 'prepare', {
      message: 'Change the pending task: priority low',
      pendingActionToken: oldToken,
    })
    const editedResult = await edited.json()
    assert.equal(edited.status, 200)
    assert.equal(editedResult.preview.proposedValues.priority, 'low')
    assert.notEqual(editedResult.preview.confirmationToken, oldToken)
    const oldConfirmation = await postAi(server, 'confirm', {
      confirmationToken: oldToken,
    })
    assert.equal(oldConfirmation.status, 410)

    const otherUserConfirm = await fetch(
      `${server.baseUrl}/api/ai/confirm`,
      {
        method: 'POST',
        headers: {
          Origin: frontendOrigin,
          Cookie: server.otherCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          confirmationToken: editedResult.preview.confirmationToken,
        }),
      },
    )
    assert.equal(otherUserConfirm.status, 403)

    const cancelled = await postAi(server, 'cancel', {
      confirmationToken: editedResult.preview.confirmationToken,
    })
    assert.equal(cancelled.status, 200)
    const cancelledConfirm = await postAi(server, 'confirm', {
      confirmationToken: editedResult.preview.confirmationToken,
    })
    assert.equal(cancelledConfirm.status, 410)
    assert.equal(server.personalTaskUpdateCount, updateCount)

    const otherTaskAccess = await fetch(`${server.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        Origin: frontendOrigin,
        Cookie: server.otherCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: `Update ${personalTask().id}: set priority to high.`,
        history: [],
      }),
    })
    const otherTaskResult = await otherTaskAccess.json()
    assert.equal(otherTaskResult.preview, undefined)
    assert.match(otherTaskResult.reply, /không tìm thấy/i)

    const expiring = await ask(
      server,
      'Update Test Agent 1: set priority to high.',
    )
    const expiringResult = await expiring.json()
    const originalNow = Date.now
    try {
      Date.now = () => originalNow() + 11 * 60 * 1000
      const expiredConfirm = await postAi(server, 'confirm', {
        confirmationToken: expiringResult.preview.confirmationToken,
      })
      assert.equal(expiredConfirm.status, 410)
    } finally {
      Date.now = originalNow
    }
    assert.equal(server.personalTaskUpdateCount, updateCount)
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
