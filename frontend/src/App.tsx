import { useEffect, useState } from 'react'
import './App.css'

type HealthStatus = 'checking' | 'connected' | 'error'

function App() {
  const [healthStatus, setHealthStatus] = useState<HealthStatus>('checking')
  const [errorMessage, setErrorMessage] = useState('')

  useEffect(() => {
    const controller = new AbortController()

    async function checkApiHealth() {
      try {
        const response = await fetch('/api/health', {
          signal: controller.signal,
        })

        if (!response.ok) {
          throw new Error(`API returned HTTP ${response.status}`)
        }

        const result: { status: string } = await response.json()

        if (result.status !== 'ok') {
          throw new Error('API returned an unexpected health status')
        }

        setHealthStatus('connected')
      } catch (error) {
        if (controller.signal.aborted) {
          return
        }

        setHealthStatus('error')
        setErrorMessage(
          error instanceof Error ? error.message : 'Unknown connection error',
        )
      }
    }

    void checkApiHealth()

    return () => controller.abort()
  }, [])

  return (
    <main className="app">
      <header className="app-header">
        <a className="brand" href="/" aria-label="TaskFlow home">
          <span className="brand-mark" aria-hidden="true">T</span>
          <span>TaskFlow</span>
        </a>
        <span className="stage-label">Nền tảng đang khởi tạo</span>
      </header>

      <section className="welcome" aria-labelledby="welcome-title">
        <p className="eyebrow">QUẢN LÝ CÔNG VIỆC, ĐƠN GIẢN HƠN</p>
        <h1 id="welcome-title">Mọi việc, theo đúng nhịp của bạn.</h1>
        <p className="welcome-copy">
          TaskFlow giúp bạn bắt đầu tổ chức công việc cá nhân và phối hợp cùng
          nhóm — từng bước một.
        </p>

        <div className={`health-card health-card--${healthStatus}`} role="status">
          <span className="health-indicator" aria-hidden="true" />
          <div>
            <strong>
              {healthStatus === 'checking' && 'Đang kiểm tra kết nối API'}
              {healthStatus === 'connected' && 'Backend đã kết nối'}
              {healthStatus === 'error' && 'Không thể kết nối backend'}
            </strong>
            <p>
              {healthStatus === 'checking' && 'Đang chờ phản hồi từ máy chủ…'}
              {healthStatus === 'connected' && 'GET /api/health phản hồi thành công.'}
              {healthStatus === 'error' && errorMessage}
            </p>
          </div>
        </div>
      </section>

      <footer className="app-footer">
        <span>TaskFlow</span>
        <span>Giai đoạn 1 · Khởi tạo nền tảng</span>
      </footer>
    </main>
  )
}

export default App
