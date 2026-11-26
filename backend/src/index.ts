import { config, parse } from 'dotenv'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  E2E_DATABASE_NAME,
  getDatabasePool,
  verifyE2EDatabase,
} from './database.js'
import { getGeminiConfigurationStatus } from './ai-chat-routes.js'

config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })

const geminiConfiguration = getGeminiConfigurationStatus(process.env)
console.log(
  `Gemini configuration: GEMINI_API_KEY=${geminiConfiguration.apiKeyConfigured ? 'configured' : 'missing'}, GEMINI_MODEL=${geminiConfiguration.modelConfigured ? 'configured' : 'default'}`,
)

const e2eMode = process.env.TASKFLOW_E2E_MODE === 'true'
if (e2eMode) {
  const e2eEnvironmentPath = new URL('../.env.e2e.local', import.meta.url)
  const e2eEnvironmentText = await readFile(e2eEnvironmentPath, 'utf8')
  const e2eEnvironment = parse(e2eEnvironmentText)
  const keys = Object.keys(e2eEnvironment)
  if (
    keys.length !== 1 ||
    keys[0] !== 'DB_NAME' ||
    e2eEnvironment.DB_NAME !== E2E_DATABASE_NAME
  ) {
    throw new Error(
      `The local E2E environment must contain only DB_NAME=${E2E_DATABASE_NAME}.`,
    )
  }
  process.env.DB_NAME = e2eEnvironment.DB_NAME
}

if (e2eMode) {
  const actualDatabaseName = await verifyE2EDatabase(
    getDatabasePool(),
    process.env.DB_NAME,
  )
  console.log(`E2E database identity verified: ${actualDatabaseName}`)
}

const { createApp } = await import('./app.js')
const app = createApp()
const port = Number(process.env.PORT ?? 3000)

const onListening = () => {
  console.log(`TaskFlow API is listening on http://localhost:${port}`)
}

if (e2eMode) {
  app.listen(port, '127.0.0.1', onListening)
} else {
  app.listen(port, onListening)
}
