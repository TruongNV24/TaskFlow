import 'dotenv/config'

const requiredSettings = [
  'DB_HOST',
  'DB_NAME',
  'DB_USER',
  'DB_PASSWORD',
]
const missingSettings = requiredSettings.filter(
  (name) => !process.env[name],
)

if (missingSettings.length > 0) {
  throw new Error(
    `Missing required database environment variables: ${missingSettings.join(', ')}`,
  )
}

const port = Number(process.env.DB_PORT ?? '5432')

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('DB_PORT must be an integer between 1 and 65535.')
}

const sslSetting = process.env.DB_SSL ?? 'false'

if (sslSetting !== 'true' && sslSetting !== 'false') {
  throw new Error('DB_SSL must be either true or false.')
}

export default {
  db: {
    'migrations-dir': 'migrations',
    'migration-file-language': 'cjs',
    host: process.env.DB_HOST,
    port,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    ssl:
      sslSetting === 'true'
        ? { rejectUnauthorized: true }
        : false,
  },
}
