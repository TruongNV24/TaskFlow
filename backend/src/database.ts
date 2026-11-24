import { Pool, type PoolConfig } from 'pg'

export const E2E_DATABASE_NAME = 'taskflow_migration_test_20261120'
const productionDatabaseName = 'taskflow'

export type DatabaseEnvironment = Record<string, string | undefined>

export function getDatabaseConfig(
  environment: DatabaseEnvironment = process.env,
): PoolConfig {
  const requiredSettings = [
    ['DB_HOST', environment.DB_HOST],
    ['DB_NAME', environment.DB_NAME],
    ['DB_USER', environment.DB_USER],
    ['DB_PASSWORD', environment.DB_PASSWORD],
  ] as const

  const missingSettings = requiredSettings
    .filter(([, value]) => !value)
    .map(([name]) => name)

  if (missingSettings.length > 0) {
    throw new Error(
      `Missing required database environment variables: ${missingSettings.join(', ')}`,
    )
  }

  const port = Number(environment.DB_PORT ?? '5432')

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DB_PORT must be an integer between 1 and 65535.')
  }

  const sslSetting = environment.DB_SSL ?? 'false'

  if (sslSetting !== 'true' && sslSetting !== 'false') {
    throw new Error('DB_SSL must be either true or false.')
  }

  return {
    host: environment.DB_HOST,
    port,
    database: environment.DB_NAME,
    user: environment.DB_USER,
    password: environment.DB_PASSWORD,
    ssl:
      sslSetting === 'true'
        ? { rejectUnauthorized: true }
        : false,
    connectionTimeoutMillis: 5000,
  }
}

let pool: Pool | undefined

export function getDatabasePool(): Pool {
  if (!pool) {
    pool = new Pool(getDatabaseConfig())
    pool.on('error', () => {
      console.error('Unexpected PostgreSQL connection-pool error.')
    })
  }

  return pool
}

export async function getCurrentDatabaseName(pool: Pool): Promise<string> {
  const result = await pool.query<{ database_name: string }>(
    'SELECT current_database() AS database_name',
  )
  const databaseName = result.rows[0]?.database_name
  if (!databaseName) {
    throw new Error('PostgreSQL did not return the connected database name.')
  }
  return databaseName
}

export function isApprovedE2EDatabaseName(databaseName: string): boolean {
  return databaseName !== productionDatabaseName &&
    databaseName === E2E_DATABASE_NAME
}

export async function verifyE2EDatabase(
  pool: Pool,
  configuredDatabaseName: string | undefined,
): Promise<string> {
  if (configuredDatabaseName !== E2E_DATABASE_NAME) {
    throw new Error(
      `E2E startup requires DB_NAME=${E2E_DATABASE_NAME}.`,
    )
  }

  const actualDatabaseName = await getCurrentDatabaseName(pool)
  if (!isApprovedE2EDatabaseName(actualDatabaseName)) {
    throw new Error(
      `E2E database guard blocked startup: expected ${E2E_DATABASE_NAME}, connected to ${actualDatabaseName}.`,
    )
  }
  return actualDatabaseName
}

export async function checkDatabaseReadiness(
  pool: Pool = getDatabasePool(),
): Promise<boolean> {
  const result = await pool.query<{
    users: boolean
    groups: boolean
    group_memberships: boolean
    projects: boolean
    tasks: boolean
    user_sessions: boolean
    group_invitations: boolean
    notifications: boolean
    notification_invitation_support: boolean
  }>(`
    SELECT
      to_regclass('public.users') IS NOT NULL AS users,
      to_regclass('public.groups') IS NOT NULL AS groups,
      to_regclass('public.group_memberships') IS NOT NULL AS group_memberships,
      to_regclass('public.projects') IS NOT NULL AS projects,
      to_regclass('public.tasks') IS NOT NULL AS tasks,
      to_regclass('public.user_sessions') IS NOT NULL AS user_sessions,
      to_regclass('public.group_invitations') IS NOT NULL AS group_invitations,
      to_regclass('public.notifications') IS NOT NULL AS notifications,
      (
        SELECT count(*) = 2
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'notifications'
          AND column_name IN ('invitation_id', 'processed_at')
      ) AS notification_invitation_support
  `)

  const schema = result.rows[0]
  return Boolean(
    schema &&
      schema.users &&
      schema.groups &&
      schema.group_memberships &&
      schema.projects &&
      schema.tasks &&
      schema.user_sessions &&
      schema.group_invitations &&
      schema.notifications &&
      schema.notification_invitation_support,
  )
}
