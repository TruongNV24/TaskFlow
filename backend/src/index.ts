import { config } from 'dotenv'
import { fileURLToPath } from 'node:url'

config({ path: fileURLToPath(new URL('../.env', import.meta.url)) })

const { createApp } = await import('./app.js')
const app = createApp()
const port = Number(process.env.PORT ?? 3000)

app.listen(port, () => {
  console.log(`TaskFlow API is listening on http://localhost:${port}`)
})
