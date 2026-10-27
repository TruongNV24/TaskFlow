import 'dotenv/config'
import express from 'express'
import { checkDatabaseReadiness } from './database.js'

const app = express()
const port = Number(process.env.PORT ?? 3000)

app.get('/api/health', (_request, response) => {
  response.json({ status: 'ok' })
})

app.get('/api/health/db', async (_request, response) => {
  try {
    const ready = await checkDatabaseReadiness()

    if (!ready) {
      response.status(503).json({ status: 'not_ready' })
      return
    }

    response.json({ status: 'ok', database: 'ready' })
  } catch {
    console.error(
      'Database readiness check failed. Verify PostgreSQL is running and DB_* settings are correct.',
    )
    response.status(503).json({ status: 'unavailable' })
  }
})

app.listen(port, () => {
  console.log(`TaskFlow API is listening on http://localhost:${port}`)
})
