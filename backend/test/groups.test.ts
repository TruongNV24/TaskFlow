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
const frontendOrigin = 'http://localhost:5173'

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
    async query() {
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
  })
})
