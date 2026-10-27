import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getDatabaseConfig, type DatabaseEnvironment } from '../src/database.js'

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
