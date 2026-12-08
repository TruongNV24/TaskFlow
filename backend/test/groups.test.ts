import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
const invitedUser: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976532',
  email: 'invitee@example.test',
  displayName: 'Invited User',
}
const groupId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const projectAId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976531'
const projectBId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976532'
const frontendOrigin = 'http://localhost:5173'
const legacyTaskStartDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 10)
const legacyTaskDueAt = new Date(Date.now() - 60 * 60 * 1000).toISOString()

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
    async query(text: string, values: unknown[] = []) {
      if (text.includes('SELECT role') && text.includes('FROM group_memberships')) {
        return values[0] === groupId
          ? { rows: [{ role: 'owner' }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM projects') && text.includes('SELECT group_id')) {
        return [projectAId, projectBId].includes(String(values[0])) && values[1] === groupId
          ? { rows: [{ group_id: groupId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_memberships pm')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM tasks t')) {
        const tasks = [
          { id: 'task-shared', title: 'Shared task', project_id: null },
          { id: 'task-a', title: 'Project A task', project_id: projectAId },
          { id: 'task-b', title: 'Project B task', project_id: projectBId },
        ]
        const requestedProjectId = values[1]
        const rows = tasks.filter((task) =>
          requestedProjectId === null
            ? task.project_id === null
            : task.project_id === requestedProjectId,
        )
        return { rows, rowCount: rows.length }
      }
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

  it('rejects group projects with past start dates or an end before the start', async () => {
    const pastStart = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const laterStart = new Date(Date.now() + 72 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const earlierEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const createProject = (body: Record<string, unknown>) =>
      fetch(`${server.baseUrl}/api/groups/${groupId}/projects`, {
        method: 'POST',
        headers: {
          Cookie: server.cookie,
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })

    const past = await createProject({ name: 'Past project', startDate: pastStart })
    const inverted = await createProject({
      name: 'Inverted project',
      startDate: laterStart,
      dueAt: earlierEnd,
    })

    assert.equal(past.status, 400)
    assert.equal(inverted.status, 400)
  })

  it('keeps shared group tasks separate from each project task list', async () => {
    const requestTasks = (query = '') =>
      fetch(`${server.baseUrl}/api/groups/${groupId}/tasks${query}`, {
        headers: { Cookie: server.cookie },
      })

    const sharedResponse = await requestTasks()
    const sharedResult = await sharedResponse.json()
    assert.equal(sharedResponse.status, 200)
    assert.deepEqual(sharedResult.tasks.map((task: { id: string }) => task.id), ['task-shared'])

    const projectAResponse = await requestTasks(`?projectId=${projectAId}`)
    const projectAResult = await projectAResponse.json()
    assert.equal(projectAResponse.status, 200)
    assert.deepEqual(projectAResult.tasks.map((task: { id: string }) => task.id), ['task-a'])

    const projectBResponse = await requestTasks(`?projectId=${projectBId}`)
    const projectBResult = await projectBResponse.json()
    assert.equal(projectBResponse.status, 200)
    assert.deepEqual(projectBResult.tasks.map((task: { id: string }) => task.id), ['task-b'])

    const wrongGroupResponse = await fetch(
      `${server.baseUrl}/api/groups/${projectAId}/tasks?projectId=${projectBId}`,
      { headers: { Cookie: server.cookie } },
    )
    assert.equal(wrongGroupResponse.status, 403)
  })
})

async function startTaskAuthorizationServer() {
  const users: AuthenticatedUser[] = [
    { id: user.id, email: user.email, displayName: user.displayName },
    {
      id: invitedUser.id,
      email: invitedUser.email,
      displayName: invitedUser.displayName,
    },
    {
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976533',
      email: 'project-admin@example.test',
      displayName: 'Project Admin',
    },
    {
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976534',
      email: 'other-member@example.test',
      displayName: 'Other Member',
    },
    {
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976535',
      email: 'target@example.test',
      displayName: 'Target Member',
    },
    {
      id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976536',
      email: 'outside@example.test',
      displayName: 'Outside User',
    },
  ]
  const groupRoles = new Map([
    [user.id, 'owner'],
    [invitedUser.id, 'member'],
    [users[2]!.id, 'member'],
    [users[3]!.id, 'member'],
    [users[4]!.id, 'member'],
  ])
  const projectRoles = new Map([
    [invitedUser.id, 'member'],
    [users[2]!.id, 'admin'],
    [users[4]!.id, 'member'],
  ])
  const activeAssignees = new Set([invitedUser.id])
  const activeProjectTeamMembers = new Set<string>()
  const assignmentStatuses = new Map<string, string>([[invitedUser.id, 'assigned']])
  const taskUpdates: Array<{ text: string; values: unknown[] }> = []
  const transactionQueries: string[] = []
  const client = {
    async query(text: string, values: unknown[] = []) {
      transactionQueries.push(text)
      if (text.includes('SELECT parent_task_id') && text.includes('FOR UPDATE')) {
        const lockedTaskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
        const validLock = values[0] === lockedTaskId && values[1] === groupId
        return {
          rows: validLock
            ? [{ parent_task_id: null }]
            : [],
          rowCount: validLock ? 1 : 0,
        }
      }
      if (text.includes('SELECT user_id FROM task_assignees')) {
        return {
          rows: [...activeAssignees].map((userId) => ({ user_id: userId })),
          rowCount: activeAssignees.size,
        }
      }
      if (text.includes('UPDATE task_assignees') && text.includes('SET status = $4')) {
        const targetUserId = String(values[1])
        if (!activeAssignees.has(targetUserId)) {
          return { rows: [], rowCount: 0 }
        }
        assignmentStatuses.set(targetUserId, String(values[3]))
        return {
          rows: [{
            task_id: String(values[0]),
            user_id: targetUserId,
            status: String(values[3]),
          }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE task_assignees')) {
        activeAssignees.delete(String(values[1]))
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO task_assignees')) {
        activeAssignees.add(String(values[2]))
        assignmentStatuses.set(String(values[2]), 'assigned')
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const pool = {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('INSERT INTO project_memberships')) {
        if (projectRoles.has(String(values[2]))) {
          return { rows: [], rowCount: 0 }
        }
        projectRoles.set(String(values[2]), String(values[3]))
        return {
          rows: [{
            project_id: String(values[1]),
            user_id: String(values[2]),
            role: String(values[3]),
            joined_at: new Date().toISOString(),
          }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE project_memberships')) {
        const targetId = String(values[2])
        if (!projectRoles.has(targetId)) return { rows: [], rowCount: 0 }
        projectRoles.delete(targetId)
        return { rows: [{ user_id: targetId }], rowCount: 1 }
      }
      if (text.includes('SELECT id FROM projects') && text.includes('group_id = $2')) {
        return values[0] === projectAId && values[1] === groupId
          ? { rows: [{ id: projectAId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT group_id FROM projects')) {
        return values[0] === projectAId && values[1] === groupId
          ? { rows: [{ group_id: groupId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('SELECT role')) {
        const role = values[0] === groupId ? groupRoles.get(String(values[1])) : undefined
        return role ? { rows: [{ role }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM tasks') &&
        values[0] === 'f17f8fa0-7f6b-4df2-85a4-bab57e976531' &&
        values[1] === groupId) {
        return {
          rows: [{
            id: 'f17f8fa0-7f6b-4df2-85a4-bab57e976531',
            title: 'Authorization test task',
            status: 'todo',
            priority: 'medium',
            start_date: legacyTaskStartDate,
            due_at: legacyTaskDueAt,
            group_id: groupId,
            project_id: projectAId,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM project_memberships pm')) {
        const role = projectRoles.get(String(values[1]))
        return role
          ? { rows: [{ group_id: groupId, role }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('AS eligible') && text.includes('project_team_members')) {
        const targetId = String(values[1])
        return {
          rows: [{
            eligible: projectRoles.has(targetId) && !activeProjectTeamMembers.has(targetId),
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM project_memberships') && text.includes('SELECT 1')) {
        return projectRoles.has(String(values[2]))
          ? { rows: [{ '?column?': 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (
        text.includes('FROM task_assignees assignee') &&
        text.includes('assignee.unassigned_at IS NULL')
      ) {
        return activeAssignees.has(String(values[2]))
          ? { rows: [{ '?column?': 1 }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('UPDATE tasks')) {
        taskUpdates.push({ text, values })
        return {
          rows: [{
            id: String(values[0]),
            title: String(values[2]),
            status: 'todo',
            priority: String(values[4]),
            start_date: null,
            started_at: null,
            due_at: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE task_assignees')) {
        const targetUserId = String(values[1])
        if (!activeAssignees.has(targetUserId)) {
          return { rows: [], rowCount: 0 }
        }
        assignmentStatuses.set(targetUserId, String(values[3]))
        return {
          rows: [{
            task_id: 'f17f8fa0-7f6b-4df2-85a4-bab57e976531',
            user_id: targetUserId,
            status: String(values[3]),
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return client
    },
  } as unknown as Pool

  const authService: AuthService = {
    async authenticate(email, password) {
      return password === 'test-password'
        ? users.find((candidate) => candidate.email === email) ?? null
        : null
    },
    async findActiveUser(userId) {
      return users.find((candidate) => candidate.id === userId) ?? null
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
  const cookies = new Map<string, string>()
  for (const candidate of users) {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: candidate.email, password: 'test-password' }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    cookies.set(candidate.id, cookie)
  }

  return {
    baseUrl,
    cookies,
    projectRoles,
    activeAssignees,
    activeProjectTeamMembers,
    assignmentStatuses,
    taskUpdates,
    transactionQueries,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe('group task assignment permissions', () => {
  let server: Awaited<ReturnType<typeof startTaskAuthorizationServer>>
  const taskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
  const projectAdminId = 'b17f8fa0-7f6b-4df2-85a4-bab57e976533'
  const otherMemberId = 'b17f8fa0-7f6b-4df2-85a4-bab57e976534'
  const targetId = 'b17f8fa0-7f6b-4df2-85a4-bab57e976535'

  before(async () => {
    server = await startTaskAuthorizationServer()
  })

  after(async () => {
    await server.close()
  })

  function requestAs(userId: string, path: string, init: RequestInit = {}) {
    return fetch(`${server.baseUrl}${path}`, {
      ...init,
      headers: {
        Cookie: server.cookies.get(userId)!,
        Origin: frontendOrigin,
        ...(init.headers ?? {}),
      },
    })
  }

  it('rejects member reassignment and changes to another member task', async () => {
    const before = [...server.activeAssignees]
    const reassignment = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [targetId] }),
      },
    )
    assert.equal(reassignment.status, 403)

    const otherMemberUpdate = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}/assignees/${targetId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      },
    )
    assert.equal(otherMemberUpdate.status, 403)

    const overallStatusUpdate = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      },
    )
    assert.equal(overallStatusUpdate.status, 403)
    assert.deepEqual([...server.activeAssignees], before)
  })

  it('lets a member update only their own assignment status', async () => {
    const response = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}/assignees/${invitedUser.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'in_progress' }),
      },
    )
    assert.equal(response.status, 200)
    assert.equal(server.assignmentStatuses.get(invitedUser.id), 'in_progress')

    const unsupportedStatus = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}/assignees/${invitedUser.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'assigned' }),
      },
    )
    assert.equal(unsupportedStatus.status, 400)
  })

  it('allows a Project Admin to edit a task without changing its assignments', async () => {
    const response = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Updated project task',
          description: 'Updated details',
          priority: 'high',
          startDate: null,
          dueAt: null,
          projectId: projectAId,
        }),
      },
    )
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.task.title, 'Updated project task')
    assert.deepEqual([...server.activeAssignees], [invitedUser.id])
    const update = server.taskUpdates.at(-1)
    assert.ok(update)
    assert.match(update.text, /group_id = \$2/)
    assert.deepEqual(update.values.slice(0, 5), [
      taskId,
      groupId,
      'Updated project task',
      'Updated details',
      'high',
    ])
  })

  it('allows a Project Admin, but not a Project Member, to manage project assignments', async () => {
    const memberResponse = await requestAs(
      invitedUser.id,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [targetId] }),
      },
    )
    assert.equal(memberResponse.status, 403)

    const adminResponse = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [targetId] }),
      },
    )
    assert.equal(adminResponse.status, 200)
    assert.deepEqual([...server.activeAssignees], [targetId])
    const directUnassignment = server.transactionQueries
      .filter((query) => query.includes("SET unassigned_at = now(), status = 'unassigned'"))
      .at(-1)
    assert.ok(directUnassignment)
    assert.match(directUnassignment, /assignment_kind <> 'team'/)

    const addAssignee = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [targetId, invitedUser.id] }),
      },
    )
    assert.equal(addAssignee.status, 200)
    assert.deepEqual([...server.activeAssignees].sort(), [invitedUser.id, targetId].sort())

    const removeOneAssignee = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [targetId] }),
      },
    )
    assert.equal(removeOneAssignee.status, 200)
    assert.deepEqual([...server.activeAssignees], [targetId])

    server.activeProjectTeamMembers.add(targetId)
    const teamMemberDirectAssignment = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assigneeUserIds: [targetId],
          assignmentKind: 'direct',
        }),
      },
    )
    assert.equal(teamMemberDirectAssignment.status, 400)
    assert.deepEqual([...server.activeAssignees], [targetId])
    server.activeProjectTeamMembers.delete(targetId)

    const directStatusUpdate = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      },
    )
    assert.equal(directStatusUpdate.status, 400)

    const noProjectAccessResponse = await requestAs(
      otherMemberId,
      `/api/groups/${groupId}/tasks/${taskId}/assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [] }),
      },
    )
    assert.equal(noProjectAccessResponse.status, 403)
  })

  it('lets Project Admins manage members without allowing outsiders or duplicate access', async () => {
    const outsiderId = 'b17f8fa0-7f6b-4df2-85a4-bab57e976536'
    const add = (actorId: string, targetId: string) =>
      requestAs(actorId, `/api/groups/${groupId}/projects/${projectAId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: targetId, role: 'admin' }),
      })

    const unrelatedMemberCannotReadProject = await requestAs(
      otherMemberId,
      `/api/groups/${groupId}/projects/${projectAId}`,
    )
    assert.equal(unrelatedMemberCannotReadProject.status, 403)

    const added = await add(projectAdminId, otherMemberId)
    assert.equal(added.status, 201)
    assert.equal(server.projectRoles.get(otherMemberId), 'admin')

    const duplicate = await add(projectAdminId, otherMemberId)
    assert.equal(duplicate.status, 409)

    const projectMemberCannotManage = await add(invitedUser.id, targetId)
    assert.equal(projectMemberCannotManage.status, 403)

    const outsider = await add(projectAdminId, outsiderId)
    assert.equal(outsider.status, 400)
    assert.equal(server.projectRoles.has(outsiderId), false)

    const removed = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/projects/${projectAId}/members/${otherMemberId}`,
      { method: 'DELETE' },
    )
    assert.equal(removed.status, 204)
    const noLongerCanOpenProject = await requestAs(
      otherMemberId,
      `/api/groups/${groupId}/projects/${projectAId}`,
    )
    assert.equal(noLongerCanOpenProject.status, 403)
  })

  it('rejects past and inverted schedules in group and project tasks', async () => {
    const pastDate = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const pastDue = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const laterStartDate = new Date(Date.now() + 72 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10)
    const earlierDueAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    const createTask = (body: Record<string, unknown>) =>
      requestAs(user.id, `/api/groups/${groupId}/tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

    const shared = await createTask({ title: 'Past group task', startDate: pastDate })
    const project = await createTask({
      title: 'Past project task',
      projectId: projectAId,
      dueAt: pastDue,
    })
    const child = await createTask({
      title: 'Past child task',
      projectId: projectAId,
      parentTaskId: 'f17f8fa0-7f6b-4df2-85a4-bab57e976531',
      startDate: pastDate,
    })
    const invertedShared = await createTask({
      title: 'Inverted shared task',
      startDate: laterStartDate,
      dueAt: earlierDueAt,
    })
    const invertedProject = await createTask({
      title: 'Inverted project task',
      projectId: projectAId,
      startDate: laterStartDate,
      dueAt: earlierDueAt,
    })

    assert.equal(shared.status, 400)
    assert.equal(project.status, 400)
    assert.equal(child.status, 400)
    assert.equal(invertedShared.status, 400)
    assert.equal(invertedProject.status, 400)
  })

  it('allows editing a legacy project task without changing its past schedule', async () => {
    const response = await requestAs(
      projectAdminId,
      `/api/groups/${groupId}/tasks/f17f8fa0-7f6b-4df2-85a4-bab57e976531`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Updated legacy project task',
          startDate: legacyTaskStartDate,
          dueAt: legacyTaskDueAt,
        }),
      },
    )

    assert.equal(response.status, 200)
  })
})

