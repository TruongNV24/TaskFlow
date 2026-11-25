import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'
import expressSession from 'express-session'
import type { AddressInfo } from 'node:net'
import { config } from 'dotenv'
import { Pool } from 'pg'
import { createApp } from '../src/app.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'
import {
  E2E_DATABASE_NAME,
  getDatabaseConfig,
  verifyE2EDatabase,
} from '../src/database.js'

const frontendOrigin = 'http://localhost:5173'
const testPassword = 'assignment-postgres-test-only'

interface Fixture {
  projectId: string
  groupId: string
  manager: AuthenticatedUser
  teamId: string
  teamLeader: AuthenticatedUser
  teamMember: AuthenticatedUser
  directMembers: AuthenticatedUser[]
  activeTeamTaskId: string
  otherProjectId: string
  otherGroupId: string
  otherTeamId: string
  otherTeamTaskId: string
}

interface TestServer {
  baseUrl: string
  cookies: Map<string, string>
  close(): Promise<void>
}

describe('assignment PostgreSQL integration', () => {
  let pool: Pool
  let fixture: Fixture
  let server: TestServer
  let createdRootTaskId: string | null = null
  let createdChildTaskId: string | null = null

  before(async () => {
    config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })
    assert.equal(
      process.env.DB_NAME,
      E2E_DATABASE_NAME,
      `Set DB_NAME=${E2E_DATABASE_NAME} before running PostgreSQL integration tests.`,
    )
    pool = new Pool(getDatabaseConfig())
    await verifyE2EDatabase(pool, process.env.DB_NAME)

    const fixtures = await pool.query<{
      project_id: string
      group_id: string
      project_manager_user_id: string
      team_id: string
      project_team_leader_user_id: string
      task_id: string
      team_member_user_id: string
      direct_member_user_ids: string[]
    }>(
      `SELECT p.id AS project_id, p.group_id, p.project_manager_user_id,
         pt.team_id, pt.project_team_leader_user_id, active_task.task_id,
         team_member.user_id AS team_member_user_id,
         direct_members.user_ids AS direct_member_user_ids
       FROM projects p
       JOIN project_teams pt
         ON pt.project_id = p.id AND pt.left_at IS NULL
       JOIN LATERAL (
         SELECT tta.task_id
         FROM task_team_assignments tta
         WHERE tta.project_id = p.id
           AND tta.team_id = pt.team_id
           AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
           AND tta.released_at IS NULL
           AND EXISTS (
             SELECT 1 FROM task_assignees responsibility
             WHERE responsibility.task_id = tta.task_id
               AND responsibility.user_id = pt.project_team_leader_user_id
               AND responsibility.team_id = pt.team_id
               AND responsibility.assignment_kind = 'team'
               AND responsibility.unassigned_at IS NULL
               AND responsibility.status IN ('assigned', 'in_progress')
           )
         ORDER BY tta.assigned_at
         LIMIT 1
       ) active_task ON true
       JOIN LATERAL (
         SELECT ptm.user_id
         FROM project_team_members ptm
         JOIN project_access_memberships pam
           ON pam.project_id = ptm.project_id
          AND pam.user_id = ptm.user_id
          AND pam.left_at IS NULL
         JOIN group_memberships gm
           ON gm.group_id = ptm.team_id
          AND gm.user_id = ptm.user_id
          AND gm.left_at IS NULL
         WHERE ptm.project_id = p.id
           AND ptm.team_id = pt.team_id
           AND ptm.user_id <> pt.project_team_leader_user_id
           AND ptm.left_at IS NULL
         LIMIT 1
       ) team_member ON true
       JOIN LATERAL (
         SELECT array_agg(pam.user_id ORDER BY pam.user_id) AS user_ids
         FROM project_access_memberships pam
         WHERE pam.project_id = p.id AND pam.left_at IS NULL
           AND NOT EXISTS (
             SELECT 1
             FROM project_team_members ptm
             JOIN project_teams active_team
               ON active_team.project_id = ptm.project_id
              AND active_team.team_id = ptm.team_id
              AND active_team.left_at IS NULL
             JOIN group_memberships gm
               ON gm.group_id = ptm.team_id
              AND gm.user_id = ptm.user_id
              AND gm.left_at IS NULL
             WHERE ptm.project_id = pam.project_id
               AND ptm.user_id = pam.user_id
               AND ptm.left_at IS NULL
           )
       ) direct_members ON cardinality(direct_members.user_ids) > 0
       WHERE p.archived_at IS NULL
         AND p.project_manager_user_id IS NOT NULL
       ORDER BY p.id
       LIMIT 1`,
    )
    const selected = fixtures.rows[0]
    assert.ok(selected, 'An active Project, Team, and accepted Team Task fixture is required.')
    assert.ok(selected.direct_member_user_ids.length > 0)

    const otherTeam = await pool.query<{
      project_id: string
      group_id: string
      team_id: string
      task_id: string
    }>(
      `SELECT p.id AS project_id, p.group_id, pt.team_id, tta.task_id
       FROM projects p
       JOIN project_teams pt
         ON pt.project_id = p.id AND pt.left_at IS NULL
       JOIN task_team_assignments tta
         ON tta.project_id = p.id
        AND tta.team_id = pt.team_id
        AND tta.status IN ('ACCEPTED', 'IN_PROGRESS')
        AND tta.released_at IS NULL
       WHERE p.id <> $1 AND p.archived_at IS NULL
       ORDER BY p.id
       LIMIT 1`,
      [selected.project_id],
    )
    assert.ok(otherTeam.rows[0], 'A second active Project Team fixture is required.')

    const ids = [
      selected.project_manager_user_id,
      selected.project_team_leader_user_id,
      selected.team_member_user_id,
      ...selected.direct_member_user_ids,
    ]
    const users = await pool.query<{
      id: string
      email: string
      display_name: string
    }>(
      `SELECT id, email, display_name
       FROM users
       WHERE id = ANY($1::uuid[]) AND status = 'active' AND deleted_at IS NULL`,
      [ids],
    )
    const usersById = new Map(
      users.rows.map((row) => [row.id, {
        id: row.id,
        email: row.email,
        displayName: row.display_name,
      } satisfies AuthenticatedUser]),
    )
    const manager = usersById.get(selected.project_manager_user_id)
    const teamLeader = usersById.get(selected.project_team_leader_user_id)
    const activeTeamMember = usersById.get(selected.team_member_user_id)
    assert.ok(manager && teamLeader && activeTeamMember)
    const directMembers = selected.direct_member_user_ids
      .map((id) => usersById.get(id))
      .filter((user): user is AuthenticatedUser => user !== undefined)
    assert.ok(directMembers.length > 0)

    fixture = {
      projectId: selected.project_id,
      groupId: selected.group_id,
      manager,
      teamId: selected.team_id,
      teamLeader,
      teamMember: activeTeamMember,
      directMembers,
      activeTeamTaskId: selected.task_id,
      otherProjectId: otherTeam.rows[0].project_id,
      otherGroupId: otherTeam.rows[0].group_id,
      otherTeamId: otherTeam.rows[0].team_id,
      otherTeamTaskId: otherTeam.rows[0].task_id,
    }

    const usersByEmail = new Map(users.rows.map((row) => [
      row.email,
      usersById.get(row.id)!,
    ]))
    const usersByIdMap = usersById
    const authService: AuthService = {
      async authenticate(email, password) {
        return password === testPassword ? usersByEmail.get(email) ?? null : null
      },
      async findActiveUser(userId) {
        return usersByIdMap.get(userId) ?? null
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
        SESSION_SECRET: 'assignment-postgres-session-secret-test-only',
        FRONTEND_ORIGIN: frontendOrigin,
        TASKFLOW_E2E_MODE: 'true',
        DB_NAME: E2E_DATABASE_NAME,
      },
      authService,
      pool,
      sessionStore: new expressSession.MemoryStore(),
    })
    const httpServer = app.listen(0, '127.0.0.1')
    await once(httpServer, 'listening')
    const address = httpServer.address() as AddressInfo
    const cookies = new Map<string, string>()
    for (const user of usersById.values()) {
      const login = await fetch(`http://127.0.0.1:${address.port}/api/auth/login`, {
        method: 'POST',
        headers: {
          Origin: frontendOrigin,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: user.email, password: testPassword }),
      })
      assert.equal(login.status, 200)
      const cookie = login.headers.get('set-cookie')?.split(';')[0]
      assert.ok(cookie)
      cookies.set(user.id, cookie)
    }
    server = {
      baseUrl: `http://127.0.0.1:${address.port}`,
      cookies,
      close: () => new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()))
      }),
    }
  })

  after(async () => {
    if (server && createdChildTaskId) {
      const clearChildAssignments = await requestAs(
        fixture.manager.id,
        `/api/groups/${fixture.teamId}/projects/${fixture.projectId}/tasks/${createdChildTaskId}/team-assignees`,
        'PUT',
        { assigneeUserIds: [] },
      )
      await assertStatus(clearChildAssignments, 200)
      const archiveChild = await requestAs(
        fixture.manager.id,
        `/api/groups/${fixture.groupId}/tasks/${createdChildTaskId}`,
        'DELETE',
      )
      await assertStatus(archiveChild, 204)
    }
    if (server && createdRootTaskId) {
      const activeTeamAssignment = await pool.query(
        `SELECT 1 FROM task_team_assignments
         WHERE task_id = $1 AND status IN ('PENDING','ACCEPTED','IN_PROGRESS')
           AND released_at IS NULL`,
        [createdRootTaskId],
      )
      const clearRootAssignments = await requestAs(
        fixture.manager.id,
        `/api/groups/${fixture.groupId}/tasks/${createdRootTaskId}/assignees`,
        'PUT',
        {
          assigneeUserIds: [],
          assignmentKind: 'direct',
          ...(activeTeamAssignment.rows[0]
            ? { assignmentModeTransition: 'team-to-direct' }
            : {}),
        },
      )
      await assertStatus(clearRootAssignments, 200)
      const archiveRoot = await requestAs(
        fixture.manager.id,
        `/api/groups/${fixture.groupId}/tasks/${createdRootTaskId}`,
        'DELETE',
      )
      await assertStatus(archiveRoot, 204)
    }
    if (server) await server.close()
    if (pool) await pool.end()
  })

  async function requestAs(
    userId: string,
    path: string,
    method = 'GET',
    body?: unknown,
  ) {
    return fetch(`${server.baseUrl}${path}`, {
      method,
      headers: {
        Cookie: server.cookies.get(userId)!,
        Origin: frontendOrigin,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  async function assertStatus(response: Response, expectedStatus: number) {
    if (response.status !== expectedStatus) {
      assert.equal(response.status, expectedStatus, await response.text())
    }
  }

  it('keeps Direct and Team modes exclusive and preserves assignment history', async () => {
    const title = `PostgreSQL assignment regression ${randomUUID()}`
    const directUserIds = fixture.directMembers.slice(0, 2).map((user) => user.id)
    if (directUserIds.length === 1) directUserIds.push(fixture.manager.id)

    const created = await requestAs(
      fixture.manager.id,
      `/api/groups/${fixture.groupId}/tasks`,
      'POST',
      {
        title,
        projectId: fixture.projectId,
        assignmentKind: 'direct',
        assigneeUserIds: directUserIds,
      },
    )
    await assertStatus(created, 201)
    const createdBody = await created.json() as { task: { id: string } }
    createdRootTaskId = createdBody.task.id

    const directRows = await pool.query<{
      total: number
      active: number
    }>(
      `SELECT count(*)::int AS total,
         count(*) FILTER (WHERE unassigned_at IS NULL)::int AS active
       FROM task_assignees
       WHERE task_id = $1 AND assignment_kind = 'direct'`,
      [createdRootTaskId],
    )
    assert.equal(directRows.rows[0].active, directUserIds.length)

    const assignedToTeam = await requestAs(
      fixture.manager.id,
      `/api/groups/${fixture.groupId}/projects/${fixture.projectId}/tasks/${createdRootTaskId}/team-assignments`,
      'POST',
      { teamId: fixture.teamId },
    )
    await assertStatus(assignedToTeam, 201)

    const directHistory = await pool.query<{
      total: number
      active: number
    }>(
      `SELECT count(*)::int AS total,
         count(*) FILTER (WHERE unassigned_at IS NULL)::int AS active
       FROM task_assignees
       WHERE task_id = $1 AND assignment_kind = 'direct'`,
      [createdRootTaskId],
    )
    assert.equal(directHistory.rows[0].total, directUserIds.length)
    assert.equal(directHistory.rows[0].active, 0)
    const activeTeamAssignment = await pool.query<{ active: number }>(
      `SELECT count(*)::int AS active
       FROM task_team_assignments
       WHERE task_id = $1 AND status IN ('PENDING','ACCEPTED','IN_PROGRESS')
         AND released_at IS NULL`,
      [createdRootTaskId],
    )
    assert.equal(activeTeamAssignment.rows[0].active, 1)

    const rejectedDirect = await requestAs(
      fixture.manager.id,
      `/api/groups/${fixture.groupId}/tasks/${createdRootTaskId}/assignees`,
      'PUT',
      {
        assigneeUserIds: [fixture.directMembers[0].id],
        assignmentKind: 'direct',
      },
    )
    assert.equal(rejectedDirect.status, 409)

    const transitionedToDirect = await requestAs(
      fixture.manager.id,
      `/api/groups/${fixture.groupId}/tasks/${createdRootTaskId}/assignees`,
      'PUT',
      {
        assigneeUserIds: [fixture.directMembers[0].id],
        assignmentKind: 'direct',
        assignmentModeTransition: 'team-to-direct',
      },
    )
    await assertStatus(transitionedToDirect, 200)

    const persisted = await pool.query<{
      active_direct_assignees: number
      active_team_assignments: number
      team_assignment_history: number
      ended_direct_assignments: number
    }>(
      `SELECT
         (SELECT count(*)::int FROM task_assignees
          WHERE task_id = $1 AND assignment_kind = 'direct'
            AND unassigned_at IS NULL) AS active_direct_assignees,
         (SELECT count(*)::int FROM task_team_assignments
          WHERE task_id = $1 AND status IN ('PENDING','ACCEPTED','IN_PROGRESS')
            AND released_at IS NULL) AS active_team_assignments,
         (SELECT count(*)::int FROM task_team_assignments
          WHERE task_id = $1 AND status = 'CANCELLED'
            AND released_at IS NOT NULL) AS team_assignment_history,
         (SELECT count(*)::int FROM task_assignees
          WHERE task_id = $1 AND assignment_kind = 'direct'
            AND unassigned_at IS NOT NULL) AS ended_direct_assignments`,
      [createdRootTaskId],
    )
    assert.deepEqual(persisted.rows[0], {
      active_direct_assignees: 1,
      active_team_assignments: 0,
      team_assignment_history: 1,
      ended_direct_assignments: directUserIds.length,
    })

    const reloaded = await requestAs(
      fixture.manager.id,
      `/api/groups/${fixture.groupId}/tasks?projectId=${fixture.projectId}`,
    )
    assert.equal(reloaded.status, 200)
    const reloadedTasks = await reloaded.json() as {
      tasks: Array<{
        id: string
        assignees: Array<{ id: string; assignment_kind: string }>
        team_assignments: Array<{ status: string; released_at: string | null }>
      }>
    }
    const task = reloadedTasks.tasks.find((item) => item.id === createdRootTaskId)
    assert.ok(task)
    assert.deepEqual(
      task.assignees.map((assignee) => ({
        id: assignee.id,
        assignment_kind: assignee.assignment_kind,
      })),
      [{ id: fixture.directMembers[0].id, assignment_kind: 'direct' }],
    )
    assert.ok(task.team_assignments.some((assignment) =>
      assignment.status === 'CANCELLED' && assignment.released_at !== null,
    ))

    const leaderCannotReassignDirectTask = await requestAs(
      fixture.teamLeader.id,
      `/api/groups/${fixture.groupId}/tasks/${createdRootTaskId}/assignees`,
      'PUT',
      {
        assigneeUserIds: [fixture.directMembers[0].id],
        assignmentKind: 'direct',
      },
    )
    assert.equal(leaderCannotReassignDirectTask.status, 403)
  })

  it('allows Team Leader descendant reassignment only within the assigned Team', async () => {
    const title = `PostgreSQL Team child regression ${randomUUID()}`
    const created = await requestAs(
      fixture.teamLeader.id,
      `/api/groups/${fixture.groupId}/tasks`,
      'POST',
      {
        title,
        projectId: fixture.projectId,
        parentTaskId: fixture.activeTeamTaskId,
        assignmentKind: 'team',
        teamId: fixture.teamId,
        assigneeUserIds: [fixture.teamMember.id],
      },
    )
    await assertStatus(created, 201)
    const body = await created.json() as { task: { id: string } }
    createdChildTaskId = body.task.id

    const reassigned = await requestAs(
      fixture.teamLeader.id,
      `/api/groups/${fixture.teamId}/projects/${fixture.projectId}/tasks/${createdChildTaskId}/team-assignees`,
      'PUT',
      { assigneeUserIds: [fixture.teamLeader.id, fixture.teamMember.id] },
    )
    await assertStatus(reassigned, 200)

    const memberStartsOwnWork = await requestAs(
      fixture.teamMember.id,
      `/api/groups/${fixture.groupId}/tasks/${createdChildTaskId}/assignees/${fixture.teamMember.id}`,
      'PATCH',
      { status: 'in_progress' },
    )
    await assertStatus(memberStartsOwnWork, 200)

    const memberChangesOtherWork = await requestAs(
      fixture.teamMember.id,
      `/api/groups/${fixture.groupId}/tasks/${createdChildTaskId}/assignees/${fixture.teamLeader.id}`,
      'PATCH',
      { status: 'in_progress' },
    )
    assert.equal(memberChangesOtherWork.status, 403)

    const leaderCrossesTeam = await requestAs(
      fixture.teamLeader.id,
      `/api/groups/${fixture.otherTeamId}/projects/${fixture.otherProjectId}/tasks/${fixture.otherTeamTaskId}/team-assignees`,
      'PUT',
      { assigneeUserIds: [fixture.teamMember.id] },
    )
    assert.equal(leaderCrossesTeam.status, 403)

    const persisted = await pool.query<{
      active_assignees: number
      member_status: string
    }>(
      `SELECT count(*) FILTER (WHERE unassigned_at IS NULL)::int AS active_assignees,
         max(status) FILTER (WHERE user_id = $2 AND unassigned_at IS NULL) AS member_status
       FROM task_assignees
       WHERE task_id = $1 AND assignment_kind = 'team' AND team_id = $3`,
      [createdChildTaskId, fixture.teamMember.id, fixture.teamId],
    )
    assert.equal(persisted.rows[0].active_assignees, 2)
    assert.equal(persisted.rows[0].member_status, 'in_progress')
  })
})
