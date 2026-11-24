import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  checkDatabaseReadiness,
  E2E_DATABASE_NAME,
  getDatabaseConfig,
  verifyE2EDatabase,
  type DatabaseEnvironment,
} from '../src/database.js'
import type { Pool } from 'pg'
import { readFile } from 'node:fs/promises'

const validEnvironment: DatabaseEnvironment = {
  DB_HOST: 'localhost',
  DB_PORT: '5432',
  DB_NAME: 'taskflow_test',
  DB_USER: 'taskflow_test',
  DB_PASSWORD: 'test-only-password',
}

describe('getDatabaseConfig', () => {
  it('builds local PostgreSQL settings without enabling SSL', () => {
    const config = getDatabaseConfig(validEnvironment)

    assert.equal(config.host, 'localhost')
    assert.equal(config.port, 5432)
    assert.equal(config.database, 'taskflow_test')
    assert.equal(config.user, 'taskflow_test')
    assert.equal(config.password, 'test-only-password')
    assert.equal(config.ssl, false)
  })

  it('requires SSL verification when enabled', () => {
    const config = getDatabaseConfig({
      ...validEnvironment,
      DB_SSL: 'true',
    })

    assert.deepEqual(config.ssl, { rejectUnauthorized: true })
  })

  it('reports missing settings without exposing their values', () => {
    assert.throws(
      () =>
        getDatabaseConfig({
          ...validEnvironment,
          DB_PASSWORD: undefined,
        }),
      {
        message: 'Missing required database environment variables: DB_PASSWORD',
      },
    )
  })

  it('rejects invalid ports and SSL values', () => {
    assert.throws(
      () => getDatabaseConfig({ ...validEnvironment, DB_PORT: '70000' }),
      { message: 'DB_PORT must be an integer between 1 and 65535.' },
    )
    assert.throws(
      () => getDatabaseConfig({ ...validEnvironment, DB_SSL: 'sometimes' }),
      { message: 'DB_SSL must be either true or false.' },
    )
  })
})

describe('checkDatabaseReadiness', () => {
  it('requires invitation notification schema support', async () => {
    let readinessQuery = ''
    const pool = {
      async query(query: string) {
        readinessQuery = query
        return {
          rows: [{
            users: true,
            groups: true,
            group_memberships: true,
            projects: true,
            tasks: true,
            user_sessions: true,
            group_invitations: true,
            notifications: true,
            notification_invitation_support: false,
          }],
        }
      },
    } as unknown as Pool

    assert.equal(await checkDatabaseReadiness(pool), false)
    assert.match(readinessQuery, /notification_invitation_support/)
  })
})

describe('verifyE2EDatabase', () => {
  function poolConnectedTo(databaseName: string): Pool {
    return {
      async query(query: string) {
        assert.equal(query, 'SELECT current_database() AS database_name')
        return { rows: [{ database_name: databaseName }] }
      },
    } as unknown as Pool
  }

  it('accepts only the approved E2E database identity', async () => {
    assert.equal(
      await verifyE2EDatabase(poolConnectedTo(E2E_DATABASE_NAME), E2E_DATABASE_NAME),
      E2E_DATABASE_NAME,
    )
  })

  it('rejects the main database and any configured database other than the approved clone', async () => {
    await assert.rejects(
      verifyE2EDatabase(poolConnectedTo('taskflow'), E2E_DATABASE_NAME),
      /E2E database guard blocked startup/,
    )
    await assert.rejects(
      verifyE2EDatabase(poolConnectedTo(E2E_DATABASE_NAME), 'taskflow'),
      /E2E startup requires DB_NAME/,
    )
  })
})

describe('Team hierarchy trigger migration', () => {
  it('defines inherited Task Team scope through ancestors', async () => {
    const migration = await readFile(
      new URL('../migrations/20261123000100_team_task_hierarchy_assignees.cjs', import.meta.url),
      'utf8',
    )

    assert.match(migration, /WITH RECURSIVE team_scope/)
    assert.match(migration, /JOIN team_scope/)
    assert.match(migration, /tta\.status IN \('ACCEPTED', 'IN_PROGRESS'\)/)
    assert.match(migration, /ptm\.team_id = NEW\.team_id/)
    assert.match(migration, /pti\.status = 'ACCEPTED'/)
  })
})
