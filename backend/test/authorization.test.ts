import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import express from 'express'
import session from 'express-session'
import type { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'
import {
  resolveProjectAccess,
  requireTeamLeader,
  requireProjectTeamLeader,
  requireProjectTeamMember,
  requireTaskAccess,
  requireActiveTeamTaskAssignment,
} from '../src/authorization.js'

const frontendOrigin = 'http://localhost:5173'
const projectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherProjectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976532'
const teamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976531'
const otherTeamId = 'c17f8fa0-7f6b-4df2-85a4-bab57e976532'
const taskId = 'f17f8fa0-7f6b-4df2-85a4-bab57e976531'
const personalTaskId = 'a27f8fa0-7f6b-4df2-85a4-bab57e976531'

const users = {
  manager: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
    email: 'manager@example.test',
    displayName: 'Project Manager',
  },
  member: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976531',
    email: 'member@example.test',
    displayName: 'Project Member',
  },
  teamMember: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976532',
    email: 'team-member@example.test',
    displayName: 'Team Member',
  },
  teamLeader: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976533',
    email: 'team-leader@example.test',
    displayName: 'Team Leader',
  },
  projectTeamLeader: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976534',
    email: 'project-team-leader@example.test',
    displayName: 'Project Team Leader',
  },
  outsider: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976535',
    email: 'outsider@example.test',
    displayName: 'Outsider',
  },
} satisfies Record<string, AuthenticatedUser>

