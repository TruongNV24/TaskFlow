import { useCallback, useEffect, useRef, useState } from 'react'
import AiChatWidget from './AiChatWidget.js'
import MyTasks from './MyTasks.js'
import './App.css'

type HealthStatus = 'checking' | 'connected' | 'error'
type SessionStatus = 'checking' | 'authenticated' | 'unauthenticated' | 'error'
type FormMode = 'login' | 'register'

interface User {
  id: string
  email: string
  displayName: string
}

interface ApiError {
  message?: string
}

async function fetchCurrentUser(signal?: AbortSignal): Promise<User | null> {
  const response = await fetch('/api/auth/me', {
    credentials: 'include',
    signal,
  })

  if (response.status === 401) {
    return null
  }

  if (!response.ok) {
    throw new Error('Không thể kiểm tra phiên đăng nhập.')
  }

  const result: { user: User } = await response.json()
  return result.user
}

async function getApiError(response: Response, fallback: string) {
  const result = (await response.json().catch(() => ({}))) as ApiError
  return typeof result.message === 'string' ? result.message : fallback
}

function App() {
  const [healthStatus, setHealthStatus] = useState<HealthStatus>('checking')
  const [healthError, setHealthError] = useState('')
  const [sessionStatus, setSessionStatus] =
    useState<SessionStatus>('checking')
  const [verificationToken, setVerificationToken] = useState(() =>
    new URLSearchParams(window.location.hash.slice(1)).get('verifyToken'),
  )
  const verificationStarted = useRef(false)
  const [user, setUser] = useState<User | null>(null)
  const [formMode, setFormMode] = useState<FormMode>('login')
  const [email, setEmail] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [verificationUrl, setVerificationUrl] = useState('')

  useEffect(() => {
    function handleHashChange() {
      const token = new URLSearchParams(window.location.hash.slice(1)).get(
        'verifyToken',
      )
      if (token) {
        setVerificationToken(token)
      }
    }

    window.addEventListener('hashchange', handleHashChange)
    return () => window.removeEventListener('hashchange', handleHashChange)
  }, [])

  const checkSession = useCallback(async (signal?: AbortSignal) => {
    try {
      const currentUser = await fetchCurrentUser(signal)
      setUser(currentUser)
      setSessionStatus(currentUser ? 'authenticated' : 'unauthenticated')
    } catch (error) {
      if (signal?.aborted) {
        return
      }

      setUser(null)
      setSessionStatus('error')
      setFormError(
        error instanceof Error
          ? error.message
          : 'Không thể kết nối máy chủ.',
      )
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()

    async function loadSession() {
      try {
        const currentUser = await fetchCurrentUser(controller.signal)
        if (controller.signal.aborted) {
          return
        }

        setUser(currentUser)
        setSessionStatus(currentUser ? 'authenticated' : 'unauthenticated')
      } catch (error) {
        if (controller.signal.aborted) {
          return
        }

        setUser(null)
        setSessionStatus('error')
        setFormError(
          error instanceof Error
            ? error.message
            : 'Không thể kết nối máy chủ.',
        )
      }
    }

    void loadSession()

    return () => controller.abort()
  }, [])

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
        setHealthError(
          error instanceof Error ? error.message : 'Lỗi kết nối không xác định',
        )
      }
    }

    void checkApiHealth()

    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!verificationToken || verificationStarted.current) {
      return
    }

    verificationStarted.current = true
    window.history.replaceState(null, '', window.location.pathname)

    async function verifyEmail() {
      try {
        const response = await fetch('/api/auth/verify-email', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: verificationToken }),
        })

        if (!response.ok) {
          throw new Error(
            await getApiError(
              response,
              'Liên kết xác minh không hợp lệ hoặc đã hết hạn.',
            ),
          )
        }

        const result: { message: string } = await response.json()
        setFormMode('login')
        setNotice(result.message)
      } catch (error) {
        setFormError(
          error instanceof Error
            ? error.message
            : 'Không thể xác minh email. Vui lòng thử lại.',
        )
      }
    }

    void verifyEmail()
  }, [verificationToken])

  async function handleLogin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isSubmitting) {
      return
    }

    setIsSubmitting(true)
    setFormError('')
    setNotice('')

    try {
      const response = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })

      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể đăng nhập. Vui lòng thử lại.'),
        )
      }

      const result: { user: User } = await response.json()
      setUser(result.user)
      setSessionStatus('authenticated')
      setPassword('')
      setNotice('Đăng nhập thành công.')
    } catch (error) {
      setUser(null)
      setSessionStatus('unauthenticated')
      setFormError(
        error instanceof Error
          ? error.message
          : 'Không thể kết nối máy chủ.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  async function handleRegister(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (isSubmitting) {
      return
    }

    if (password.length < 12 || new TextEncoder().encode(password).length > 72) {
      setFormError('Mật khẩu cần dài từ 12 ký tự và tối đa 72 byte.')
      return
    }

    if (password !== confirmPassword) {
      setFormError('Mật khẩu xác nhận không khớp.')
      return
    }

    setIsSubmitting(true)
    setFormError('')
    setNotice('')

    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, displayName, password }),
      })

      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể tạo tài khoản. Vui lòng thử lại.'),
        )
      }

      const result: { message: string; verificationUrl?: string } =
        await response.json()
      setFormMode('login')
      setPassword('')
      setConfirmPassword('')
      setNotice(result.message)
      setVerificationUrl(result.verificationUrl ?? '')
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : 'Không thể kết nối máy chủ.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  async function handleLogout() {
    if (isSubmitting) {
      return
    }

    setIsSubmitting(true)
    setUser(null)
    setSessionStatus('unauthenticated')
    setFormError('')
    setNotice('')

    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'include',
      })

      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể đăng xuất. Vui lòng thử lại.'),
        )
      }

      setPassword('')
      setNotice('Bạn đã đăng xuất.')
    } catch (error) {
      setFormError(
        error instanceof Error
          ? error.message
          : 'Không thể kết nối máy chủ.',
      )
    } finally {
      setIsSubmitting(false)
    }
  }

  if (sessionStatus === 'authenticated' && user) {
    return (
      <>
        <MyTasks
          user={user}
          onUserUpdate={setUser}
          onLogout={() => void handleLogout()}
          logoutBusy={isSubmitting}
        />
        <AiChatWidget />
      </>
    )
  }

  return (
    <main className="app">
      <header className="app-header">
        <a className="brand" href="/" aria-label="TaskFlow home">
          <span className="brand-mark" aria-hidden="true">T</span>
          <span>TaskFlow</span>
        </a>
        <span className="stage-label">Đăng nhập bảo mật</span>
      </header>

      <section className="welcome" aria-labelledby="welcome-title">
        <p className="eyebrow">QUẢN LÝ CÔNG VIỆC, ĐƠN GIẢN HƠN</p>
        <div className="welcome-layout">
          <div className="welcome-intro">
            <h1 id="welcome-title">Mọi việc, theo đúng nhịp của bạn.</h1>
            <p className="welcome-copy">
              TaskFlow giúp bạn bắt đầu tổ chức công việc cá nhân và phối hợp
              cùng nhóm — từng bước một.
            </p>

            <div
              className={`health-card health-card--${healthStatus}`}
              role="status"
            >
              <span className="health-indicator" aria-hidden="true" />
              <div>
                <strong>
                  {healthStatus === 'checking' && 'Đang kiểm tra kết nối API'}
                  {healthStatus === 'connected' && 'Backend đã kết nối'}
                  {healthStatus === 'error' && 'Không thể kết nối backend'}
                </strong>
                <p>
                  {healthStatus === 'checking' && 'Đang chờ phản hồi từ máy chủ…'}
                  {healthStatus === 'connected' &&
                    'GET /api/health phản hồi thành công.'}
                  {healthStatus === 'error' && healthError}
                </p>
              </div>
            </div>
          </div>

          <section className="auth-card" aria-labelledby="auth-title">
            {sessionStatus === 'authenticated' && user ? (
              <div className="signed-in">
                <p className="eyebrow">PHIÊN ĐĂNG NHẬP ĐANG HOẠT ĐỘNG</p>
                <h2 id="auth-title">Xin chào, {user.displayName}</h2>
                <p className="user-email">{user.email}</p>
                {notice && (
                  <p className="form-message form-message--success" role="status">
                    {notice}
                  </p>
                )}
                <p className="session-copy">
                  Phiên được bảo vệ bằng cookie và lưu trữ phía máy chủ.
                </p>
                <button
                  className="primary-button"
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => void handleLogout()}
                >
                  {isSubmitting ? 'Đang đăng xuất…' : 'Đăng xuất'}
                </button>
              </div>
            ) : (
              <>
                <p className="eyebrow">TASKFLOW</p>
                <h2 id="auth-title">
                  {formMode === 'login' ? 'Đăng nhập' : 'Tạo tài khoản'}
                </h2>
                <p className="auth-copy">
                  {formMode === 'login'
                    ? 'Dùng email và mật khẩu tài khoản TaskFlow của bạn.'
                    : 'Tạo tài khoản để bắt đầu sử dụng TaskFlow.'}
                </p>

                {sessionStatus === 'checking' && (
                  <p className="session-check" role="status">
                    Đang kiểm tra phiên đăng nhập…
                  </p>
                )}

                <form
                  className="login-form"
                  onSubmit={formMode === 'login' ? handleLogin : handleRegister}
                >
                  {formMode === 'register' && (
                    <>
                      <label htmlFor="displayName">Tên hiển thị</label>
                      <input
                        id="displayName"
                        name="displayName"
                        type="text"
                        autoComplete="name"
                        maxLength={100}
                        required
                        value={displayName}
                        onChange={(event) => setDisplayName(event.target.value)}
                      />
                    </>
                  )}

                  <label htmlFor="email">Email</label>
                  <input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="username"
                    maxLength={254}
                    required
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />

                  <label htmlFor="password">Mật khẩu</label>
                  <input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete={
                      formMode === 'login' ? 'current-password' : 'new-password'
                    }
                    minLength={formMode === 'register' ? 12 : undefined}
                    maxLength={72}
                    required
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />

                  {formMode === 'register' && (
                    <>
                      <label htmlFor="confirmPassword">Nhập lại mật khẩu</label>
                      <input
                        id="confirmPassword"
                        name="confirmPassword"
                        type="password"
                        autoComplete="new-password"
                        minLength={12}
                        maxLength={72}
                        required
                        value={confirmPassword}
                        onChange={(event) =>
                          setConfirmPassword(event.target.value)
                        }
                      />
                      <p className="password-hint">
                        Mật khẩu tối thiểu 12 ký tự. Bạn cần xác minh email
                        trước khi đăng nhập.
                      </p>
                    </>
                  )}

                  {formError && (
                    <p className="form-message form-message--error" role="alert">
                      {formError}
                    </p>
                  )}
                  {notice && (
                    <p className="form-message form-message--success" role="status">
                      {notice}
                    </p>
                  )}
                  {verificationUrl && (
                    <a className="verification-link" href={verificationUrl}>
                      Xác minh email trong môi trường local
                    </a>
                  )}

                  <button
                    className="primary-button"
                    type="submit"
                    disabled={isSubmitting || sessionStatus === 'checking'}
                  >
                    {isSubmitting
                      ? formMode === 'login'
                        ? 'Đang đăng nhập…'
                        : 'Đang tạo tài khoản…'
                      : formMode === 'login'
                        ? 'Đăng nhập'
                        : 'Tạo tài khoản'}
                  </button>
                </form>

                <button
                  className="text-button"
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => {
                    setFormMode(formMode === 'login' ? 'register' : 'login')
                    setFormError('')
                    setNotice('')
                    setVerificationUrl('')
                    setPassword('')
                    setConfirmPassword('')
                  }}
                >
                  {formMode === 'login'
                    ? 'Chưa có tài khoản? Tạo tài khoản'
                    : 'Đã có tài khoản? Đăng nhập'}
                </button>

                {sessionStatus === 'error' && (
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => {
                      setSessionStatus('checking')
                      setFormError('')
                      void checkSession()
                    }}
                  >
                    Kiểm tra lại phiên
                  </button>
                )}
              </>
            )}
          </section>
        </div>
      </section>

      <footer className="app-footer">
        <span>TaskFlow</span>
        <span>Đăng nhập · phiên máy chủ</span>
      </footer>
    </main>
  )
}

export default App