interface InvitationState {
  id: string
  token: string
  email: string
  role: 'admin' | 'member'
  accepted: boolean
  declined: boolean
  revoked: boolean
  expired: boolean
}

async function startInvitationServer() {
  const invitations: InvitationState[] = [
    {
      id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976531',
      token: 'secure-member-token',
      email: invitedUser.email,
      role: 'member',
      accepted: false,
      declined: false,
      revoked: false,
      expired: false,
    },
    {
      id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976532',
      token: 'secure-admin-token',
      email: invitedUser.email,
      role: 'admin',
      accepted: false,
      declined: false,
      revoked: false,
      expired: false,
    },
    {
      id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976533',
      token: 'secure-revoke-token',
      email: invitedUser.email,
      role: 'member',
      accepted: false,
      declined: false,
      revoked: false,
      expired: false,
    },
    {
      id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976534',
      token: 'expired-invitation-token',
      email: invitedUser.email,
      role: 'member',
      accepted: false,
      declined: false,
      revoked: false,
      expired: true,
    },
  ]
  const memberships = new Map<string, { role: string; left_at: string | null }>()
  const transactionQueries: string[] = []
  const notificationId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
  const users = new Map([
    [user.id, user],
    [invitedUser.id, invitedUser],
  ])
  const client = {
    async query(text: string, values: unknown[] = []) {
      transactionQueries.push(text.trim())
      if (text.includes('SELECT gi.id, gi.group_id, gi.email, gi.role')) {
        const invitation = invitations.find((item) =>
          (item.token === values[1] || item.id === values[1]) &&
          !item.accepted && !item.declined && !item.revoked && !item.expired,
        )
        return { rows: invitation ? [{ id: invitation.id, group_id: groupId, email: invitation.email, role: invitation.role }] : [], rowCount: invitation ? 1 : 0 }
      }
      if (text.includes('SELECT gi.id, gi.group_id, gi.email') && text.includes('gi.id = $1')) {
        const invitation = invitations.find((item) =>
          item.id === values[0] && !item.accepted && !item.declined && !item.revoked && !item.expired,
        )
        return { rows: invitation ? [{ id: invitation.id, group_id: groupId, email: invitation.email }] : [], rowCount: invitation ? 1 : 0 }
      }
      if (text.includes('SELECT left_at FROM group_memberships')) {
        const member = memberships.get(String(values[1]))
        return { rows: member ? [{ left_at: member.left_at }] : [], rowCount: member ? 1 : 0 }
      }
      if (text.includes('INSERT INTO group_memberships')) {
        memberships.set(String(values[1]), { role: String(values[2]), left_at: null })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('UPDATE group_invitations SET accepted_at')) {
        const invitation = invitations.find((item) => item.id === values[0])
        if (invitation) invitation.accepted = true
        return { rows: [], rowCount: invitation ? 1 : 0 }
      }
      if (text.includes('UPDATE group_invitations SET declined_at')) {
        const invitation = invitations.find((item) => item.id === values[0])
        if (invitation) invitation.declined = true
        return { rows: [], rowCount: invitation ? 1 : 0 }
      }
      if (text.includes('UPDATE group_invitations') && text.includes('SET revoked_at')) {
        const invitation = invitations.find((item) => item.id === values[0])
        if (invitation) invitation.revoked = true
        return { rows: invitation ? [{ id: invitation.id }] : [], rowCount: invitation ? 1 : 0 }
      }
      if (text.includes('INSERT INTO group_invitations')) {
        const created: InvitationState = {
          id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976535',
          token: 'newly-created-token',
          email: String(values[2]),
          role: String(values[3]) as 'admin' | 'member',
          accepted: false,
          declined: false,
          revoked: false,
          expired: false,
        }
        invitations.push(created)
        return {
          rows: [{
            id: created.id,
            email: created.email,
            role: created.role,
            created_at: '2026-10-30T00:00:00.000Z',
            expires_at: '2026-11-06T00:00:00.000Z',
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }
  const pool = {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('FROM notifications n')) {
        const rows = String(values[0]) === invitedUser.id
          ? [{
              id: notificationId,
              type: 'GROUP_INVITATION',
              group_id: groupId,
              target_type: 'group_invitation',
              target_id: invitations[0]?.id,
              payload: { title: 'Lời mời tham gia nhóm' },
              title: 'Lời mời tham gia nhóm',
              body: 'Group Owner đã mời bạn tham gia Platform Team.',
              read_at: null,
              processed_at: null,
              created_at: '2026-10-30T00:00:00.000Z',
              invitation_id: invitations[0]?.id,
              invitation_status: 'PENDING',
              group_name: 'Platform Team',
              inviter_name: user.displayName,
              invitation_role: 'member',
              invitation_email: invitedUser.email,
              invitation_expires_at: '2026-11-06T00:00:00.000Z',
            }]
          : []
        return { rows, rowCount: rows.length }
      }
      if (text.includes('count(*)::int AS unread_count')) {
        return {
          rows: [{ unread_count: String(values[0]) === invitedUser.id ? 1 : 0 }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE notifications') && text.includes('recipient_user_id = $2')) {
        return String(values[1]) === invitedUser.id
          ? { rows: [{ id: notificationId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT email') && text.includes('FROM users')) {
        const foundUser = users.get(String(values[0]))
        return { rows: foundUser ? [{ email: foundUser.email }] : [], rowCount: foundUser ? 1 : 0 }
      }
      if (text.includes('SELECT gi.id, gi.group_id, g.name AS group_name') && text.includes('gi.token_hash = $1')) {
        const tokenHash = values[0]
        const invitation = invitations.find((item) =>
          Buffer.isBuffer(tokenHash) &&
          createHash('sha256').update(item.token).digest().equals(tokenHash) &&
          !item.accepted && !item.declined && !item.revoked && !item.expired,
        )
        return {
          rows: invitation ? [{
            id: invitation.id,
            group_id: groupId,
            group_name: 'Platform Team',
            inviter_name: user.displayName,
            email: invitation.email,
            role: invitation.role,
            created_at: '2026-10-30T00:00:00.000Z',
            expires_at: '2026-11-06T00:00:00.000Z',
          }] : [],
          rowCount: invitation ? 1 : 0,
        }
      }
      if (text.includes('FROM group_invitations gi') && text.includes('recipient.id = $1')) {
        const rows = invitations
          .filter((item) => !item.accepted && !item.declined && !item.revoked && !item.expired)
          .map((item) => ({
            id: item.id,
            group_id: groupId,
            group_name: 'Platform Team',
            inviter_name: user.displayName,
            role: item.role,
            created_at: '2026-10-30T00:00:00.000Z',
            expires_at: '2026-11-06T00:00:00.000Z',
          }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM group_memberships gm') && text.includes('lower(u.email)')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM groups g JOIN users u')) {
        return { rows: [{ name: 'Platform Team', inviter_name: user.displayName }], rowCount: 1 }
      }
      if (text.includes('SELECT role') && text.includes('FROM group_memberships')) {
        return String(values[1]) === user.id
          ? { rows: [{ role: 'owner' }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('UPDATE group_invitations') && text.includes('SET revoked_at')) {
        const invitation = invitations.find((item) => item.id === values[0])
        if (invitation) invitation.revoked = true
        return { rows: invitation ? [{ id: invitation.id }] : [], rowCount: invitation ? 1 : 0 }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return client
    },
  } as unknown as Pool

  const authService: AuthService = {
    async authenticate(email, password) {
      const foundUser = [...users.values()].find((item) => item.email === email)
      return foundUser && password === 'test-password' ? foundUser : null
    },
    async findActiveUser(userId) {
      return users.get(userId) ?? null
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

  async function login(account: AuthenticatedUser) {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: frontendOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: account.email, password: 'test-password' }),
    })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie')?.split(';')[0] ?? ''
  }

  return {
    baseUrl,
    invitations,
    memberships,
    transactionQueries,
    ownerCookie: await login(user),
    inviteeCookie: await login(invitedUser),
    notificationId,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

describe('group invitation API', () => {
  let server: Awaited<ReturnType<typeof startInvitationServer>>

  before(async () => {
    server = await startInvitationServer()
  })

  after(async () => {
    await server.close()
  })

  it('lists invitations for the matching signed-in email with group and inviter details', async () => {
    const response = await fetch(`${server.baseUrl}/api/groups/invitations/received`, {
      headers: { Cookie: server.inviteeCookie },
    })
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.invitations.length, 3)
    assert.equal(result.invitations[0].group_name, 'Platform Team')
    assert.equal(result.invitations[0].inviter_name, user.displayName)
  })

  it('lists only the signed-in user notifications and prevents reading another user notification', async () => {
    const unauthenticatedResponse = await fetch(`${server.baseUrl}/api/notifications`)
    assert.equal(unauthenticatedResponse.status, 401)

    const inviteeResponse = await fetch(`${server.baseUrl}/api/notifications`, {
      headers: { Cookie: server.inviteeCookie },
    })
    const inviteeResult = await inviteeResponse.json()
    assert.equal(inviteeResponse.status, 200)
    assert.equal(inviteeResult.unreadCount, 1)
    assert.equal(inviteeResult.notifications[0].type, 'GROUP_INVITATION')

    const ownerResponse = await fetch(`${server.baseUrl}/api/notifications`, {
      headers: { Cookie: server.ownerCookie },
    })
    const ownerResult = await ownerResponse.json()
    assert.equal(ownerResponse.status, 200)
    assert.equal(ownerResult.notifications.length, 0)

    const deniedRead = await fetch(
      `${server.baseUrl}/api/notifications/${server.notificationId}/read`,
      {
        method: 'PATCH',
        headers: { Cookie: server.ownerCookie, Origin: frontendOrigin },
      },
    )
    assert.equal(deniedRead.status, 404)

    const allowedRead = await fetch(
      `${server.baseUrl}/api/notifications/${server.notificationId}/read`,
      {
        method: 'PATCH',
        headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
      },
    )
    assert.equal(allowedRead.status, 204)
  })

  it('creates a time-limited invitation and returns an honest no-SMTP status with a usable link', async () => {
    const response = await fetch(`${server.baseUrl}/api/groups/${groupId}/invitations`, {
      method: 'POST',
      headers: {
        Cookie: server.ownerCookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'new-invitee@example.test', role: 'admin' }),
    })
    const result = await response.json()

    assert.equal(response.status, 201)
    assert.equal(result.emailStatus, 'not_configured')
    assert.match(result.inviteUrl, /^http:\/\/localhost:5173\/invite\/group\?token=/)
    assert.equal(result.invitation.role, 'admin')
    assert.ok(server.transactionQueries.some((query) => query.includes('INSERT INTO notifications')))
    assert.equal('inviteToken' in result, false)
  })

  it('previews a link invitation only for the matching signed-in email', async () => {
    const wrongAccountResponse = await fetch(`${server.baseUrl}/api/groups/invitations/secure-member-token`, {
      headers: { Cookie: server.ownerCookie },
    })
    assert.equal(wrongAccountResponse.status, 403)

    const response = await fetch(`${server.baseUrl}/api/groups/invitations/secure-member-token`, {
      headers: { Cookie: server.inviteeCookie },
    })
    const result = await response.json()

    assert.equal(response.status, 200)
    assert.equal(result.invitation.group_name, 'Platform Team')
    assert.equal(result.invitation.role, 'member')
  })

  it('rejects acceptance by a different email and atomically accepts for the invitee', async () => {
    const wrongAccountIdResponse = await fetch(
      `${server.baseUrl}/api/groups/invitations/${server.invitations[0]?.id}/accept`,
      {
        method: 'POST',
        headers: { Cookie: server.ownerCookie, Origin: frontendOrigin },
      },
    )
    assert.equal(wrongAccountIdResponse.status, 403)

    const wrongAccountResponse = await fetch(`${server.baseUrl}/api/groups/invitations/secure-member-token/accept`, {
      method: 'POST',
      headers: { Cookie: server.ownerCookie, Origin: frontendOrigin },
    })
    assert.equal(wrongAccountResponse.status, 403)
    assert.equal(server.memberships.has(invitedUser.id), false)

    const acceptResponse = await fetch(`${server.baseUrl}/api/groups/invitations/secure-member-token/accept`, {
      method: 'POST',
      headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
    })
    const result = await acceptResponse.json()

    assert.equal(acceptResponse.status, 200)
    assert.equal(result.groupId, groupId)
    assert.equal(server.memberships.get(invitedUser.id)?.role, 'member')
    assert.equal(server.invitations[0]?.accepted, true)
    assert.ok(server.transactionQueries.includes('COMMIT'))
    assert.ok(server.transactionQueries.some((query) => query.includes('group_invitation_accepted')))
    assert.ok(server.transactionQueries.some((query) => query.includes('UPDATE notifications')))

    const repeatedResponse = await fetch(`${server.baseUrl}/api/groups/invitations/secure-member-token/accept`, {
      method: 'POST',
      headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
    })
    assert.equal(repeatedResponse.status, 400)
  })

  it('declines an invitation only for the invited account', async () => {
    const invitationId = server.invitations[1]?.id
    assert.ok(invitationId)
    const wrongAccountResponse = await fetch(`${server.baseUrl}/api/groups/invitations/${invitationId}/decline`, {
      method: 'POST',
      headers: { Cookie: server.ownerCookie, Origin: frontendOrigin },
    })
    assert.equal(wrongAccountResponse.status, 403)

    const response = await fetch(`${server.baseUrl}/api/groups/invitations/${invitationId}/decline`, {
      method: 'POST',
      headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
    })
    assert.equal(response.status, 200)
    assert.equal(server.invitations[1]?.declined, true)
    assert.ok(server.transactionQueries.some((query) => query.includes('UPDATE notifications')))
  })

  it('rejects expired links and lets only group managers revoke pending invitations', async () => {
    const expiredResponse = await fetch(`${server.baseUrl}/api/groups/invitations/expired-invitation-token/accept`, {
      method: 'POST',
      headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
    })
    assert.equal(expiredResponse.status, 400)

    const invitationId = server.invitations[2]?.id
    assert.ok(invitationId)
    const deniedResponse = await fetch(`${server.baseUrl}/api/groups/${groupId}/invitations/${invitationId}`, {
      method: 'DELETE',
      headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
    })
    assert.equal(deniedResponse.status, 403)

    const response = await fetch(`${server.baseUrl}/api/groups/${groupId}/invitations/${invitationId}`, {
      method: 'DELETE',
      headers: { Cookie: server.ownerCookie, Origin: frontendOrigin },
    })
    assert.equal(response.status, 204)
    assert.equal(server.invitations[2]?.revoked, true)

    const acceptRevoked = await fetch(
      `${server.baseUrl}/api/groups/invitations/${invitationId}/accept`,
      {
        method: 'POST',
        headers: { Cookie: server.inviteeCookie, Origin: frontendOrigin },
      },
    )
    assert.equal(acceptRevoked.status, 400)
  })
})
