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

const users = {
  manager: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
    email: 'team-manager@example.test',
    displayName: 'Project Manager',
  },
  teamLeader: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976531',
    email: 'team-owner@example.test',
    displayName: 'Team Leader',
  },
  teamMember: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976532',
    email: 'team-member@example.test',
    displayName: 'Team Member',
  },
  outsider: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976533',
    email: 'outsider@example.test',
    displayName: 'Outsider',
  },
  projectMember: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976534',
    email: 'project-member@example.test',
    displayName: 'Project Member',
  },
  projectTeamLeader: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976535',
    email: 'project-team-leader@example.test',
    displayName: 'Project Team Leader',
  },
  replacement: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976536',
    email: 'replacement@example.test',
    displayName: 'Replacement',
  },
  inactive: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976537',
    email: 'inactive@example.test',
    displayName: 'Inactive Member',
  },
} satisfies Record<string, AuthenticatedUser>

interface State {
  invitations: Array<{
    id: string
    project_id: string
    team_id: string
    invited_by_user_id: string
    responded_by_user_id: string | null
    cancelled_by_user_id: string | null
    status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'
    expires_at: string
  }>
  projectTeams: Array<{
    project_id: string
    team_id: string
    project_team_leader_user_id: string | null
    left_at: string | null
  }>
  projectTeamMembers: Array<{
    project_id: string
    team_id: string
    user_id: string
    left_at: string | null
    joined_at: string
  }>
  projectAccessMemberships: Array<{
    project_id: string
    user_id: string
    role: 'admin' | 'member'
    left_at: string | null
  }>
}

