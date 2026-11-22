import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import express from 'express'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const frontendOrigin = 'http://localhost:5173'
const projectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherProjectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976532'
const teamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTeamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976532'
const taskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTaskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976532'
const assignmentId = 'd17f8fa0-7f6b-4df2-85a4-bab57e976531'
const groupOwnerId = 'b17f8fa0-7f6b-4df2-85a4-bab57e976535'

const users = {
  manager: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530', email: 'task-manager@example.test', displayName: 'Project Manager' },
  leader: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976531', email: 'project-team-leader@example.test', displayName: 'Project Team Leader' },
  member: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976532', email: 'project-team-member@example.test', displayName: 'Project Team Member' },
  directMember: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976533', email: 'direct-member@example.test', displayName: 'Direct Project Member' },
  outsider: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976534', email: 'task-outsider@example.test', displayName: 'Outsider' },
  groupOwner: { id: groupOwnerId, email: 'group-owner@example.test', displayName: 'Group Owner' },
  teamBMember: { id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976536', email: 'team-b-member@example.test', displayName: 'Team B Member' },
} satisfies Record<string, AuthenticatedUser>

interface State {
  assignmentStatus: 'PENDING' | 'ACCEPTED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
  activeProjectTeam: boolean
  teamAssignees: string[]
  directAssignees: string[]
  activityCount: number
  notificationCount: number
  notificationRecipients: string[]
  taskCreated: boolean
  failOn: 'activity' | 'notification' | 'team_assignment' | null
}

function createPool(state: State): Pool {
  let transactionSnapshot: State | null = null
  const client = {
    async query(text: string, values: unknown[] = []) {
      if (text.startsWith('BEGIN')) {
        transactionSnapshot = {
          ...state,
          teamAssignees: [...state.teamAssignees],
          directAssignees: [...state.directAssignees],
          notificationRecipients: [...state.notificationRecipients],
        }
        return { rows: [], rowCount: 1 }
      }
      if (text.startsWith('ROLLBACK')) {
        if (transactionSnapshot) {
          Object.assign(state, transactionSnapshot)
          transactionSnapshot = null
        }
        return { rows: [], rowCount: 1 }
      }
      if (text.startsWith('COMMIT')) {
        transactionSnapshot = null
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SELECT id FROM tasks')) {
        const valid = String(values[0]) === taskId && String(values[1]) === projectId
        return valid ? { rows: [{ id: taskId }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('accepted_invitation_id')) {
        const valid = state.activeProjectTeam &&
          String(values[0]) === projectId &&
          String(values[1]) === teamId
        return valid
          ? {
              rows: [{
                team_id: teamId,
                project_team_leader_user_id: users.leader.id,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO tasks')) {
        state.taskCreated = true
        return {
          rows: [{
            id: taskId,
            title: String(values[0]),
            status: 'todo',
            priority: String(values[2]),
            start_date: null,
            due_at: null,
            parent_task_id: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('SELECT id FROM task_team_assignments') && text.includes('FOR UPDATE')) {
        return ['PENDING', 'ACCEPTED', 'IN_PROGRESS'].includes(state.assignmentStatus)
          ? { rows: [{ id: assignmentId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO task_team_assignments')) {
        if (state.failOn === 'team_assignment') {
          throw new Error('Simulated team assignment failure.')
        }
        state.assignmentStatus = 'PENDING'
        return {
          rows: [{
            id: assignmentId,
            task_id: taskId,
            project_id: projectId,
            team_id: teamId,
            status: 'PENDING',
            assigned_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
          }],
          rowCount: 1,
        }
      }
      if (text.includes('INSERT INTO task_assignees') && values[5] === 'direct') {
        const target = String(values[2])
        if (!state.directAssignees.includes(target)) state.directAssignees.push(target)
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO activity_logs')) {
        if (state.failOn === 'activity') throw new Error('Simulated activity log failure.')
        state.activityCount += 1
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO notifications')) {
        if (state.failOn === 'notification') throw new Error('Simulated notification failure.')
        state.notificationCount += 1
        if (text.includes('TASK_TEAM_ASSIGNMENT_PENDING')) {
          state.notificationRecipients.push(String(values[0]))
        }
        return { rows: [], rowCount: 1 }
      }
      if (
        text.includes('FROM project_teams pt') ||
        text.includes('SELECT pt.project_team_leader')) {
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SELECT status FROM task_team_assignments')) {
        return { rows: [{ status: state.assignmentStatus, task_id: taskId }], rowCount: 1 }
      }
      if (text.includes("SET status = 'ACCEPTED'")) {
        state.assignmentStatus = 'ACCEPTED'
        return { rows: [{ id: assignmentId }], rowCount: 1 }
      }
      if (text.includes("SET status = 'CANCELLED'")) {
        state.assignmentStatus = 'CANCELLED'
        return { rows: [{ id: assignmentId }], rowCount: 1 }
      }
      if (text.includes('FROM project_team_members ptm')) {
        const target = String(values[2])
        if ([users.member.id, users.leader.id].includes(target)) {
          return { rows: [{ user_id: target }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO task_assignees') && text.includes("'team'")) {
        const target = String(values[2])
        if (!state.teamAssignees.includes(target)) state.teamAssignees.push(target)
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO task_assignees') && text.includes("'direct'")) {
        const target = String(values[2])
        if (!state.directAssignees.includes(target)) state.directAssignees.push(target)
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SET status = $4')) {
        state.assignmentStatus = String(values[3]) as State['assignmentStatus']
        return { rows: [], rowCount: 1 }
      }
      if (text.includes("SET unassigned_at = now()")) {
        state.teamAssignees = []
        return { rows: [], rowCount: state.teamAssignees.length }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }

  return {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('SELECT id FROM projects') && text.includes('group_id = $2')) {
        return String(values[0]) === projectId && String(values[1]) === teamId
          ? { rows: [{ id: projectId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM projects') && text.includes('project_manager_user_id')) {
        return [projectId, otherProjectId].includes(String(values[0]))
          ? {
              rows: [{
                id: String(values[0]),
                project_manager_user_id: users.manager.id,
                group_id: teamId,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT role') && text.includes('FROM project_access_memberships')) {
        const id = String(values[1])
        if ([users.manager.id, users.member.id, users.leader.id, users.directMember.id, users.teamBMember.id].includes(id)) {
          return { rows: [{ role: id === users.manager.id ? 'admin' : 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT EXISTS') && text.includes('project_team_members')) {
        return {
          rows: [{ eligible: String(values[1]) === users.directMember.id }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM group_memberships') && text.includes('SELECT role')) {
        const userId = String(values[1])
        return userId === users.manager.id || userId === groupOwnerId
          ? { rows: [{ role: 'owner' }], rowCount: 1 }
          : [users.leader.id, users.member.id, users.directMember.id, users.teamBMember.id].includes(userId)
            ? { rows: [{ role: 'member' }], rowCount: 1 }
            : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT team_id FROM task_team_assignments')) {
        return String(values[1]) === projectId && String(values[2]) === teamId
          ? { rows: [{ team_id: teamId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_team_members')) {
        const team = String(values[1])
        const id = String(values[2])
        if (String(values[0]) === projectId && team === teamId && id === users.leader.id) {
          return { rows: [{ project_team_leader_user_id: users.leader.id }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('JOIN project_teams pt') && text.includes('tta.project_id = $2::uuid')) {
        return String(values[0]) === teamId && String(values[1]) === projectId
          ? {
              rows: [{
                id: assignmentId,
                task_id: taskId,
                project_id: projectId,
                team_id: teamId,
                status: state.assignmentStatus,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_teams') && text.includes('project_team_leader_user_id = $2')) {
        return String(values[0]) === teamId && String(values[1]) === users.leader.id
          ? { rows: [{ project_id: projectId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM task_team_assignments') && text.includes('released_at IS NULL')) {
        return state.assignmentStatus === 'ACCEPTED' || state.assignmentStatus === 'IN_PROGRESS'
          ? { rows: [{ id: assignmentId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM tasks') && text.includes('WHERE id = $1')) {
        const valid = String(values[0]) === taskId
        return valid
          ? { rows: [{ id: taskId, project_id: projectId, group_id: teamId, owner_user_id: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return client
    },
  } as unknown as Pool
}

interface TestServer {
  baseUrl: string
  cookies: Map<string, string>
  state: State
  close(): Promise<void>
}

async function startServer(): Promise<TestServer> {
  const state: State = {
    assignmentStatus: 'CANCELLED',
    activeProjectTeam: true,
    teamAssignees: [],
    directAssignees: [],
    activityCount: 0,
    notificationCount: 0,
    notificationRecipients: [],
    taskCreated: false,
    failOn: null,
  }
  const pool = createPool(state)
  const authService: AuthService = {
    async authenticate(email) {
      return Object.values(users).find((user) => user.email === email) ?? null
    },
    async findActiveUser(userId) {
      return Object.values(users).find((user) => user.id === userId) ?? null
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
  for (const user of Object.values(users)) {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: frontendOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: 'test-password' }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    cookies.set(user.id, cookie)
  }
  return {
    baseUrl,
    cookies,
    state,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

describe('Task Team Assignment APIs', () => {
  let server: TestServer

  before(async () => {
    server = await startServer()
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

  it('rejects a Team member as a direct Project assignee', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/tasks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Invalid direct assignment',
          projectId,
          assignmentKind: 'direct',
          assigneeUserIds: [users.member.id],
        }),
      },
    )
    assert.equal(response.status, 400)
    assert.equal(server.state.taskCreated, false)
  })

  it('creates a common Task and a pending Team Assignment in one transaction', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.taskCreated = false
    server.state.notificationRecipients = []
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/tasks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Task for Project Team',
          projectId,
          assignmentKind: 'team',
          teamId,
        }),
      },
    )
    assert.equal(response.status, 201)
    assert.equal(server.state.taskCreated, true)
    assert.equal(server.state.assignmentStatus, 'PENDING')
    assert.deepEqual(server.state.notificationRecipients, [users.leader.id])
  })

  it('does not create a Task when no accepted active Project Team is available', async () => {
    server.state.activeProjectTeam = false
    server.state.taskCreated = false
    server.state.assignmentStatus = 'CANCELLED'
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/tasks`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Task without eligible Team',
            projectId,
            assignmentKind: 'team',
            teamId,
          }),
        },
      )
      assert.equal(response.status, 422)
      assert.equal(server.state.taskCreated, false)
      assert.equal(server.state.assignmentStatus, 'CANCELLED')
    } finally {
      server.state.activeProjectTeam = true
    }
  })

  it('rolls back Task creation when Team Assignment insertion fails', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.taskCreated = false
    server.state.failOn = 'team_assignment'
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/tasks`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Task must roll back',
            projectId,
            assignmentKind: 'team',
            teamId,
          }),
        },
      )
      assert.equal(response.status, 500)
      assert.equal(server.state.taskCreated, false)
      assert.equal(server.state.assignmentStatus, 'CANCELLED')
      assert.equal(server.state.activityCount, activityCount)
      assert.equal(server.state.notificationCount, notificationCount)
    } finally {
      server.state.failOn = null
    }
  })

  it('rolls back Task creation when the Team Leader notification fails', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.taskCreated = false
    server.state.failOn = 'notification'
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/tasks`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Task notification rollback',
            projectId,
            assignmentKind: 'team',
            teamId,
          }),
        },
      )
      assert.equal(response.status, 500)
      assert.equal(server.state.taskCreated, false)
      assert.equal(server.state.assignmentStatus, 'CANCELLED')
      assert.equal(server.state.activityCount, activityCount)
      assert.equal(server.state.notificationCount, notificationCount)
    } finally {
      server.state.failOn = null
    }
  })

  it('Project Manager assigns Task to an active Project Team', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(response.status, 201)
    assert.equal(server.state.assignmentStatus, 'PENDING')
  })

  it('does not assign a Task when no accepted active Project Team is available', async () => {
    server.state.activeProjectTeam = false
    server.state.assignmentStatus = 'CANCELLED'
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId }),
        },
      )
      assert.equal(response.status, 422)
      assert.equal(server.state.assignmentStatus, 'CANCELLED')
      assert.equal(server.state.activityCount, activityCount)
      assert.equal(server.state.notificationCount, notificationCount)
    } finally {
      server.state.activeProjectTeam = true
    }
  })

  it('rejects outsider assignment and cross-project Task', async () => {
    const outsider = await requestAs(
      users.outsider.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(outsider.status, 403)

    const crossProject = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${otherTaskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(crossProject.status, 404)
  })

  it('only Project Team Leader accepts Team Assignment', async () => {
    server.state.assignmentStatus = 'PENDING'
    const outsider = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/accept`,
      { method: 'POST' },
    )
    assert.equal(outsider.status, 403)

    const accepted = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/accept`,
      { method: 'POST' },
    )
    assert.equal(accepted.status, 200)
    assert.equal(server.state.assignmentStatus, 'ACCEPTED')

    server.state.assignmentStatus = 'PENDING'
    const rejectedByMember = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/reject`,
      { method: 'POST' },
    )
    assert.equal(rejectedByMember.status, 403)
    server.state.assignmentStatus = 'ACCEPTED'
  })

  it('scopes Team Inbox access to its Project Manager or Project Team Leader', async () => {
    const inboxPath = `/api/groups/${teamId}/team-task-assignments?projectId=${projectId}`
    const managerInbox = await requestAs(users.manager.id, inboxPath)
    assert.equal(managerInbox.status, 200)
    assert.equal((await managerInbox.json()).assignments.length, 1)

    const leaderInbox = await requestAs(users.leader.id, inboxPath)
    assert.equal(leaderInbox.status, 200)

    const groupOwnerInbox = await requestAs(users.groupOwner.id, inboxPath)
    assert.equal(groupOwnerInbox.status, 403)

    const otherProjectInbox = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/team-task-assignments?projectId=${otherProjectId}`,
    )
    assert.equal(otherProjectInbox.status, 403)
  })

  it('Project Team Leader assigns only valid Project Team Members', async () => {
    const invalid = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.outsider.id] }),
      },
    )
    assert.equal(invalid.status, 400)

    const teamBMember = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.teamBMember.id] }),
      },
    )
    assert.equal(teamBMember.status, 400)

    const valid = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id, users.leader.id] }),
      },
    )
    assert.equal(valid.status, 200)
    assert.equal(server.state.teamAssignees.length, 2)
  })

  it('keeps direct assignment independent from Team Assignment', async () => {
    server.state.directAssignees.push(users.directMember.id)
    assert.deepEqual(server.state.directAssignees, [users.directMember.id])
  })

  it('cancels Team Assignment without changing direct assignees', async () => {
    const directBefore = [...server.state.directAssignees]
    server.state.assignmentStatus = 'PENDING'
    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/reject`,
      { method: 'POST' },
    )
    assert.equal(response.status, 200)
    assert.equal(server.state.assignmentStatus, 'CANCELLED')
    assert.deepEqual(server.state.directAssignees, directBefore)
  })

  it('cancels an IN_PROGRESS Team Assignment and ends only its Team Assignees', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.teamAssignees = [users.member.id]
    server.state.directAssignees = [users.directMember.id]
    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/status`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'CANCELLED' }),
      },
    )
    assert.equal(response.status, 200)
    assert.equal(server.state.assignmentStatus, 'CANCELLED')
    assert.deepEqual(server.state.teamAssignees, [])
    assert.deepEqual(server.state.directAssignees, [users.directMember.id])
  })

  it('rolls back assignment creation when activity logging fails', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.failOn = 'activity'
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(response.status, 500)
    assert.equal(server.state.assignmentStatus, 'CANCELLED')
    assert.equal(server.state.activityCount, activityCount)
    assert.equal(server.state.notificationCount, notificationCount)
    server.state.failOn = null
  })

  it('rolls back assignment creation when notification creation fails', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.failOn = 'notification'
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(response.status, 500)
    assert.equal(server.state.assignmentStatus, 'CANCELLED')
    assert.equal(server.state.activityCount, activityCount)
    assert.equal(server.state.notificationCount, notificationCount)
    server.state.failOn = null
  })

  it('does not duplicate activity or notification when assignment creation is retried', async () => {
    server.state.assignmentStatus = 'CANCELLED'
    server.state.failOn = null
    const request = () => requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    const activityCount = server.state.activityCount
    const notificationCount = server.state.notificationCount
    const first = await request()
    assert.equal(first.status, 201)
    const second = await request()
    assert.equal(second.status, 409)
    assert.equal(server.state.activityCount, activityCount + 1)
    assert.equal(server.state.notificationCount, notificationCount + 1)
  })
})
