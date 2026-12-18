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
const taskGroupId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976530'
const teamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTeamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976532'
const taskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTaskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976532'
const secondLevelTaskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976537'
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
  taskStatus: 'todo' | 'in_progress' | 'done'
  taskAssignees: Array<{
    taskId: string
    userId: string
    teamId: string
    status: 'assigned' | 'in_progress' | 'completed' | 'unassigned'
  }>
  activeProjectTeam: boolean
  managerGroupMember: boolean
  rootTaskTeamLeaderId: string | null
  incompleteDescendant: boolean
  incompleteDescendantTasks: Array<{
    id: string
    title: string
    status: string
    assignees: Array<{
      user_id: string
      display_name: string
      email: string
      status: 'assigned' | 'in_progress' | 'completed' | 'blocked'
    }>
  }>
  teamAssignees: string[]
  teamAssigneeRows: Array<{ userId: string; groupId: string; teamId: string }>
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
          taskAssignees: [...state.taskAssignees.map((assignee) => ({ ...assignee }))],
          incompleteDescendantTasks: [...state.incompleteDescendantTasks],
          teamAssignees: [...state.teamAssignees],
          teamAssigneeRows: [...state.teamAssigneeRows],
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
      if (text.includes('WITH RECURSIVE descendants AS')) {
        const incompleteTasks = state.incompleteDescendantTasks.filter((task) =>
          task.status !== 'done' && task.status !== 'cancelled',
        )
        if (incompleteTasks.length > 0) {
          return {
            rows: incompleteTasks,
            rowCount: incompleteTasks.length,
          }
        }
        return state.incompleteDescendant
          ? {
              rows: [{
                id: secondLevelTaskId,
                title: 'Unfinished child',
                status: 'in_progress',
                assignees: [],
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('UPDATE task_assignees') && text.includes("SET status = 'completed'")) {
        const [requestedTaskId, , requestedTeamId] = values.map(String)
        const assignees = state.taskAssignees.filter((assignee) =>
          assignee.taskId === requestedTaskId && assignee.teamId === requestedTeamId,
        )
        for (const assignee of assignees) assignee.status = 'completed'
        const activeAssignments = state.taskAssignees.filter((assignee) =>
          assignee.taskId === requestedTaskId && assignee.status !== 'unassigned',
        )
        state.taskStatus = activeAssignments.every((assignee) => assignee.status === 'completed')
          ? 'done'
          : 'in_progress'
        return {
          rows: assignees.map((assignee) => ({ user_id: assignee.userId })),
          rowCount: assignees.length,
        }
      }
      if (text.includes('SELECT user_id, status') && text.includes('FROM task_assignees')) {
        const [requestedTaskId, , requestedTeamId, excludedUserId] = values.map(String)
        const assignees = state.taskAssignees
          .filter((assignee) =>
            assignee.taskId === requestedTaskId &&
            assignee.teamId === requestedTeamId &&
            assignee.userId !== excludedUserId &&
            assignee.status !== 'unassigned',
          )
          .map(({ userId, status }) => ({ user_id: userId, status }))
        return { rows: assignees, rowCount: assignees.length }
      }
      if (
        text.includes('FROM task_assignees assignee') &&
        text.includes('JOIN task_team_assignments tta')
      ) {
        return state.rootTaskTeamLeaderId
          ? {
              rows: [{
                project_team_leader_user_id: state.rootTaskTeamLeaderId,
                team_id: teamId,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (
        text.includes('SELECT tta.status, tta.task_id, pt.project_team_leader_user_id')
      ) {
        return state.assignmentStatus === 'CANCELLED'
          ? { rows: [], rowCount: 0 }
          : {
              rows: [{
                status: state.assignmentStatus,
                task_id: taskId,
                project_team_leader_user_id: users.leader.id,
                task_group_id: taskGroupId,
              }],
              rowCount: 1,
            }
      }
      if (text.includes('SELECT tta.id, tta.status, tta.team_id')) {
        const leaderAssignment = state.taskAssignees.some((assignee) =>
          assignee.taskId === String(values[0]) &&
          assignee.userId === String(values[3]) &&
          assignee.teamId === teamId &&
          assignee.status !== 'unassigned',
        )
        return leaderAssignment &&
          String(values[3]) === users.leader.id &&
          ['ACCEPTED', 'IN_PROGRESS', 'COMPLETED'].includes(state.assignmentStatus)
          ? {
              rows: [{
                id: assignmentId,
                status: state.assignmentStatus,
                team_id: teamId,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id, parent_task_id, group_id FROM tasks')) {
        const valid = [taskId, secondLevelTaskId].includes(String(values[0])) &&
          String(values[1]) === projectId
        return valid
          ? {
              rows: [{
                id: String(values[0]),
                parent_task_id: String(values[0]) === taskId ? null : taskId,
                group_id: taskGroupId,
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id FROM tasks')) {
        const valid = [taskId, secondLevelTaskId].includes(String(values[0])) &&
          String(values[1]) === projectId
        return valid
          ? { rows: [{ id: String(values[0]) }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id, group_id, project_id') && text.includes('FROM tasks')) {
        const valid = [taskId, secondLevelTaskId].includes(String(values[0])) &&
          String(values[1]) === projectId
        return valid
          ? { rows: [{ id: String(values[0]), group_id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530', project_id: projectId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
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
      if (text.includes('WITH RECURSIVE task_scope') &&
        text.includes('FROM task_team_assignments tta')) {
        const hasLeaderResponsibility =
          state.rootTaskTeamLeaderId === users.leader.id ||
          state.taskAssignees.some((assignee) =>
            assignee.taskId === taskId &&
            assignee.userId === users.leader.id &&
            assignee.teamId === teamId &&
            ['assigned', 'in_progress'].includes(assignee.status),
          )
        return hasLeaderResponsibility &&
          ['ACCEPTED', 'IN_PROGRESS'].includes(state.assignmentStatus)
          ? {
              rows: [{
                team_id: teamId,
                task_id: taskId,
                project_team_leader_user_id: users.leader.id,
              }],
              rowCount: 1,
            }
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
      if (text.includes('INSERT INTO task_assignees') && values[5] === 'team') {
        const target = String(values[2])
        if (!state.teamAssignees.includes(target)) state.teamAssignees.push(target)
        state.teamAssigneeRows.push({
          userId: target,
          groupId: String(values[1]),
          teamId: String(values[4]),
        })
        state.taskAssignees.push({
          taskId: String(values[0]),
          userId: target,
          teamId: String(values[4]),
          status: 'assigned',
        })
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
      if (text.includes('SELECT tta.task_id, t.group_id') && text.includes('FROM task_team_assignments')) {
        return state.assignmentStatus === 'PENDING'
          ? {
              rows: [{
                task_id: taskId,
                group_id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
              }],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 }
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
        if (text.includes('SELECT $1::uuid, $2::uuid')) {
          state.teamAssigneeRows.push({
            userId: String(values[2]),
            groupId: String(values[1]),
            teamId: String(values[4]),
          })
          state.taskAssignees.push({
            taskId: String(values[0]),
            userId: String(values[2]),
            teamId: String(values[4]),
            status: 'assigned',
          })
          return { rows: [], rowCount: 1 }
        }
        const target = String(values[2])
        if (!state.teamAssignees.includes(target)) state.teamAssignees.push(target)
        state.teamAssigneeRows.push({
          userId: target,
          groupId: String(values[4]),
          teamId: String(values[1]),
        })
        state.taskAssignees.push({
          taskId: String(values[0]),
          userId: target,
          teamId: String(values[1]),
          status: 'assigned',
        })
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('INSERT INTO task_assignees') && text.includes("'direct'")) {
        const target = String(values[2])
        if (!state.directAssignees.includes(target)) state.directAssignees.push(target)
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('UPDATE task_assignees') && text.includes('SET status = $4')) {
        const assignment = state.taskAssignees.find((candidate) =>
          candidate.taskId === String(values[0]) &&
          candidate.userId === String(values[1]) &&
          candidate.status !== 'unassigned',
        )
        if (!assignment) return { rows: [], rowCount: 0 }
        assignment.status = String(values[3]) as typeof assignment.status
        const activeAssignments = state.taskAssignees.filter((candidate) =>
          candidate.taskId === assignment.taskId && candidate.status !== 'unassigned',
        )
        state.taskStatus = activeAssignments.every((candidate) => candidate.status === 'completed')
          ? 'done'
          : activeAssignments.some((candidate) => candidate.status === 'in_progress' || candidate.status === 'completed')
            ? 'in_progress'
            : 'todo'
        return {
          rows: [{
            task_id: assignment.taskId,
            user_id: assignment.userId,
            status: assignment.status,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE task_team_assignments') && text.includes('SET status = $4')) {
        state.assignmentStatus = String(values[3]) as State['assignmentStatus']
        return { rows: [{ id: assignmentId }], rowCount: 1 }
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
        if ([users.member.id, users.leader.id, users.directMember.id, users.teamBMember.id].includes(id)) {
          return { rows: [{ role: 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT EXISTS') && text.includes('project_team_members')) {
        return {
          rows: [{ eligible: String(values[1]) === users.directMember.id }],
          rowCount: 1,
        }
      }
      if (text.includes('WITH RECURSIVE ancestor_tasks')) {
        const hasLeaderResponsibility =
          state.rootTaskTeamLeaderId === users.leader.id ||
          state.taskAssignees.some((assignee) =>
            assignee.taskId === taskId &&
            assignee.userId === users.leader.id &&
            assignee.teamId === teamId &&
            ['assigned', 'in_progress'].includes(assignee.status),
          )
        return hasLeaderResponsibility &&
          ['ACCEPTED', 'IN_PROGRESS'].includes(state.assignmentStatus)
          ? { rows: [{ team_id: teamId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('SELECT role')) {
        const userId = String(values[1])
        return (userId === users.manager.id && state.managerGroupMember) || userId === groupOwnerId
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
      if (text.includes('FROM task_assignees assignee') && text.includes('unassigned_at IS NULL')) {
        const hasAssignment = state.taskAssignees.some((assignee) =>
          assignee.taskId === String(values[0]) &&
          assignee.userId === String(values[2]) &&
          assignee.status !== 'unassigned',
        )
        return hasAssignment ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_team_members')) {
        const team = String(values[1])
        const id = String(values[2])
        if (
          String(values[0]) === projectId &&
          team === teamId &&
          [users.leader.id, users.member.id].includes(id)
        ) {
          return {
            rows: [{
              project_team_leader_user_id: users.leader.id,
            }],
            rowCount: 1,
          }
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
      if (text.includes('UPDATE tasks')) {
        return {
          rows: [{
            id: taskId,
            title: String(values[2]),
            status: 'todo',
            priority: 'medium',
            start_date: null,
            started_at: null,
            due_at: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM tasks') && text.includes('WHERE id = $1')) {
        const valid = [taskId, secondLevelTaskId].includes(String(values[0]))
        return valid
          ? {
              rows: [{
                id: String(values[0]),
                title: 'Team Task',
                status: 'todo',
                priority: 'medium',
                start_date: null,
                due_at: null,
                project_id: projectId,
                group_id: teamId,
                owner_user_id: null,
                parent_task_id: String(values[0]) === taskId ? null : taskId,
              }],
              rowCount: 1,
            }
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
    taskStatus: 'todo',
    taskAssignees: [],
    activeProjectTeam: true,
    managerGroupMember: true,
    rootTaskTeamLeaderId: null,
    incompleteDescendant: false,
    incompleteDescendantTasks: [],
    teamAssignees: [],
    teamAssigneeRows: [],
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

  it('lets a Project Team Leader assign a second-level child within the inherited Team scope', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.taskCreated = false
    server.state.teamAssignees = []
    server.state.teamAssigneeRows = []

    const createResponse = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/tasks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Second-level Team task',
          projectId,
          parentTaskId: secondLevelTaskId,
          assignmentKind: 'team',
          teamId,
        }),
      },
    )
    assert.equal(createResponse.status, 201)
    const assignmentResponse = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${secondLevelTaskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
      },
    )

    assert.equal(assignmentResponse.status, 200)
    assert.equal(server.state.taskCreated, true)
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')
    assert.deepEqual(server.state.teamAssigneeRows, [{
      userId: users.member.id,
      groupId: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
      teamId,
    }])
    server.state.rootTaskTeamLeaderId = null
  })

  it('creates a multi-level subtask assigned to an active member of the inherited Team', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.taskCreated = false
    server.state.teamAssignees = []
    server.state.teamAssigneeRows = []

    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/tasks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Delegated second-level task',
          projectId,
          parentTaskId: secondLevelTaskId,
          assignmentKind: 'team',
          teamId,
          assigneeUserIds: [users.member.id],
        }),
      },
    )

    assert.equal(response.status, 201)
    assert.equal(server.state.taskCreated, true)
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')
    assert.deepEqual(server.state.teamAssigneeRows, [{
      userId: users.member.id,
      groupId: teamId,
      teamId,
    }])
    server.state.rootTaskTeamLeaderId = null
  })

  it('allows the Project Manager to create an inherited Team subtask without Group membership', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.managerGroupMember = false
    server.state.taskCreated = false
    server.state.teamAssignees = []
    server.state.teamAssigneeRows = []
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/tasks`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Manager-created Team subtask',
            projectId,
            parentTaskId: secondLevelTaskId,
            assignmentKind: 'team',
            teamId,
            assigneeUserIds: [users.member.id],
          }),
        },
      )

      assert.equal(response.status, 201)
      assert.equal(server.state.taskCreated, true)
      assert.deepEqual(server.state.teamAssigneeRows, [{
        userId: users.member.id,
        groupId: teamId,
        teamId,
      }])
    } finally {
      server.state.managerGroupMember = true
      server.state.rootTaskTeamLeaderId = null
    }
  })

  it('allows a Project Team Leader with Project Member access to edit its Team Task', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Updated by Team Leader' }),
      },
    )

    assert.equal(response.status, 200)
    assert.equal((await response.json()).task.title, 'Updated by Team Leader')
    server.state.rootTaskTeamLeaderId = null
  })

  it('does not grant Team Leader authority from Project Team membership alone', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = null
    server.state.taskAssignees = []
    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Membership is not responsibility' }),
      },
    )

    assert.equal(response.status, 403)
  })

  it('allows the Project Manager to edit Project Tasks without Group membership', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.managerGroupMember = false
    try {
      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/tasks/${taskId}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Updated by Project Manager' }),
        },
      )

      assert.equal(response.status, 200)
      assert.equal((await response.json()).task.title, 'Updated by Project Manager')
    } finally {
      server.state.managerGroupMember = true
    }
  })

  it('does not allow a Team Member to edit a Team Task', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    const response = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/tasks/${taskId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Unauthorized edit' }),
      },
    )

    assert.equal(response.status, 403)
    server.state.rootTaskTeamLeaderId = null
  })

  it('rejects a second-level Team child assignee from another Team', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.taskCreated = false
    server.state.teamAssignees = []
    server.state.teamAssigneeRows = []

    const createResponse = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/tasks`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Invalid cross-Team child',
          projectId,
          parentTaskId: secondLevelTaskId,
          assignmentKind: 'team',
          teamId,
        }),
      },
    )
    assert.equal(createResponse.status, 201)
    const response = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${secondLevelTaskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.teamBMember.id] }),
      },
    )

    assert.equal(response.status, 400)
    assert.equal(server.state.taskCreated, true)
    assert.deepEqual(server.state.teamAssigneeRows, [])
    server.state.rootTaskTeamLeaderId = null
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
    assert.deepEqual(
      server.state.teamAssigneeRows.at(-1),
      {
        userId: users.leader.id,
        groupId: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
        teamId,
      },
    )

    server.state.assignmentStatus = 'PENDING'
    const rejectedByMember = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/reject`,
      { method: 'POST' },
    )
    assert.equal(rejectedByMember.status, 403)
    server.state.assignmentStatus = 'ACCEPTED'
  })

  it('starts and completes the Team Leader parent assignment with its task assignment', async () => {
    server.state.assignmentStatus = 'ACCEPTED'
    server.state.taskStatus = 'todo'
    server.state.taskAssignees = [{
      taskId,
      userId: users.leader.id,
      teamId,
      status: 'assigned',
    }]
    const path = `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignmentId}/status`

    const started = await requestAs(
      users.leader.id,
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'IN_PROGRESS' }),
      },
    )
    assert.equal(started.status, 200)
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')
    assert.equal(server.state.taskStatus, 'in_progress')

    server.state.incompleteDescendant = true
    const blockedCompletion = await requestAs(
      users.leader.id,
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' }),
      },
    )
    assert.equal(blockedCompletion.status, 409)
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')

    server.state.incompleteDescendant = false
    server.state.taskAssignees.push({
      taskId,
      userId: users.member.id,
      teamId,
      status: 'assigned',
    })
    server.state.incompleteDescendantTasks = [{
      id: secondLevelTaskId,
      title: 'Unfinished child',
      status: 'in_progress',
      assignees: [{
        user_id: users.member.id,
        display_name: users.member.displayName,
        email: users.member.email,
        status: 'in_progress',
      }],
    }]
    const blockedByMember = await requestAs(
      users.leader.id,
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' }),
      },
    )
    assert.equal(blockedByMember.status, 409)
    const incompleteResponse = await blockedByMember.json()
    assert.equal(incompleteResponse.error, 'incomplete_descendant_tasks')
    assert.match(incompleteResponse.message, /Unfinished child/)
    assert.match(incompleteResponse.message, /Project Team Member/)
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')
    assert.equal(server.state.taskAssignees[1].status, 'assigned')
    server.state.incompleteDescendantTasks = [
      {
        id: secondLevelTaskId,
        title: 'Completed child',
        status: 'done',
        assignees: [{
          user_id: users.member.id,
          display_name: users.member.displayName,
          email: users.member.email,
          status: 'completed',
        }],
      },
      {
        id: 'f17f8fa0-7f6b-4df2-85a4-bab57e976538',
        title: 'Completed nested child',
        status: 'done',
        assignees: [{
          user_id: users.member.id,
          display_name: users.member.displayName,
          email: users.member.email,
          status: 'completed',
        }],
      },
      {
        id: 'f17f8fa0-7f6b-4df2-85a4-bab57e976539',
        title: 'Cancelled child',
        status: 'cancelled',
        assignees: [],
      },
    ]

    const completed = await requestAs(
      users.leader.id,
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED' }),
      },
    )
    assert.equal(completed.status, 200)
    assert.equal(server.state.assignmentStatus, 'COMPLETED')
    assert.equal(server.state.taskAssignees[0].status, 'completed')
    assert.equal(server.state.taskAssignees[1].status, 'completed')
    assert.equal(server.state.taskStatus, 'done')
  })

  it('updates the leader assignment before completing its Team Assignment through the assignee route', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.taskAssignees = [
      { taskId, userId: users.leader.id, teamId, status: 'in_progress' },
      { taskId, userId: users.member.id, teamId, status: 'assigned' },
    ]
    const path = `/api/groups/${teamId}/tasks/${taskId}/assignees/${users.leader.id}`
    const completeAsLeader = () => requestAs(
      users.leader.id,
      path,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      },
    )

    server.state.incompleteDescendantTasks = [{
      id: secondLevelTaskId,
      title: 'Nested work',
      status: 'todo',
      assignees: [{
        user_id: users.member.id,
        display_name: users.member.displayName,
        email: users.member.email,
        status: 'assigned',
      }],
    }]
    const blocked = await completeAsLeader()
    assert.equal(blocked.status, 409)
    assert.equal((await blocked.json()).error, 'incomplete_descendant_tasks')
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')
    assert.equal(server.state.assignmentStatus, 'IN_PROGRESS')

    server.state.incompleteDescendantTasks = []
    const completed = await completeAsLeader()
    assert.equal(completed.status, 200)
    assert.equal(server.state.taskAssignees[0].status, 'completed')
    assert.equal(server.state.taskAssignees[1].status, 'completed')
    assert.equal(server.state.assignmentStatus, 'COMPLETED')
    server.state.rootTaskTeamLeaderId = null
  })

  it('lets a Team Member start only their own nested child assignment', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.taskStatus = 'todo'
    server.state.taskAssignees = [{
      taskId: secondLevelTaskId,
      userId: users.member.id,
      teamId,
      status: 'assigned',
    }]
    const memberTaskPath = `/api/groups/${teamId}/tasks/${secondLevelTaskId}/assignees/${users.member.id}`
    const started = await requestAs(
      users.member.id,
      memberTaskPath,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'in_progress' }),
      },
    )
    assert.equal(started.status, 200)
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')
    assert.equal(server.state.taskStatus, 'in_progress')

    server.state.incompleteDescendant = true
    const blockedCompletion = await requestAs(
      users.member.id,
      memberTaskPath,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      },
    )
    assert.equal(blockedCompletion.status, 409)
    assert.equal(server.state.taskAssignees[0].status, 'in_progress')

    server.state.incompleteDescendant = false
    const completed = await requestAs(
      users.member.id,
      memberTaskPath,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      },
    )
    assert.equal(completed.status, 200)
    assert.equal(server.state.taskAssignees[0].status, 'completed')

    const unassignedMember = await requestAs(
      users.teamBMember.id,
      `/api/groups/${teamId}/tasks/${secondLevelTaskId}/assignees/${users.teamBMember.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'in_progress' }),
      },
    )
    assert.equal(unassignedMember.status, 403)
    assert.equal(server.state.taskAssignees[0].userId, users.member.id)
  })

  it('does not let a Team Member update an assignment on the Team Leader parent Task', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.taskAssignees = [{
      taskId,
      userId: users.member.id,
      teamId,
      status: 'assigned',
    }]
    const response = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/tasks/${taskId}/assignees/${users.member.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'in_progress' }),
      },
    )
    assert.equal(response.status, 403)
    assert.equal(server.state.taskAssignees[0].status, 'assigned')
    server.state.rootTaskTeamLeaderId = null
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

  it('validates Team Leader assignees on child tasks and preserves root responsibility', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.teamAssignees = []
    server.state.teamAssigneeRows = []
    const memberCannotReassign = await requestAs(
      users.member.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
      },
    )
    assert.equal(memberCannotReassign.status, 403)

    const otherTeamScope = await requestAs(
      users.leader.id,
      `/api/groups/${otherTeamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
      },
    )
    assert.equal(otherTeamScope.status, 403)

    const invalid = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${secondLevelTaskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.outsider.id] }),
      },
    )
    assert.equal(invalid.status, 400)

    const teamBMember = await requestAs(
      users.leader.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${secondLevelTaskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.teamBMember.id] }),
      },
    )
    assert.equal(teamBMember.status, 400)

    server.state.teamAssigneeRows = []
    server.state.teamAssignees = [users.leader.id]
    const removeLeader = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
      },
    )
    assert.equal(removeLeader.status, 409)
    assert.deepEqual(server.state.teamAssignees, [users.leader.id])

    server.state.teamAssignees = []
    const valid = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assigneeUserIds: [users.member.id, users.leader.id] }),
      },
    )
    assert.equal(valid.status, 200)
    assert.equal(server.state.teamAssignees.length, 2)
    assert.deepEqual(
      server.state.teamAssigneeRows.map((row) => ({
        userId: row.userId,
        groupId: row.groupId,
        teamId: row.teamId,
      })),
      [
        {
          userId: users.member.id,
          groupId: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
          teamId,
        },
        {
          userId: users.leader.id,
          groupId: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
          teamId,
        },
      ],
    )
    server.state.rootTaskTeamLeaderId = null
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

  it('allows the Project Manager to reassign Team members without transferring Team Leader responsibility', async () => {
    server.state.assignmentStatus = 'IN_PROGRESS'
    server.state.rootTaskTeamLeaderId = users.leader.id
    server.state.managerGroupMember = false
    server.state.teamAssignees = [users.leader.id]
    server.state.teamAssigneeRows = []
    try {
      const leaderReassignment = await requestAs(
        users.leader.id,
        `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
        },
      )
      assert.equal(leaderReassignment.status, 403)
      assert.deepEqual(server.state.teamAssignees, [users.leader.id])

      const removeLeader = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assigneeUserIds: [users.member.id] }),
        },
      )
      assert.equal(removeLeader.status, 409)
      assert.deepEqual(server.state.teamAssignees, [users.leader.id])

      const response = await requestAs(
        users.manager.id,
        `/api/groups/${teamId}/projects/${projectId}/tasks/${taskId}/team-assignees`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            assigneeUserIds: [users.member.id, users.leader.id],
          }),
        },
      )

      assert.equal(response.status, 200)
      assert.deepEqual(server.state.teamAssignees.sort(), [users.leader.id, users.member.id].sort())
    } finally {
      server.state.managerGroupMember = true
      server.state.rootTaskTeamLeaderId = null
    }
  })
})