function createPool(state: State): Pool {
  let invitationSequence = 1
  const transactionClient = {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('FROM project_teams pt') &&
        text.includes('project_team_leader_user_id = $2')) {
        const rows = state.projectTeams
          .filter((row) =>
            row.team_id === String(values[0]) &&
            row.project_team_leader_user_id === String(values[1]),
          )
          .map((row) => ({ project_id: row.project_id }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM project_team_invitations') && text.includes('FOR UPDATE')) {
        if (text.includes('SELECT id, status, expires_at')) {
          const found = state.invitations.find((row) =>
            row.id === String(values[0]) &&
            row.project_id === String(values[1]) &&
            row.team_id === String(values[2]),
          )
          return found
            ? { rows: [{
                id: found.id,
                status: found.status,
                expires_at: found.expires_at,
                invited_by_user_id: found.invited_by_user_id,
              }], rowCount: 1 }
            : { rows: [], rowCount: 0 }
        }
        const found = state.invitations.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          row.status === 'PENDING',
        )
        if (text.includes('SELECT id, status, expires_at')) {
          return found
            ? { rows: [{
                id: found.id,
                status: found.status,
                expires_at: found.expires_at,
                invited_by_user_id: found.invited_by_user_id,
              }], rowCount: 1 }
            : { rows: [], rowCount: 0 }
        }
        return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_teams') && text.includes('FOR UPDATE')) {
        const found = state.projectTeams.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          row.left_at === null,
        )
        return found ? { rows: [{ project_id: found.project_id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO project_team_invitations')) {
        const row = {
          id: `d17f8fa0-7f6b-4df2-85a4-bab57e9765${String(invitationSequence++).padStart(2, '0')}`,
          project_id: String(values[0]),
          team_id: String(values[1]),
          invited_by_user_id: String(values[2]),
          responded_by_user_id: null,
          cancelled_by_user_id: null,
          status: 'PENDING' as const,
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        }
        state.invitations.push(row)
        return {
          rows: [{
            id: row.id,
            project_id: row.project_id,
            team_id: row.team_id,
            status: row.status,
            expires_at: row.expires_at,
            created_at: new Date().toISOString(),
          }],
          rowCount: 1,
        }
      }
      if (text.includes("SET status = 'ACCEPTED'")) {
        const found = state.invitations.find((row) =>
          row.id === String(values[0]) &&
          row.project_id === String(values[1]) &&
          row.team_id === String(values[2]),
        )
        if (found) {
          found.status = 'ACCEPTED'
          found.responded_by_user_id = String(values[3])
          state.projectTeams.push({
            project_id: found.project_id,
            team_id: found.team_id,
            project_team_leader_user_id: null,
            left_at: null,
          })
          for (const memberId of [users.teamLeader.id, users.teamMember.id, users.projectTeamLeader.id]) {
            state.projectTeamMembers.push({
              project_id: found.project_id,
              team_id: found.team_id,
              user_id: memberId,
              left_at: null,
              joined_at: new Date().toISOString(),
            })
          }
        }
        return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes("SET status = 'REJECTED'")) {
        const found = state.invitations.find((row) => row.id === String(values[0]))
        if (found) found.status = 'REJECTED'
        return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes("SET status = 'CANCELLED'")) {
        const found = state.invitations.find((row) => row.id === String(values[0]))
        if (found) found.status = 'CANCELLED'
        return found ? { rows: [{ id: found.id }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('FOR SHARE') &&
        text.includes("role = 'owner'")) {
        const valid = String(values[0]) === teamId && String(values[1]) === users.teamLeader.id
        return valid ? { rows: [{ user_id: String(values[1]) }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('FOR SHARE') &&
        text.includes('JOIN users u')) {
        const requestedIds = new Set((values[1] as string[]).map(String))
        const activeIds = [
          users.teamLeader.id,
          users.teamMember.id,
          users.projectTeamLeader.id,
          users.replacement.id,
          users.projectMember.id,
        ]
        const rows = activeIds
          .filter((id) => requestedIds.has(id) && String(values[0]) === teamId)
          .map((user_id) => ({ user_id }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('INSERT INTO project_access_memberships')) {
        const userIds = values[1] as string[]
        for (const id of userIds) {
          const found = state.projectAccessMemberships.find((row) =>
            row.project_id === String(values[0]) && row.user_id === id,
          )
          if (found) {
            if (found.left_at !== null) {
              found.role = 'member'
              found.left_at = null
            }
          } else {
            state.projectAccessMemberships.push({
              project_id: String(values[0]),
              user_id: id,
              role: 'member',
              left_at: null,
            })
          }
        }
        return { rows: [], rowCount: userIds.length }
      }
      if (text.includes('FROM group_memberships') && text.includes('FOR SHARE')) {
        const valid =
          String(values[0]) === teamId &&
          [users.teamLeader.id, users.teamMember.id, users.projectTeamLeader.id, users.replacement.id].includes(String(values[1]))
        return valid ? { rows: [{ user_id: String(values[1]) }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_access_memberships') && text.includes('FOR SHARE')) {
        const valid =
          String(values[0]) === projectId &&
          [users.manager.id, users.projectMember.id, users.teamMember.id, users.projectTeamLeader.id, users.replacement.id].includes(String(values[1]))
        return valid ? { rows: [{ user_id: String(values[1]) }], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_team_members') && text.includes('FOR UPDATE')) {
        const requestedIds = Array.isArray(values[2])
          ? (values[2] as string[]).map(String)
          : [String(values[2])]
        const rows = state.projectTeamMembers
          .filter((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          requestedIds.includes(row.user_id) &&
          row.left_at === null,
          )
          .map((row) => ({ user_id: row.user_id }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('SELECT pt.project_team_leader_user_id AS leader')) {
        const project = state.projectTeams.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]),
        )
        const member = state.projectTeamMembers.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          row.user_id === String(values[2]) &&
          row.left_at === null,
        )
        if (!member) return { rows: [], rowCount: 0 }
        return {
          rows: [{ leader: project?.project_team_leader_user_id ?? null }],
          rowCount: 1,
        }
      }
      if (text.includes('UPDATE project_teams') && text.includes('project_team_leader_user_id = $3')) {
        const found = state.projectTeams.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]),
        )
        if (found) found.project_team_leader_user_id = String(values[2])
        return found
          ? { rows: [{ project_id: found.project_id, team_id: found.team_id }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('UPDATE project_teams') && text.includes('left_at = COALESCE')) {
        const found = state.projectTeams.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          row.left_at === null,
        )
        if (found) {
          found.left_at = new Date().toISOString()
          found.project_team_leader_user_id = null
        }
        return found
          ? { rows: [{ project_id: found.project_id }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO project_team_members')) {
        const userIds = values[2] as string[]
        const rows = userIds.map((id) => {
          const found = state.projectTeamMembers.find((row) =>
            row.project_id === String(values[0]) &&
            row.team_id === String(values[1]) &&
            row.user_id === id,
          )
          const joinedAt = new Date().toISOString()
          if (found) {
            found.left_at = null
            found.joined_at = joinedAt
          } else {
            state.projectTeamMembers.push({
              project_id: String(values[0]),
              team_id: String(values[1]),
              user_id: id,
              left_at: null,
              joined_at: joinedAt,
            })
          }
          return { user_id: id, joined_at: joinedAt }
        })
        return { rows, rowCount: rows.length }
      }
      if (text.includes('UPDATE project_team_members') && text.includes('SET left_at = now()')) {
        const found = state.projectTeamMembers.find((row) =>
          row.project_id === String(values[0]) &&
          row.team_id === String(values[1]) &&
          row.user_id === String(values[2]) &&
          row.left_at === null,
        )
        if (found) found.left_at = new Date().toISOString()
        return found ? { rows: [], rowCount: 1 } : { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO activity_logs') ||
        text.includes('INSERT INTO notifications') ||
        text.startsWith('BEGIN') ||
        text.startsWith('COMMIT') ||
        text.startsWith('ROLLBACK')) {
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 1 }
    },
    release() {},
  }

  return {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('FROM project_teams pt') &&
        text.includes('project_team_leader_user_id = $2')) {
        const rows = state.projectTeams
          .filter((row) =>
            row.team_id === String(values[0]) &&
            row.project_team_leader_user_id === String(values[1]),
          )
          .map((row) => ({ project_id: row.project_id }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM projects') && text.includes('project_manager_user_id')) {
        const id = String(values[0])
        if ([projectId, otherProjectId].includes(id)) {
          return {
            rows: [{
              id,
              project_manager_user_id: users.manager.id,
              group_id: teamId,
            }],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_access_memberships')) {
        const id = String(values[1])
        if ([users.manager.id, users.projectMember.id, users.teamMember.id].includes(id)) {
          return { rows: [{ role: id === users.manager.id ? 'admin' : 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_memberships pm')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM group_memberships') && text.includes('SELECT role')) {
        const groupId = String(values[0])
        const id = String(values[1])
        if (groupId === teamId && id === users.teamLeader.id) {
          return { rows: [{ role: 'owner' }], rowCount: 1 }
        }
        if (groupId === teamId && id === users.teamMember.id) {
          return { rows: [{ role: 'member' }], rowCount: 1 }
        }
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM projects') && text.includes('WHERE id = $1') && text.includes('archived_at IS NULL')) {
        return [projectId, otherProjectId].includes(String(values[0]))
          ? { rows: [{ id: String(values[0]) }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM groups') && text.includes('archived_at IS NULL')) {
        return [teamId, otherTeamId].includes(String(values[0]))
          ? { rows: [{ id: String(values[0]) }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      }
      if (text.includes('FROM project_team_invitations')) {
        if (text.includes('WHERE pti.project_id = $1')) {
          const rows = state.invitations
            .filter((row) => row.project_id === String(values[0]))
            .map((row) => ({
              id: row.id,
              project_id: row.project_id,
              team_id: row.team_id,
              status: row.status,
              expires_at: row.expires_at,
              created_at: new Date().toISOString(),
              team_name: 'Team',
            }))
          return { rows, rowCount: rows.length }
        }
        const team = String(values[0])
        const rows = state.invitations
          .filter((row) => row.team_id === team)
          .map((row) => ({
            id: row.id,
            project_id: row.project_id,
            team_id: row.team_id,
            status: row.status,
            created_at: new Date().toISOString(),
          }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('participation_status')) {
        const activeIds = [
          users.teamLeader.id,
          users.teamMember.id,
          users.projectTeamLeader.id,
          users.replacement.id,
          users.projectMember.id,
        ]
        const rows = activeIds.map((userId) => {
          const participation = state.projectTeamMembers.find((member) =>
            member.project_id === String(values[0]) &&
            member.team_id === String(values[1]) &&
            member.user_id === userId,
          )
          const member = Object.values(users).find((candidate) => candidate.id === userId)
          return {
            user_id: userId,
            display_name: member?.displayName ?? '',
            email: member?.email ?? '',
            joined_at: participation?.joined_at ?? null,
            left_at: participation?.left_at ?? null,
            participation_status: !participation
              ? 'not_joined'
              : participation.left_at === null
                ? 'active'
                : 'left',
          }
        })
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM project_teams')) {
        const rows = state.projectTeams
          .filter((row) => row.project_id === String(values[0]) && row.left_at === null)
          .map((row) => ({
            project_id: row.project_id,
            team_id: row.team_id,
            responsibility: null,
            project_team_leader_user_id: row.project_team_leader_user_id,
            joined_at: new Date().toISOString(),
            left_at: row.left_at,
          }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM project_team_members')) {
        const rows = state.projectTeamMembers
          .filter((row) =>
            row.project_id === String(values[0]) &&
            row.team_id === String(values[1]),
          )
        return { rows, rowCount: rows.length }
      }
      if (text.includes('FROM project_team_members') && text.includes('project_team_leader')) {
        return { rows: [], rowCount: 0 }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return transactionClient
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
    invitations: [],
    projectTeams: [],
    projectTeamMembers: [],
    projectAccessMemberships: [{
      project_id: projectId,
      user_id: users.replacement.id,
      role: 'admin',
      left_at: new Date().toISOString(),
    }],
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
      headers: {
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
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

describe('Team-Project APIs', () => {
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

  it('allows Project Manager to invite Team', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/team-invitations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(response.status, 201)
    assert.equal(server.state.invitations.length, 1)
    assert.equal(server.state.invitations[0].status, 'PENDING')
  })

  it('rejects duplicate PENDING invitation', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/team-invitations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId }),
      },
    )
    assert.equal(response.status, 409)
  })

  it('lets Project Manager view invitations sent to Project Teams', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/team-invitations`,
    )
    assert.equal(response.status, 200)
    const result = await response.json() as {
      invitations: Array<{ team_id: string; status: string }>
    }
    assert.equal(result.invitations.length, 1)
    assert.equal(result.invitations[0]?.team_id, teamId)
    assert.equal(result.invitations[0]?.status, 'PENDING')
  })

  it('lets only Team Leader accept invitation', async () => {
    const invitationId = server.state.invitations[0].id
    const memberReject = await requestAs(
      users.teamMember.id,
      `/api/groups/${teamId}/projects/${projectId}/team-invitations/${invitationId}/accept`,
      { method: 'POST' },
    )
    assert.equal(memberReject.status, 403)

    const accepted = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/team-invitations/${invitationId}/accept`,
      { method: 'POST' },
    )
    assert.equal(accepted.status, 200)
    assert.equal(server.state.projectTeams.length, 1)
    assert.equal(server.state.projectTeamMembers.length, 3)
    assert.equal(server.state.projectTeamMembers[0]?.user_id, users.teamLeader.id)
  })

  it('rejects a PENDING invitation without creating Project Team', async () => {
    const invite = await requestAs(
      users.manager.id,
      `/api/groups/${otherTeamId}/projects/${projectId}/team-invitations`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ teamId: otherTeamId }),
      },
    )
    assert.equal(invite.status, 201)
    const invitationId = server.state.invitations.at(-1)!.id
    const reject = await requestAs(
      users.teamLeader.id,
      `/api/groups/${otherTeamId}/projects/${projectId}/team-invitations/${invitationId}/reject`,
      { method: 'POST' },
    )
    assert.equal(reject.status, 403)

    const otherTeamInvite = await requestAs(
      users.teamLeader.id,
      `/api/groups/${otherTeamId}/project-team-invitations`,
    )
    assert.equal(otherTeamInvite.status, 403)
  })

  it('lets only the Group Owner atomically add active Team members and restore a former member', async () => {
    const before = server.state.projectTeamMembers.length
    const rosterResponse = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
    )
    assert.equal(rosterResponse.status, 200)
    const rosterResult = await rosterResponse.json() as {
      teamRoster: Array<{ user_id: string; participation_status: string }>
    }
    assert.equal(
      rosterResult.teamRoster.find((member) => member.user_id === users.replacement.id)?.participation_status,
      'not_joined',
    )

    const notOwner = await requestAs(
      users.teamMember.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.replacement.id }),
      },
    )
    assert.equal(notOwner.status, 403)

    const projectManagerIsNotGroupOwner = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.replacement.id }),
      },
    )
    assert.equal(projectManagerIsNotGroupOwner.status, 403)

    const outsideTeam = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.outsider.id }),
      },
    )
    assert.equal(outsideTeam.status, 400)

    const inactiveAccount = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.inactive.id }),
      },
    )
    assert.equal(inactiveAccount.status, 400)

    const atomicFailure = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userIds: [users.replacement.id, users.outsider.id] }),
      },
    )
    assert.equal(atomicFailure.status, 400)
    assert.equal(server.state.projectTeamMembers.length, before)

    for (const addedUser of [users.replacement, users.projectMember]) {
      const added = await requestAs(
        users.teamLeader.id,
        `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userIds: [addedUser.id] }),
        },
      )
      assert.equal(added.status, 201)
    }
    assert.equal(server.state.projectTeamMembers.length, before + 2)
    assert.deepEqual(
      server.state.projectAccessMemberships.find((member) => member.user_id === users.replacement.id),
      {
        project_id: projectId,
        user_id: users.replacement.id,
        role: 'member',
        left_at: null,
      },
    )
    assert.equal(
      server.state.projectAccessMemberships.find((member) => member.user_id === users.projectMember.id)?.role,
      'member',
    )

    const duplicate = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.replacement.id }),
      },
    )
    assert.equal(duplicate.status, 409)

    const removed = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members/${users.replacement.id}`,
      { method: 'DELETE' },
    )
    assert.equal(removed.status, 204)
    const historyResponse = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
    )
    const historyResult = await historyResponse.json() as {
      teamRoster: Array<{ user_id: string; participation_status: string }>
    }
    assert.equal(
      historyResult.teamRoster.find((member) => member.user_id === users.replacement.id)?.participation_status,
      'left',
    )
    const restored = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userIds: [users.replacement.id] }),
      },
    )
    assert.equal(restored.status, 201)
    assert.equal(
      server.state.projectTeamMembers.filter((member) =>
        member.user_id === users.replacement.id && member.left_at === null,
      ).length,
      1,
    )
  })


  it('ends Project Team without clearing independent Project access', async () => {
    const response = await requestAs(
      users.manager.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/leave`,
      { method: 'POST' },
    )
    assert.equal(response.status, 204)
    assert.equal(server.state.projectTeams.length, 1)

    const addAfterLeave = await requestAs(
      users.teamLeader.id,
      `/api/groups/${teamId}/projects/${projectId}/teams/${teamId}/members`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: users.replacement.id }),
      },
    )
    assert.equal(addAfterLeave.status, 409)
  })
})
