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
  personalTaskArchiveCount: number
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
  project_id?: string | null
  group_id?: string | null
  archived_at?: string | null
  child_count?: number
}

async function startTestServer(
  aiChatComplete: AiChatCompletion = async () => 'Done',
): Promise<TestServer> {
  const queries: QueryLog[] = []
  const completions: AiChatRequest[] = []
  let taskInsertCount = 0
  let personalTaskUpdateCount = 0
  let personalTaskArchiveCount = 0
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
      if (
        text.includes('expected_matches') &&
        text.includes('WITH RECURSIVE') &&
        text.includes('UPDATE tasks task')
      ) {
        const expectedIds = values[0] as string[]
        const expectedUpdatedAt = values[1] as Array<string | Date>
        const expectedStatuses = values[2] as string[]
        const expectedDueAt = values[3] as Array<string | null>
        const expectedPriorities = values[4] as string[]
        const expectedChildCounts = values[5] as number[]
        const ownerId = values[6]
        const selectedIds = values[7] as string[]
        const selectedUpdatedAt = values[8] as Array<string | Date>
        const selectedChildCounts = values[9] as number[]
        const matchesFilter = (task: PersonalTaskFixture) => {
          if (text.includes("task.status NOT IN ('done', 'cancelled')")) {
            return (
              task.status !== 'done' &&
              task.status !== 'cancelled' &&
              task.due_at !== null &&
              Date.parse(task.due_at) < Date.now()
            )
          }
          if (text.includes("task.status = 'done'")) {
            return task.status === 'done'
          }
          if (text.includes("task.status = 'todo'")) {
            return task.status === 'todo'
          }
          return text.includes("task.priority = 'low'") && task.priority === 'low'
        }
        const currentMatches = personalTasks.filter(
          (task) =>
            task.owner_user_id === ownerId &&
            task.project_id == null &&
            task.group_id == null &&
            task.archived_at == null &&
            matchesFilter(task),
        )
        const iso = (value: string | Date | null) =>
          value === null
            ? null
            : new Date(value).toISOString()
        const snapshotsMatch =
          currentMatches.length === expectedIds.length &&
          currentMatches.every((task) => {
            const index = expectedIds.indexOf(task.id)
            return (
              index >= 0 &&
              iso(task.updated_at) === iso(expectedUpdatedAt[index]) &&
              task.status === expectedStatuses[index] &&
              iso(task.due_at) === iso(expectedDueAt[index] ?? null) &&
              task.priority === expectedPriorities[index] &&
              (task.child_count ?? 0) === expectedChildCounts[index]
            )
          })
        const selectedTasks = selectedIds.map((id) =>
          personalTasks.find((task) => task.id === id),
        )
        const selectionIsCurrent =
          selectedTasks.every(
            (task, index) =>
              task !== undefined &&
              task.owner_user_id === ownerId &&
              task.project_id == null &&
              task.group_id == null &&
              task.archived_at == null &&
              iso(task.updated_at) === iso(selectedUpdatedAt[index]) &&
              (task.child_count ?? 0) === selectedChildCounts[index],
          )
        if (!snapshotsMatch || !selectionIsCurrent || selectedIds.length === 0) {
          return { rows: [], rowCount: 0 }
        }
        const archivedAt = new Date().toISOString()
        for (const task of selectedTasks) {
          if (task) {
            task.archived_at = archivedAt
            personalTaskArchiveCount += 1
          }
        }
        return {
          rows: selectedIds.map((id) => ({ id })),
          rowCount: selectedIds.length,
        }
      }
      if (
        text.includes('WITH RECURSIVE task_tree') &&
        text.includes('UPDATE tasks task') &&
        text.includes('archived_at = now()')
      ) {
        const task = personalTasks.find(
          (item) =>
            item.id === values[0] &&
            item.owner_user_id === values[1] &&
            item.updated_at === values[2] &&
            item.project_id == null &&
            item.group_id == null &&
            item.archived_at == null &&
            (item.child_count ?? 0) === values[3],
        )
        if (!task) return { rows: [], rowCount: 0 }
        personalTaskArchiveCount += 1
        task.archived_at = new Date().toISOString()
        return { rows: [{ id: task.id }], rowCount: 1 }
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
        text.includes('ORDER BY task.created_at, task.id') &&
        text.includes('task.owner_user_id = $1')
      ) {
        const filterMatches = (task: PersonalTaskFixture) => {
          if (text.includes("task.status NOT IN ('done', 'cancelled')")) {
            return (
              task.status !== 'done' &&
              task.status !== 'cancelled' &&
              task.due_at !== null &&
              Date.parse(task.due_at) < Date.now()
            )
          }
          if (text.includes("task.status = 'done'")) {
            return task.status === 'done'
          }
          if (text.includes("task.status = 'todo'")) {
            return task.status === 'todo'
          }
          return text.includes("task.priority = 'low'") && task.priority === 'low'
        }
        const rows = personalTasks.filter(
          (task) =>
            task.owner_user_id === values[0] &&
            task.project_id == null &&
            task.group_id == null &&
            task.archived_at == null &&
            filterMatches(task),
        )
        return { rows, rowCount: rows.length }
      }
      if (
        text.includes('FROM tasks') &&
        text.includes('lower(title) = lower($1)')
      ) {
        return {
          rows: personalTasks.filter(
            (task) =>
              task.owner_user_id === values[1] &&
              task.project_id == null &&
              task.group_id == null &&
              task.archived_at == null &&
              task.title.toLocaleLowerCase() ===
                String(values[0]).toLocaleLowerCase(),
          ).slice(0, 6),
          rowCount: personalTasks.length,
        }
      }
      if (text.includes('id::text = $1')) {
        return {
          rows: personalTasks.filter(
            (task) =>
              task.id === values[0] &&
              task.owner_user_id === values[1] &&
              task.project_id == null &&
              task.group_id == null &&
              task.archived_at == null,
          ),
          rowCount: 1,
        }
      }
      if (text.includes('ORDER BY created_at DESC, id DESC')) {
        return {
          rows: personalTasks
            .filter(
              (task) =>
                task.owner_user_id === values[0] &&
                task.project_id == null &&
                task.group_id == null &&
                task.archived_at == null,
            )
            .slice()
            .reverse()
            .slice(0, 1),
          rowCount: 1,
        }
      }
      if (
        text.includes('FROM tasks') &&
        text.includes('id = $1 AND owner_user_id = $2')
      ) {
        return {
          rows: personalTasks.filter(
            (task) =>
              task.id === values[0] &&
              task.owner_user_id === values[1] &&
              task.project_id == null &&
              task.group_id == null &&
              task.archived_at == null,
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
    get personalTaskArchiveCount() {
      return personalTaskArchiveCount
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

async function prepareSelectedPersonalTasks(
  server: TestServer,
  selectionToken: string,
  selectedTaskIds: string[],
) {
  return postAi(server, 'prepare', {
    message: 'Prepare selected tasks for deletion.',
    pendingActionToken: selectionToken,
    selectedTaskIds,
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
    child_count: 0,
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

  it('prepares deletion by exact title or ID and archives only after confirmation', async () => {
    const first = personalTask()
    const second = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976541',
      title: 'Delete by ID',
      description: null,
      due_at: '2027-01-05T05:00:00.000Z',
      priority: 'high',
      status: 'in_progress',
    })
    server.setPersonalTasks([first, second])
    const completionCount = server.completions.length

    const preparedResponse = await ask(
      server,
      'Xóa công việc cá nhân Test Agent 1.',
    )
    const prepared = await preparedResponse.json()
    assert.equal(preparedResponse.status, 200)
    assert.equal(prepared.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(prepared.preview.actionType, 'DELETE_PERSONAL_TASK')
    assert.equal(prepared.preview.taskId, first.id)
    assert.equal(prepared.preview.title, first.title)
    assert.equal(prepared.preview.description, first.description)
    assert.equal(prepared.preview.dueAt, null)
    assert.equal(prepared.preview.priority, first.priority)
    assert.equal(prepared.preview.status, first.status)
    assert.equal(prepared.preview.confirmationRequired, true)
    assert.match(prepared.preview.warning, /không thể hoàn tác|lưu trữ/i)
    assert.equal(server.personalTaskArchiveCount, 0)
    assert.equal(server.completions.length, completionCount)

    const confirmedResponse = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    const confirmed = await confirmedResponse.json()
    assert.equal(confirmedResponse.status, 200)
    assert.equal(confirmed.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(confirmed.deletedTask.id, first.id)
    assert.equal(server.personalTaskArchiveCount, 1)
    const archiveQuery = server.queries
      .filter(({ text }) => text.includes('UPDATE tasks task') && text.includes('archived_at = now()'))
      .at(-1)?.text
    assert.match(archiveQuery ?? '', /scoped_task\.owner_user_id <> \$2/)
    assert.match(archiveQuery ?? '', /scoped_task\.project_id IS NOT NULL/)
    assert.match(archiveQuery ?? '', /scoped_task\.group_id IS NOT NULL/)

    const replay = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(replay.status, 410)
    assert.equal(server.personalTaskArchiveCount, 1)

    const byIdResponse = await ask(
      server,
      `Hãy xóa công việc có ID ${second.id}.`,
    )
    const byId = await byIdResponse.json()
    assert.equal(byId.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(byId.preview.taskId, second.id)
    assert.equal(byId.preview.title, second.title)
    assert.equal(server.personalTaskArchiveCount, 1)
  })

  it('extracts Vietnamese deletion titles without command prefixes or truncating title words', async () => {
    const task = personalTask({ title: 'viết thu hoạch 01' })
    server.setPersonalTasks([task])

    for (const request of [
      'xóa giúp tôi công việc viết thu hoạch 01',
      'xóa công việc cá nhân viết thu hoạch 01',
      'hãy xóa công việc viết thu hoạch 01',
      'xóa viết thu hoạch 01',
    ]) {
      const preparedResponse = await ask(server, request)
      const prepared = await preparedResponse.json()
      assert.equal(prepared.intent, 'DELETE_PERSONAL_TASK', request)
      assert.equal(prepared.preview.title, 'viết thu hoạch 01', request)
      await postAi(server, 'cancel', {
        confirmationToken: prepared.preview.confirmationToken,
      })
    }

    const meaningfulTitleTask = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976545',
      title: 'giúp tôi viết thu hoạch 01',
    })
    server.setPersonalTasks([meaningfulTitleTask])
    const meaningfulTitleRequest = await ask(
      server,
      'xóa công việc cá nhân giúp tôi viết thu hoạch 01',
    )
    const meaningfulTitle = await meaningfulTitleRequest.json()
    assert.equal(meaningfulTitle.preview.title, 'giúp tôi viết thu hoạch 01')
    await postAi(server, 'cancel', {
      confirmationToken: meaningfulTitle.preview.confirmationToken,
    })
  })

  it('supports explicit yes confirmation only for the current pending deletion', async () => {
    const archiveCount = server.personalTaskArchiveCount
    server.setPersonalTasks([personalTask()])
    const completionCount = server.completions.length
    const preparedResponse = await ask(server, 'Delete my personal task named "Test Agent 1".')
    const prepared = await preparedResponse.json()

    const yesResponse = await postAi(server, 'chat', {
      message: 'yes',
      history: [],
      pendingActionToken: prepared.pendingActionToken,
    })
    const result = await yesResponse.json()
    assert.equal(yesResponse.status, 200)
    assert.equal(result.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(result.deletedTask.id, personalTask().id)
    assert.equal(server.personalTaskArchiveCount, archiveCount + 1)
    assert.equal(server.completions.length, completionCount)

    server.setPersonalTasks([personalTask()])
    const unrelatedYes = await ask(server, 'yes')
    assert.equal(unrelatedYes.status, 200)
    assert.equal(server.personalTaskArchiveCount, archiveCount + 1)
  })

  it('resolves a just-created task to the most recent owned personal task', async () => {
    const archiveCount = server.personalTaskArchiveCount
    const older = personalTask({ title: 'Older task' })
    const recent = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976541',
      title: 'Recent task',
    })
    server.setPersonalTasks([older, recent])
    server.queries.length = 0

    const response = await ask(
      server,
      'Xóa công việc kiểm thử mà tôi vừa tạo.',
    )
    const result = await response.json()

    assert.ok(
      server.queries.some(({ text }) =>
        text.includes('ORDER BY created_at DESC, id DESC'),
      ),
      server.queries.map(({ text }) => text).join('\n'),
    )
    assert.equal(response.status, 200)
    assert.equal(result.intent, 'DELETE_PERSONAL_TASK')
    assert.ok(result.preview, result.reply)
    assert.equal(result.preview.taskId, recent.id)
    assert.equal(server.personalTaskArchiveCount, archiveCount)
  })

  it('cancels deletion, lists ambiguous exact-title matches, and reports missing tasks', async () => {
    const archiveCount = server.personalTaskArchiveCount
    const first = personalTask()
    const second = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976541',
    })
    server.setPersonalTasks([first, second])
    const ambiguousResponse = await ask(server, 'Xóa công việc Test Agent 1.')
    const ambiguous = await ambiguousResponse.json()
    assert.equal(ambiguousResponse.status, 200)
    assert.equal(ambiguous.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(ambiguous.preview, undefined)
    assert.match(ambiguous.reply, new RegExp(first.id))
    assert.match(ambiguous.reply, new RegExp(second.id))
    assert.equal(server.personalTaskArchiveCount, archiveCount)

    const selectedResponse = await postAi(server, 'chat', {
      message: second.id,
      history: [],
      pendingActionToken: ambiguous.pendingActionToken,
    })
    const selected = await selectedResponse.json()
    assert.equal(selected.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(selected.preview.taskId, second.id)

    const cancelled = await postAi(server, 'cancel', {
      confirmationToken: selected.preview.confirmationToken,
    })
    assert.equal(cancelled.status, 200)
    assert.equal((await cancelled.json()).cancelled, true)
    assert.equal(server.personalTaskArchiveCount, archiveCount)
    const cancelledReplay = await postAi(server, 'confirm', {
      confirmationToken: selected.preview.confirmationToken,
    })
    assert.equal(cancelledReplay.status, 410)

    server.setPersonalTasks([])
    const queryCount = server.queries.length
    const missingResponse = await ask(server, 'Delete my personal task named "Not here".')
    const missing = await missingResponse.json()
    assert.equal(missingResponse.status, 200)
    assert.equal(missing.intent, 'DELETE_PERSONAL_TASK')
    assert.equal(missing.preview, undefined)
    assert.match(missing.reply, /không tìm thấy/i)
    assert.equal(
      server.queries.slice(queryCount).some(({ text }) =>
        text.includes('UPDATE tasks task'),
      ),
      false,
    )
  })

  it('rejects expired, cross-user, changed, and non-personal deletion targets', async () => {
    const baseArchiveCount = server.personalTaskArchiveCount
    server.setPersonalTasks([personalTask()])
    const preparedResponse = await ask(
      server,
      'Delete my personal task named "Test Agent 1".',
    )
    const prepared = await preparedResponse.json()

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
          confirmationToken: prepared.preview.confirmationToken,
        }),
      },
    )
    assert.equal(otherUserConfirm.status, 403)
    assert.equal(server.personalTaskArchiveCount, baseArchiveCount)

    server.setPersonalTasks([
      personalTask({ updated_at: '2026-12-01T10:00:01.000Z' }),
    ])
    const changed = await postAi(server, 'confirm', {
      confirmationToken: prepared.preview.confirmationToken,
    })
    assert.equal(changed.status, 409)
    assert.equal(server.personalTaskArchiveCount, baseArchiveCount)

    const projectTask = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976541',
      title: 'Project only',
      project_id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976500',
    })
    const teamTask = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976542',
      title: 'Team only',
      group_id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976501',
    })
    const anotherUsersTask = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976543',
      title: 'Another user task',
      owner_user_id: 'user-other',
    })
    server.setPersonalTasks([projectTask, teamTask, anotherUsersTask])
    for (const target of [
      projectTask.title,
      teamTask.title,
      anotherUsersTask.title,
    ]) {
      const response = await ask(
        server,
        `Delete my personal task named "${target}".`,
      )
      const result = await response.json()
      assert.equal(result.preview, undefined)
      assert.match(result.reply, /không tìm thấy/i)
    }
    assert.equal(server.personalTaskArchiveCount, baseArchiveCount)

    server.setPersonalTasks([personalTask()])
    const expiringResponse = await ask(
      server,
      'Delete my personal task named "Test Agent 1".',
    )
    const expiring = await expiringResponse.json()
    const originalNow = Date.now
    try {
      Date.now = () => originalNow() + 11 * 60 * 1000
      const expired = await postAi(server, 'confirm', {
        confirmationToken: expiring.preview.confirmationToken,
      })
      assert.equal(expired.status, 410)
    } finally {
      Date.now = originalNow
    }
    assert.equal(server.personalTaskArchiveCount, baseArchiveCount)
  })

  it('strips Vietnamese conversational suffixes but preserves quoted task titles', async () => {
    const prompts = [
      ['xóa công việc test agent 2 cho tôi', 'Test Agent 2'],
      ['hãy xóa task Test Agent 2 nhé', 'Test Agent 2'],
      ['giúp tôi xóa công việc có tên là Test Agent 2', 'Test Agent 2'],
      ['xóa công việc Test Agent 2 với', 'Test Agent 2'],
      ['xóa công việc "Review nhé với" cho tôi', 'Review nhé với'],
      ['xóa công việc "đang quá hạn cho tôi"', 'đang quá hạn cho tôi'],
    ] as const

    for (const [index, [message, title]] of prompts.entries()) {
      server.setPersonalTasks([
        personalTask({
          id: `b17f8fa0-7f6b-4df2-85a4-bab57e9765${String(index)}0`,
          title,
        }),
        ...(index === 0
          ? [
              personalTask({
                id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976599',
                title: 'Test Agent 2 cho tôi',
              }),
            ]
          : []),
      ])
      const response = await ask(server, message)
      const result = await response.json()

      assert.equal(response.status, 200, message)
      assert.equal(result.preview?.title, title, result.reply)
      const cancelled = await postAi(server, 'cancel', {
        confirmationToken: result.preview.confirmationToken,
      })
      assert.equal(cancelled.status, 200)
    }
  })

  it('selects, previews, confirms, cancels, and replays filtered personal-task deletions safely', async () => {
    const archiveCount = server.personalTaskArchiveCount
    const overdueOne = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976551',
      title: 'Overdue one',
      due_at: '2020-01-01T00:00:00.000Z',
    })
    const overdueTwo = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976552',
      title: 'Overdue two',
      due_at: '2020-01-02T00:00:00.000Z',
    })
    const overdueThree = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976553',
      title: 'Overdue three',
      due_at: '2020-01-03T00:00:00.000Z',
    })
    const completedOverdue = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976554',
      title: 'Completed overdue',
      due_at: '2020-01-04T00:00:00.000Z',
      status: 'done',
    })
    const projectOverdue = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976555',
      title: 'Project overdue',
      due_at: '2020-01-05T00:00:00.000Z',
      project_id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976500',
    })
    const teamOverdue = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976556',
      title: 'Team overdue',
      due_at: '2020-01-06T00:00:00.000Z',
      group_id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976501',
    })
    const anotherUsersOverdue = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976557',
      title: 'Other user overdue',
      due_at: '2020-01-07T00:00:00.000Z',
      owner_user_id: 'user-other',
    })
    const notStarted = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976558',
      title: 'Not started task',
      due_at: null,
      status: 'todo',
    })
    server.setPersonalTasks([
      overdueOne,
      overdueTwo,
      overdueThree,
      completedOverdue,
      projectOverdue,
      teamOverdue,
      anotherUsersOverdue,
      notStarted,
    ])

    const selectionResponse = await ask(
      server,
      'Xóa công việc đang quá hạn cho tôi.',
    )
    const selectionResult = await selectionResponse.json()
    assert.equal(selectionResponse.status, 200)
    assert.equal(selectionResult.selection.filter, 'overdue')
    assert.equal(selectionResult.selection.total, 3)
    assert.deepEqual(
      selectionResult.selection.tasks.map((task: { id: string }) => task.id),
      [overdueOne.id, overdueTwo.id, overdueThree.id],
    )
    assert.equal(selectionResult.preview, undefined)
    assert.equal(server.personalTaskArchiveCount, archiveCount)

    const otherUserSelection = await fetch(
      `${server.baseUrl}/api/ai/prepare`,
      {
        method: 'POST',
        headers: {
          Origin: frontendOrigin,
          Cookie: server.otherCookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: 'Prepare selected tasks for deletion.',
          pendingActionToken: selectionResult.selection.selectionToken,
          selectedTaskIds: [overdueOne.id],
        }),
      },
    )
    assert.equal(otherUserSelection.status, 403)
    assert.equal(server.personalTaskArchiveCount, archiveCount)

    const selectedResponse = await prepareSelectedPersonalTasks(
      server,
      selectionResult.selection.selectionToken,
      [overdueOne.id, overdueTwo.id],
    )
    const selected = await selectedResponse.json()
    assert.equal(selectedResponse.status, 200)
    assert.equal(selected.preview.actionType, 'DELETE_PERSONAL_TASKS')
    assert.equal(selected.preview.totalMatching, 3)
    assert.deepEqual(
      selected.preview.selectedTasks.map((task: { id: string }) => task.id),
      [overdueOne.id, overdueTwo.id],
    )
    assert.equal(server.personalTaskArchiveCount, archiveCount)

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
          confirmationToken: selected.preview.confirmationToken,
        }),
      },
    )
    assert.equal(otherUserConfirm.status, 403)
    assert.equal(server.personalTaskArchiveCount, archiveCount)

    const confirmedResponse = await postAi(server, 'confirm', {
      confirmationToken: selected.preview.confirmationToken,
    })
    const confirmed = await confirmedResponse.json()
    assert.equal(confirmedResponse.status, 200)
    assert.deepEqual(
      confirmed.deletedTasks.map((task: { id: string }) => task.id),
      [overdueOne.id, overdueTwo.id],
    )
    assert.equal(server.personalTaskArchiveCount, archiveCount + 2)

    const replay = await postAi(server, 'confirm', {
      confirmationToken: selected.preview.confirmationToken,
    })
    assert.equal(replay.status, 410)
    assert.equal(server.personalTaskArchiveCount, archiveCount + 2)

    const selectAllResponse = await ask(
      server,
      'Xóa công việc đang quá hạn cho tôi.',
    )
    const selectAll = await selectAllResponse.json()
    assert.equal(selectAll.selection.total, 1)
    const allSelectedResponse = await prepareSelectedPersonalTasks(
      server,
      selectAll.selection.selectionToken,
      selectAll.selection.tasks.map((task: { id: string }) => task.id),
    )
    const allSelected = await allSelectedResponse.json()
    assert.equal(allSelected.preview.selectedTasks.length, 1)
    const allConfirmed = await postAi(server, 'confirm', {
      confirmationToken: allSelected.preview.confirmationToken,
    })
    assert.equal(allConfirmed.status, 200)
    assert.equal(server.personalTaskArchiveCount, archiveCount + 3)

    const cancelSelectionResponse = await ask(
      server,
      'Xóa công việc chưa bắt đầu.',
    )
    const cancelSelection = await cancelSelectionResponse.json()
    assert.ok(cancelSelection.selection, cancelSelection.reply)
    assert.equal(cancelSelection.selection.filter, 'not_started')
    const cancelPreviewResponse = await prepareSelectedPersonalTasks(
      server,
      cancelSelection.selection.selectionToken,
      cancelSelection.selection.tasks.map((task: { id: string }) => task.id),
    )
    const cancelPreview = await cancelPreviewResponse.json()
    const cancelled = await postAi(server, 'cancel', {
      confirmationToken: cancelPreview.preview.confirmationToken,
    })
    assert.equal(cancelled.status, 200)
    assert.equal(server.personalTaskArchiveCount, archiveCount + 3)
    const cancelledReplay = await postAi(server, 'confirm', {
      confirmationToken: cancelPreview.preview.confirmationToken,
    })
    assert.equal(cancelledReplay.status, 410)
  })

  it('filters completed, not-started, and low-priority tasks and handles empty results', async () => {
    const completed = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976561',
      title: 'Completed',
      status: 'done',
    })
    const notStarted = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976562',
      title: 'Not started',
      status: 'todo',
      priority: 'high',
    })
    const lowPriority = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976563',
      title: 'Low priority',
      status: 'in_progress',
      priority: 'low',
    })
    const completedProjectTask = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976564',
      title: 'Project completed',
      status: 'done',
      project_id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976500',
    })
    server.setPersonalTasks([
      completed,
      notStarted,
      lowPriority,
      completedProjectTask,
    ])
    const cases = [
      ['Xóa các công việc đã hoàn thành.', 'completed', [completed.id]],
      ['Xóa công việc chưa bắt đầu.', 'not_started', [notStarted.id]],
      ['Xóa những công việc có mức ưu tiên thấp.', 'priority_low', [lowPriority.id]],
    ] as const
    for (const [message, filter, expectedIds] of cases) {
      const response = await ask(server, message)
      const result = await response.json()
      assert.ok(result.selection, `${message}: ${result.reply}`)
      assert.equal(result.selection.filter, filter, message)
      assert.deepEqual(
        result.selection.tasks.map((task: { id: string }) => task.id),
        expectedIds,
      )
      await postAi(server, 'cancel', {
        confirmationToken: result.selection.selectionToken,
      })
    }

    server.setPersonalTasks([])
    const archiveCount = server.personalTaskArchiveCount
    const emptyResponse = await ask(server, 'Xóa các công việc đã hoàn thành.')
    const empty = await emptyResponse.json()
    assert.equal(empty.selection, undefined)
    assert.equal(empty.preview, undefined)
    assert.match(empty.reply, /không có công việc cá nhân nào/i)
    assert.equal(server.personalTaskArchiveCount, archiveCount)
  })

  it('refreshes changed conditional selections and rejects stale versions before bulk deletion', async () => {
    const archiveCount = server.personalTaskArchiveCount
    const first = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976571',
      title: 'Overdue first',
      due_at: '2020-01-01T00:00:00.000Z',
    })
    const second = personalTask({
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976572',
      title: 'Overdue second',
      due_at: '2020-01-02T00:00:00.000Z',
    })
    server.setPersonalTasks([first])
    const initialResponse = await ask(
      server,
      'Xóa công việc quá hạn cho tôi.',
    )
    const initial = await initialResponse.json()
    server.setPersonalTasks([first, second])

    const refreshResponse = await prepareSelectedPersonalTasks(
      server,
      initial.selection.selectionToken,
      [first.id],
    )
    const refreshed = await refreshResponse.json()
    assert.equal(refreshed.preview, undefined)
    assert.equal(refreshed.selection.refreshed, true)
    assert.equal(refreshed.selection.total, 2)
    assert.equal(server.personalTaskArchiveCount, archiveCount)

    const previewResponse = await prepareSelectedPersonalTasks(
      server,
      refreshed.selection.selectionToken,
      [first.id, second.id],
    )
    const preview = await previewResponse.json()
    assert.equal(preview.preview.selectedTasks.length, 2)
    server.setPersonalTasks([
      first,
      personalTask({
        ...second,
        updated_at: '2026-12-01T10:00:01.000Z',
      }),
    ])

    const staleConfirm = await postAi(server, 'confirm', {
      confirmationToken: preview.preview.confirmationToken,
    })
    assert.equal(staleConfirm.status, 409)
    assert.equal(server.personalTaskArchiveCount, archiveCount)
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

  it('prepares and confirms the reported Vietnamese personal task request', async () => {
    const isolatedServer = await startTestServer()
    try {
      const request = 'tạo công việc cá nhân tên là task flow 1, hạn là ngày mai'
      const preparedResponse = await ask(isolatedServer, request)
      const prepared = await preparedResponse.json()

      assert.equal(preparedResponse.status, 200)
      assert.equal(prepared.preview.title, 'task flow 1')
      assert.ok(Date.parse(prepared.preview.dueAt) > Date.now())
      assert.equal(isolatedServer.taskInsertCount, 0)

      const confirmation = await postAi(isolatedServer, 'confirm', {
        confirmationToken: prepared.preview.confirmationToken,
      })
      const result = await confirmation.json()
      assert.equal(confirmation.status, 201)
      assert.equal(result.task.title, 'task flow 1')
      assert.equal(isolatedServer.taskInsertCount, 1)
    } finally {
      await isolatedServer.close()
    }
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

  it('rejects an expired create token and permits a fresh preview', async () => {
    const isolatedServer = await startTestServer()
    try {
      const request = 'Create a personal task named "Refresh me".'
      const initialResponse = await ask(isolatedServer, request)
      const initial = await initialResponse.json()
      const originalNow = Date.now
      try {
        Date.now = () => originalNow() + 11 * 60 * 1000
        const expired = await postAi(isolatedServer, 'confirm', {
          confirmationToken: initial.preview.confirmationToken,
        })
        assert.equal(expired.status, 410)
        assert.equal((await expired.json()).error, 'confirmation_expired')
        assert.equal(isolatedServer.taskInsertCount, 0)
      } finally {
        Date.now = originalNow
      }

      const refreshedResponse = await ask(isolatedServer, request)
      const refreshed = await refreshedResponse.json()
      assert.equal(refreshedResponse.status, 200)
      assert.notEqual(
        refreshed.preview.confirmationToken,
        initial.preview.confirmationToken,
      )
      const confirmation = await postAi(isolatedServer, 'confirm', {
        confirmationToken: refreshed.preview.confirmationToken,
      })
      assert.equal(confirmation.status, 201)
      assert.equal(isolatedServer.taskInsertCount, 1)
    } finally {
      await isolatedServer.close()
    }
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
    const archiveCount = server.personalTaskArchiveCount
    const readOnly = await ask(server, 'How many tasks do I need to complete?')
    assert.equal(readOnly.status, 200)
    assert.equal(server.queries.length, 1)

    for (const message of [
      'Create a project called Release',
      'Tạo nhóm mới tên Engineering',
      'Create a task in my project',
      'Delete a task in my project',
      'Xóa công việc thuộc nhóm Engineering',
    ]) {
      const response = await ask(server, message)
      const result = await response.json()
      assert.equal(result.intent, 'UNSUPPORTED_ACTION')
      assert.equal(result.preview, undefined)
    }
    assert.equal(server.taskInsertCount, 1)
    assert.equal(server.personalTaskArchiveCount, archiveCount)
  })
})
