import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import type { Pool } from 'pg'
import session from 'express-session'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const frontendOrigin = 'http://localhost:5173'
const projectId = 'e17f8fa0-7f6b-4df2-85a4-bab57e976531'
const users = {
  manager: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
    email: 'project-manager@example.test',
    displayName: 'Project Manager',
  },
  member: {
    id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976531',
    email: 'project-member@example.test',
    displayName: 'Project Member',
  },
} satisfies Record<string, AuthenticatedUser>

function createPool() {
  const searchQueries: string[] = []
  const pool = {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('SELECT id, project_manager_user_id, group_id')) {
        return {
          rows: [{
            id: projectId,
            project_manager_user_id: users.manager.id,
            group_id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976531',
          }],
          rowCount: 1,
        }
      }
      if (text.includes('FROM project_access_memberships') && text.includes('SELECT role')) {
        const role = String(values[1]) === users.manager.id
          ? 'admin'
          : String(values[1]) === users.member.id
            ? 'member'
            : null
        return { rows: role ? [{ role }] : [], rowCount: role ? 1 : 0 }
      }
      if (text.includes('AS is_active_project_team_member')) {
        return {
          rows: [
            {
              id: users.manager.id,
              email: users.manager.email,
              display_name: users.manager.displayName,
              role: 'admin',
              left_at: null,
              is_project_manager: true,
              is_active_project_team_member: false,
            },
            {
              id: users.member.id,
              email: users.member.email,
              display_name: users.member.displayName,
              role: 'member',
              left_at: null,
              is_project_manager: false,
              is_active_project_team_member: true,
            },
          ],
          rowCount: 2,
        }
      }
      if (text.includes('FROM project_memberships pm')) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('SELECT id, name, group_id, owner_user_id, archived_at')) {
        return {
          rows: [{
            id: projectId,
            name: 'Collaborative project',
            group_id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976531',
            owner_user_id: null,
            archived_at: null,
          }],
          rowCount: 1,
        }
      }
      if (text.includes('SELECT g.id, g.name')) {
        searchQueries.push(text)
        return { rows: [{ id: 'c27f8fa0-7f6b-4df2-85a4-bab57e976531', name: 'Design Team' }], rowCount: 1 }
      }
      if (text.includes('FROM project_access_invitations i') &&
        text.includes('WHERE i.invitee_user_id = $1')) {
        return {
          rows: [{
            id: 'd17f8fa0-7f6b-4df2-85a4-bab57e976531',
            project_id: projectId,
            project_name: 'Collaborative project',
            status: 'PENDING',
          }],
          rowCount: 1,
        }
      }
      if (text.includes('SELECT DISTINCT ON (p.id)')) {
        return {
          rows: [{
            id: projectId,
            group_id: 'c17f8fa0-7f6b-4df2-85a4-bab57e976531',
            name: 'Collaborative project',
            project_type: 'collaborative',
            role: 'member',
            task_total: 3,
            task_completed: 1,
            progress: 33,
          }],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      throw new Error('Unexpected transaction in this test.')
    },
  }
  return { pool: pool as unknown as Pool, searchQueries }
}

interface TestServer {
  baseUrl: string
  cookies: Record<string, string>
  searchQueries: string[]
  close(): Promise<void>
}

async function startServer(): Promise<TestServer> {
  const { pool, searchQueries } = createPool()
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
  const cookies: Record<string, string> = {}
  for (const user of Object.values(users)) {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: frontendOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: 'test-password' }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie')?.split(';')[0]
    assert.ok(cookie)
    cookies[user.id] = cookie
  }
  return {
    baseUrl,
    cookies,
    searchQueries,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

describe('Project workspace API', () => {
  let server: TestServer

  before(async () => {
    server = await startServer()
  })

  after(async () => {
    await server.close()
  })

  it('lists personal and collaborative Projects through one endpoint', async () => {
    const response = await fetch(`${server.baseUrl}/api/projects`, {
      headers: { Cookie: server.cookies[users.member.id]! },
    })
    assert.equal(response.status, 200)
    const result = await response.json() as { projects: Array<{ project_type: string }> }
    assert.equal(result.projects[0]?.project_type, 'collaborative')
  })

  it('returns received Project invitations without matching the project-id route', async () => {
    const response = await fetch(`${server.baseUrl}/api/projects/invitations/received?status=PENDING`, {
      headers: { Cookie: server.cookies[users.member.id]! },
    })
    assert.equal(response.status, 200)
    const result = await response.json() as { invitations: Array<{ status: string }> }
    assert.equal(result.invitations[0]?.status, 'PENDING')
  })

  it('returns all active Project Members with Team membership metadata', async () => {
    const response = await fetch(`${server.baseUrl}/api/projects/${projectId}/members`, {
      headers: { Cookie: server.cookies[users.manager.id]! },
    })
    assert.equal(response.status, 200)
    const result = await response.json() as {
      members: Array<{ id: string; is_active_project_team_member: boolean }>
    }
    assert.equal(result.members.length, 2)
    assert.equal(
      result.members.find((member) => member.id === users.manager.id)?.is_active_project_team_member,
      false,
    )
    assert.equal(
      result.members.find((member) => member.id === users.member.id)?.is_active_project_team_member,
      true,
    )
  })

  it('prevents Project Members from searching for external Teams', async () => {
    const response = await fetch(
      `${server.baseUrl}/api/projects/${projectId}/teams/available?search=Design`,
      { headers: { Cookie: server.cookies[users.member.id]! } },
    )
    assert.equal(response.status, 403)
    assert.equal(server.searchQueries.length, 0)
  })

  it('allows only the Project Manager to search available Teams', async () => {
    const response = await fetch(
      `${server.baseUrl}/api/projects/${projectId}/teams/available?search=Design`,
      { headers: { Cookie: server.cookies[users.manager.id]! } },
    )
    assert.equal(response.status, 200)
    const result = await response.json() as { teams: Array<{ name: string }> }
    assert.equal(result.teams[0]?.name, 'Design Team')
    assert.equal(server.searchQueries.length, 1)
  })

  it('rejects invalid initial Team member IDs before opening a transaction', async () => {
    const response = await fetch(`${server.baseUrl}/api/projects/${projectId}/teams`, {
      method: 'POST',
      headers: {
        Cookie: server.cookies[users.manager.id]!,
        Origin: frontendOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'New Team', memberUserIds: ['not-a-uuid'] }),
    })
    assert.equal(response.status, 400)
  })
})