function createAuthorizationPool(): Pool {
  return {
    async query(text: string, values: unknown[] = []) {
      if (
        text.includes('SELECT group_id FROM projects') &&
        String(values[0]) === projectId &&
        String(values[1]) === teamId
      ) {
        return { rows: [{ group_id: teamId }], rowCount: 1 }
      }
      if (
        text.includes('SELECT id FROM projects') &&
        String(values[0]) === projectId &&
        String(values[1]) === teamId
      ) {
        return { rows: [{ id: projectId }], rowCount: 1 }
      }
      if (
        text.includes('FROM projects p') &&
        text.includes('WHERE p.id = $1') &&
        String(values[0]) === projectId
      ) {
        return {
          rows: [{
            id: projectId,
            name: 'Authorized Project',
            description: null,
            archived_at: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM projects') && text.includes('project_manager_user_id')) {
        const id = String(values[0])
        if (id === projectId) {
          return {
            rows: [{
              id: projectId,
              project_manager_user_id: users.manager.id,
              group_id: teamId,
            }],
            rowCount: 1,
          }
        }
        if (id === otherProjectId) {
          return {
            rows: [{
              id: otherProjectId,
              project_manager_user_id: users.manager.id,
              group_id: otherTeamId,
            }],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_access_memberships')) {
        const id = String(values[1])
        if (id === users.member.id) {
          return { rows: [{ role: 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_memberships pm')) {
        const id = String(values[1])
        if (id === users.member.id) {
          return { rows: [{ role: 'member', group_id: teamId }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('SELECT role')) {
        const id = String(values[1])
        if (id === users.teamLeader.id) {
          return { rows: [{ role: 'owner' }], rowCount: 1 }
        }
        if ([users.teamMember.id, users.projectTeamLeader.id].includes(id)) {
          return { rows: [{ role: 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_team_members')) {
        if (String(values[0]) !== projectId) {
          return { rows: [], rowCount: 0 }
        }
        const team = String(values[1])
        const id = String(values[2])
        if (team === teamId && id === users.projectTeamLeader.id) {
          return { rows: [{ project_team_leader_user_id: users.projectTeamLeader.id }], rowCount: 1 }
        }
        if (team === teamId && id === users.member.id) {
          return { rows: [{ project_team_leader_user_id: users.projectTeamLeader.id }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM tasks') && text.includes('owner_user_id')) {
        if (String(values[0]) === personalTaskId) {
          return {
            rows: [{
              id: personalTaskId,
              project_id: null,
              group_id: null,
              owner_user_id: users.manager.id,
            }],
            rowCount: 1,
          }
        }
        if (String(values[0]) === taskId) {
          return {
            rows: [{
              id: taskId,
              project_id: projectId,
              group_id: teamId,
              owner_user_id: null,
            }],
            rowCount: 1,
          }
        }
      }
      if (text.includes('FROM task_team_assignments')) {
        if (
          String(values[0]) === taskId &&
          String(values[1]) === projectId &&
          String(values[2]) === teamId
        ) {
          return { rows: [{ id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976531' }], rowCount: 1 }
        }
      }
      if (text.includes('SELECT project_id FROM tasks WHERE id = $1 AND group_id = $2')) {
        return String(values[0]) === taskId && String(values[1]) === teamId
          ? { rows: [{ project_id: projectId }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM task_comments c')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO task_comments')) {
        return {
          rows: [{
            id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976530',
            task_id: taskId,
            author_user_id: users.member.id,
            body: String(values[2]),
            created_at: new Date().toISOString(),
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as Pool
}

describe('Authorization Core', () => {
  it('resolves Project Manager and Project Member through Project-wide access', async () => {
    const pool = createAuthorizationPool()
    const manager = await resolveProjectAccess(pool, projectId, users.manager.id)
    const member = await resolveProjectAccess(pool, projectId, users.member.id)
    assert.equal(manager?.isProjectManager, true)
    assert.equal(manager?.role, 'admin')
    assert.equal(member?.isProjectManager, false)
    assert.equal(member?.role, 'member')
  })

  it('rejects Team Member that only belongs to a Team', async () => {
    const pool = createAuthorizationPool()
    assert.equal(await resolveProjectAccess(pool, projectId, users.teamMember.id), null)
  })

  it('does not grant Project access to Team Leader', async () => {
    const pool = createAuthorizationPool()
    assert.equal(await resolveProjectAccess(pool, projectId, users.teamLeader.id), null)
  })

  it('distinguishes Team Leader and Project Team Leader', async () => {
    const pool = createAuthorizationPool()
    assert.equal((await requireTeamLeader(pool, teamId, users.teamLeader.id))?.role, 'owner')
    assert.equal(await requireTeamLeader(pool, teamId, users.projectTeamLeader.id), null)
    assert.equal((await requireProjectTeamLeader(pool, projectId, teamId, users.projectTeamLeader.id))?.isLeader, true)
    assert.equal(await requireProjectTeamLeader(pool, projectId, teamId, users.teamLeader.id), null)
  })

  it('restricts Project Team Leader to its Project Team', async () => {
    const pool = createAuthorizationPool()
    assert.equal(await requireProjectTeamLeader(pool, otherProjectId, teamId, users.projectTeamLeader.id), null)
    assert.equal(await requireProjectTeamLeader(pool, projectId, otherTeamId, users.projectTeamLeader.id), null)
  })

  it('requires active Project Team Member for Team access', async () => {
    const pool = createAuthorizationPool()
    assert.equal((await requireProjectTeamMember(pool, projectId, teamId, users.projectTeamLeader.id))?.isLeader, true)
    assert.equal(await requireProjectTeamMember(pool, projectId, teamId, users.teamMember.id), null)
  })

  it('protects Task scope for project and rejects outsiders', async () => {
    const pool = createAuthorizationPool()
    assert.equal((await requireTaskAccess(pool, taskId, users.member.id))?.projectId, projectId)
    assert.equal(await requireTaskAccess(pool, taskId, users.outsider.id), null)
  })

  it('preserves Personal Task owner access', async () => {
    const pool = createAuthorizationPool()
    const context = await requireTaskAccess(pool, personalTaskId, users.manager.id)
    assert.equal(context?.isPersonalOwner, true)
    assert.equal(context?.projectId, null)
  })

  it('accepts active Team Assignment for Team scope', async () => {
    const pool = createAuthorizationPool()
    assert.equal(await requireActiveTeamTaskAssignment(pool, taskId, projectId, teamId), true)
  })
})

interface TestServer {
  baseUrl: string
  cookie: string
  close(): Promise<void>
}

async function startHttpServer(): Promise<TestServer> {
  const pool = createAuthorizationPool()
  const authService: AuthService = {
    async authenticate(email) {
      return Object.values(users).find((value) => value.email === email) ?? null
    },
    async findActiveUser(userId) {
      return Object.values(users).find((value) => value.id === userId) ?? null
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
    body: JSON.stringify({ email: users.member.email, password: 'test-password' }),
  })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return {
    baseUrl,
    cookie,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

describe('Authorization Core HTTP scope', () => {
  let server: TestServer

  before(async () => {
    server = await startHttpServer()
  })

  after(async () => {
    await server.close()
  })

  it('allows Project Member to read Project detail', async () => {
    const response = await fetch(`${server.baseUrl}/api/groups/${teamId}/projects/${projectId}`, {
      headers: { Cookie: server.cookie },
    })
    assert.equal(response.status, 200)
  })

  it('allows a direct Project Member to read only that Project task list', async () => {
    const response = await fetch(
      `${server.baseUrl}/api/groups/${teamId}/tasks?projectId=${projectId}`,
      { headers: { Cookie: server.cookie } },
    )
    assert.equal(response.status, 200)
  })

  it('rejects unauthenticated Comment/Task access', async () => {
    const response = await fetch(`${server.baseUrl}/api/groups/${teamId}/tasks/${taskId}/comments`)
    assert.equal(response.status, 401)
  })

  it('allows a Project Member without group membership to read and submit Task comments', async () => {
    const path = `/api/groups/${teamId}/tasks/${taskId}/comments`
    const read = await fetch(`${server.baseUrl}${path}`, {
      headers: { Cookie: server.cookie },
    })
    assert.equal(read.status, 200)

    const submit = await fetch(`${server.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Cookie: server.cookie,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body: 'A project-scoped comment.' }),
    })
    assert.equal(submit.status, 201)
  })
})
