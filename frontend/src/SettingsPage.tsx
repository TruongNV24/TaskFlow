import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { applyAppTheme, type AppTheme } from './settings-theme.js'
import WorkspaceTopbar from './WorkspaceTopbar.js'

interface User {
  id: string
  email: string
  displayName: string
}

interface AccountDetails {
  created_at: string
  email_verified_at: string | null
}

interface NotificationPreference {
  id: string
  label: string
  description: string
  eventTypes: string[]
  enabled: boolean
}

type SettingsSection = 'account' | 'security' | 'appearance' | 'notifications' | 'ai' | 'general'

const settingsSections: Array<{ id: SettingsSection; label: string; caption: string }> = [
  { id: 'account', label: 'Tài khoản', caption: 'Hồ sơ cá nhân' },
  { id: 'security', label: 'Bảo mật', caption: 'Mật khẩu và trạng thái tài khoản' },
  { id: 'appearance', label: 'Giao diện', caption: 'Chủ đề hiển thị' },
  { id: 'notifications', label: 'Thông báo', caption: 'Các loại thông báo trong ứng dụng' },
  { id: 'ai', label: 'AI Assistant', caption: 'Trợ lý TaskFlow' },
  { id: 'general', label: 'Chung', caption: 'Thông tin ứng dụng' },
]

async function readApiError(response: Response, fallback: string) {
  const result: unknown = await response.json().catch(() => null)
  if (
    typeof result === 'object' &&
    result !== null &&
    'message' in result &&
    typeof result.message === 'string'
  ) {
    return result.message
  }
  return fallback
}

function formatAccountDate(value: string | null) {
  if (!value) return 'Chưa xác minh'
  return new Intl.DateTimeFormat('vi-VN', { dateStyle: 'medium' }).format(new Date(value))
}

function containsControlCharacters(value: string) {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code < 32 || code === 127) return true
  }
  return false
}

export default function SettingsPage({
  user,
  theme,
  onThemeChange,
  christmasThemeEnabled,
  onChristmasThemeChange,
  onUserUpdate,
  searchText,
  onSearchTextChange,
  unreadNotificationCount,
  onOpenNotifications,
  onSearchTasks,
  onOpenNavigation,
}: {
  user: User
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  christmasThemeEnabled: boolean
  onChristmasThemeChange: (enabled: boolean) => void
  onUserUpdate: (user: User) => void
  searchText: string
  onSearchTextChange: (value: string) => void
  unreadNotificationCount: number
  onOpenNotifications: () => void
  onSearchTasks: (query: string) => void
  onOpenNavigation: () => void
}) {
  const [section, setSection] = useState<SettingsSection>('account')
  const [account, setAccount] = useState<AccountDetails | null>(null)
  const [accountLoading, setAccountLoading] = useState(true)
  const [accountError, setAccountError] = useState('')
  const [accountReload, setAccountReload] = useState(0)
  const [displayName, setDisplayName] = useState(user.displayName)
  const [profileSaving, setProfileSaving] = useState(false)
  const [profileMessage, setProfileMessage] = useState('')
  const [profileError, setProfileError] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [visiblePasswords, setVisiblePasswords] = useState(false)
  const [passwordSaving, setPasswordSaving] = useState(false)
  const [passwordMessage, setPasswordMessage] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const [themeSaving, setThemeSaving] = useState(false)
  const [themeMessage, setThemeMessage] = useState('')
  const [themeError, setThemeError] = useState('')
  const [christmasThemeError, setChristmasThemeError] = useState('')
  const [notificationPreferences, setNotificationPreferences] = useState<NotificationPreference[]>([])
  const [notificationsLoading, setNotificationsLoading] = useState(true)
  const [notificationsReload, setNotificationsReload] = useState(0)
  const [notificationsSaving, setNotificationsSaving] = useState(false)
  const [notificationsError, setNotificationsError] = useState('')
  const [notificationsMessage, setNotificationsMessage] = useState('')

  useEffect(() => {
    let active = true
    void fetch('/api/settings', { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải cài đặt tài khoản.'))
        const result: { account: AccountDetails } = await response.json()
        if (active) setAccount(result.account)
      })
      .catch((error: unknown) => {
        if (active) setAccountError(error instanceof Error ? error.message : 'Không thể tải cài đặt tài khoản.')
      })
      .finally(() => {
        if (active) setAccountLoading(false)
      })
    return () => { active = false }
  }, [accountReload])

  useEffect(() => {
    let active = true
    void fetch('/api/settings/notifications', { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải tùy chọn thông báo.'))
        const result: { preferences: NotificationPreference[] } = await response.json()
        if (active) setNotificationPreferences(result.preferences)
      })
      .catch((error: unknown) => {
        if (active) setNotificationsError(error instanceof Error ? error.message : 'Không thể tải tùy chọn thông báo.')
      })
      .finally(() => {
        if (active) setNotificationsLoading(false)
      })
    return () => { active = false }
  }, [notificationsReload])

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (profileSaving) return
    const trimmedName = displayName.trim()
    if (!trimmedName || trimmedName.length > 100 || containsControlCharacters(trimmedName)) {
      setProfileError('Họ tên phải có từ 1 đến 100 ký tự hợp lệ.')
      setProfileMessage('')
      return
    }
    setProfileSaving(true)
    setProfileError('')
    setProfileMessage('')
    try {
      const response = await fetch('/api/settings/profile', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: trimmedName }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể cập nhật hồ sơ.'))
      const result: { user: User } = await response.json()
      onUserUpdate(result.user)
      setDisplayName(result.user.displayName)
      setProfileMessage('Đã lưu thay đổi hồ sơ.')
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : 'Không thể cập nhật hồ sơ.')
    } finally {
      setProfileSaving(false)
    }
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (passwordSaving) return
    if (newPassword.length < 12 || new TextEncoder().encode(newPassword).length > 72) {
      setPasswordError('Mật khẩu mới cần dài từ 12 ký tự và tối đa 72 byte.')
      setPasswordMessage('')
      return
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('Mật khẩu xác nhận không khớp.')
      setPasswordMessage('')
      return
    }
    if (newPassword === currentPassword) {
      setPasswordError('Mật khẩu mới phải khác mật khẩu hiện tại.')
      setPasswordMessage('')
      return
    }
    setPasswordSaving(true)
    setPasswordError('')
    setPasswordMessage('')
    try {
      const response = await fetch('/api/settings/password', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword, confirmPassword }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể đổi mật khẩu.'))
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setPasswordMessage('Mật khẩu đã được cập nhật.')
    } catch (error) {
      setPasswordError(error instanceof Error ? error.message : 'Không thể đổi mật khẩu.')
    } finally {
      setPasswordSaving(false)
    }
  }

  async function changeTheme(nextTheme: AppTheme) {
    if (themeSaving || nextTheme === theme) return
    setThemeSaving(true)
    setThemeError('')
    setThemeMessage('')
    applyAppTheme(nextTheme)
    try {
      const response = await fetch('/api/settings/appearance', {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ theme: nextTheme }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể lưu giao diện.'))
      onThemeChange(nextTheme)
      setThemeMessage('Đã lưu giao diện.')
    } catch (error) {
      applyAppTheme(theme)
      setThemeError(error instanceof Error ? error.message : 'Không thể lưu giao diện.')
    } finally {
      setThemeSaving(false)
    }
  }

  function changeChristmasTheme(enabled: boolean) {
    setChristmasThemeError('')
    try {
      onChristmasThemeChange(enabled)
    } catch (error) {
      setChristmasThemeError(
        error instanceof Error
          ? `Không thể lưu chủ đề Giáng Sinh: ${error.message}`
          : 'Không thể lưu chủ đề Giáng Sinh.',
      )
    }
  }

  async function saveNotificationPreferences(nextPreferences: NotificationPreference[]) {
    if (notificationsSaving) return
    const previousPreferences = notificationPreferences
    setNotificationPreferences(nextPreferences)
    setNotificationsSaving(true)
    setNotificationsError('')
    setNotificationsMessage('')
    try {
      const response = await fetch('/api/settings/notifications', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          preferences: nextPreferences.map(({ id, enabled }) => ({ id, enabled })),
        }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể lưu tùy chọn thông báo.'))
      const result: { preferences: NotificationPreference[] } = await response.json()
      setNotificationPreferences(result.preferences)
      setNotificationsMessage('Đã lưu tùy chọn thông báo.')
    } catch (error) {
      setNotificationPreferences(previousPreferences)
      setNotificationsError(error instanceof Error ? error.message : 'Không thể lưu tùy chọn thông báo.')
    } finally {
      setNotificationsSaving(false)
    }
  }

  return (
    <main className="tasks-main settings-main">
      <WorkspaceTopbar
        user={user}
        searchText={searchText}
        onSearchTextChange={onSearchTextChange}
        unreadNotificationCount={unreadNotificationCount}
        onOpenNavigation={onOpenNavigation}
        onOpenNotifications={onOpenNotifications}
        onSearchTasks={onSearchTasks}
      />

      <div className="tasks-content settings-content">
        <div className="page-heading workspace-hero-heading workspace-hero-heading--settings">
          <div className="workspace-hero-copy">
            <span className="workspace-hero-icon" aria-hidden="true">⚙️</span>
            <div>
            <p className="section-eyebrow">TÙY CHỈNH KHÔNG GIAN</p>
            <h1>Cài đặt</h1>
            <p className="page-description">Quản lý hồ sơ, bảo mật và cách TaskFlow hoạt động với bạn.</p>
            </div>
          </div>
        </div>

        <div className="settings-layout">
          <nav className="settings-nav content-card" aria-label="Danh mục cài đặt">
            {settingsSections.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings-nav-item${section === item.id ? ' settings-nav-item--active' : ''}`}
                aria-current={section === item.id ? 'page' : undefined}
                onClick={() => setSection(item.id)}
              >
                <strong>{item.label}</strong><span>{item.caption}</span>
              </button>
            ))}
          </nav>

          <section className="settings-panel content-card" aria-labelledby="settings-panel-title">
            {section === 'account' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">Tài khoản và hồ sơ</h2>
                  <p>Cập nhật tên hiển thị của bạn. Email được bảo vệ và không thể thay đổi tại đây.</p>
                </div>
                {accountError && <p className="field-error" role="alert">{accountError}</p>}
                {accountError && (
                  <button type="button" className="button button--secondary settings-submit" disabled={accountLoading} onClick={() => {
                    setAccountLoading(true)
                    setAccountError('')
                    setAccountReload((value) => value + 1)
                  }}>Thử tải lại</button>
                )}
                {accountLoading ? <p className="settings-loading" role="status">Đang tải thông tin tài khoản…</p> : (
                  <form className="settings-form" onSubmit={(event) => void saveProfile(event)}>
                    <label htmlFor="settings-display-name">Họ và tên</label>
                    <input id="settings-display-name" required maxLength={100} value={displayName} onChange={(event) => setDisplayName(event.target.value)} />
                    <label htmlFor="settings-email">Email</label>
                    <input id="settings-email" type="email" value={user.email} readOnly aria-describedby="settings-email-note" />
                    <small id="settings-email-note">Email là định danh đăng nhập và hiện không thể thay đổi.</small>
                    <div className="settings-account-meta">
                      <div><span>Ngày tạo tài khoản</span><strong>{account ? formatAccountDate(account.created_at) : '—'}</strong></div>
                      <div><span>Xác minh email</span><strong>{account ? formatAccountDate(account.email_verified_at) : '—'}</strong></div>
                    </div>
                    {profileError && <p className="field-error" role="alert">{profileError}</p>}
                    {profileMessage && <p className="field-success" role="status">{profileMessage}</p>}
                    <button className="button button--primary settings-submit" type="submit" disabled={profileSaving || accountLoading}>
                      {profileSaving ? 'Đang lưu…' : 'Lưu hồ sơ'}
                    </button>
                  </form>
                )}
              </>
            )}

            {section === 'security' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">Bảo mật</h2>
                  <p>Đổi mật khẩu bằng cách xác minh mật khẩu hiện tại.</p>
                </div>
                <form className="settings-form" onSubmit={(event) => void changePassword(event)}>
                  <label htmlFor="settings-current-password">Mật khẩu hiện tại</label>
                  <input id="settings-current-password" type={visiblePasswords ? 'text' : 'password'} autoComplete="current-password" required maxLength={1024} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} />
                  <label htmlFor="settings-new-password">Mật khẩu mới</label>
                  <input id="settings-new-password" type={visiblePasswords ? 'text' : 'password'} autoComplete="new-password" required minLength={12} maxLength={72} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} aria-describedby="settings-password-requirement" />
                  <label htmlFor="settings-confirm-password">Xác nhận mật khẩu mới</label>
                  <input id="settings-confirm-password" type={visiblePasswords ? 'text' : 'password'} autoComplete="new-password" required maxLength={72} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
                  <small id="settings-password-requirement">Tối thiểu 12 ký tự, tối đa 72 byte.</small>
                  <label className="settings-check-row">
                    <input type="checkbox" checked={visiblePasswords} onChange={(event) => setVisiblePasswords(event.target.checked)} />
                    <span>Hiện mật khẩu</span>
                  </label>
                  {passwordError && <p className="field-error" role="alert">{passwordError}</p>}
                  {passwordMessage && <p className="field-success" role="status">{passwordMessage}</p>}
                  <button className="button button--primary settings-submit" type="submit" disabled={passwordSaving}>
                    {passwordSaving ? 'Đang cập nhật…' : 'Đổi mật khẩu'}
                  </button>
                </form>
                <div className="settings-info-card">
                  <strong>Thông tin bảo mật tài khoản</strong>
                  <span>Email: {user.email}</span>
                  <span>Xác minh email: {account ? formatAccountDate(account.email_verified_at) : accountError ? 'Không tải được' : 'Đang tải…'}</span>
                  {accountError && <p className="field-error" role="alert">{accountError}</p>}
                  {accountError && (
                    <button type="button" className="button button--secondary settings-submit" disabled={accountLoading} onClick={() => {
                      setAccountLoading(true)
                      setAccountError('')
                      setAccountReload((value) => value + 1)
                    }}>Thử tải lại</button>
                  )}
                  <p>Quản lý phiên đăng nhập và xác thực hai yếu tố chưa được hỗ trợ trong phiên bản hiện tại.</p>
                </div>
              </>
            )}

            {section === 'appearance' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">Giao diện</h2>
                  <p>Thay đổi chủ đề ngay lập tức và đồng bộ trên tài khoản của bạn.</p>
                </div>
                <label className="settings-field-label" htmlFor="settings-theme">Chủ đề</label>
                <select id="settings-theme" value={theme} disabled={themeSaving} onChange={(event) => void changeTheme(event.target.value as AppTheme)}>
                  <option value="light">Sáng</option>
                  <option value="dark">Tối</option>
                  <option value="system">Theo hệ thống</option>
                </select>
                <label className="settings-preference-row christmas-theme-setting">
                  <span>
                    <strong>Chủ đề Giáng Sinh</strong>
                    <small>Bật tuyết rơi nhẹ, cây thông, đèn và thanh tiến độ kẹo gậy trên Dashboard.</small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label="Bật chủ đề Giáng Sinh"
                    checked={christmasThemeEnabled}
                    onChange={(event) => changeChristmasTheme(event.target.checked)}
                  />
                </label>
                {christmasThemeError && <p className="field-error" role="alert">{christmasThemeError}</p>}
                {themeSaving && <p className="settings-loading" role="status">Đang lưu giao diện…</p>}
                {themeError && <p className="field-error" role="alert">{themeError}</p>}
                {themeMessage && <p className="field-success" role="status">{themeMessage}</p>}
              </>
            )}

            {section === 'notifications' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">Thông báo trong ứng dụng</h2>
                  <p>Chọn loại thông báo TaskFlow được gửi đến hộp thư và thiết bị đã đăng ký.</p>
                </div>
                {notificationsLoading ? <p className="settings-loading" role="status">Đang tải tùy chọn thông báo…</p> : (
                  <>
                    {notificationsError && (
                      <>
                        <p className="field-error" role="alert">{notificationsError}</p>
                        <button type="button" className="button button--secondary settings-submit" disabled={notificationsLoading} onClick={() => {
                          setNotificationsLoading(true)
                          setNotificationsError('')
                          setNotificationsReload((value) => value + 1)
                        }}>Thử tải lại</button>
                      </>
                    )}
                    {notificationPreferences.map((preference) => (
                      <label key={preference.id} className="settings-preference-row">
                        <span><strong>{preference.label}</strong><small>{preference.description}</small></span>
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={preference.label}
                          checked={preference.enabled}
                          disabled={notificationsSaving}
                          onChange={(event) => void saveNotificationPreferences(
                            notificationPreferences.map((item) => item.id === preference.id
                              ? { ...item, enabled: event.target.checked }
                              : item),
                          )}
                        />
                      </label>
                    ))}
                    {notificationPreferences.length === 0 && !notificationsError && (
                      <p className="settings-loading">Hiện chưa có loại thông báo nào được hỗ trợ.</p>
                    )}
                    {notificationsSaving && <p className="settings-loading" role="status">Đang lưu tùy chọn thông báo…</p>}
                    {notificationsMessage && <p className="field-success" role="status">{notificationsMessage}</p>}
                    <p className="settings-note">Nhận xét và đề cập chưa tạo thông báo trong TaskFlow. Cài đặt Push cho trình duyệt hiện có trong trang Thông báo.</p>
                  </>
                )}
              </>
            )}

            {section === 'ai' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">AI Assistant</h2>
                  <p>Thông tin về trợ lý AI hiện có trong TaskFlow.</p>
                </div>
                <div className="settings-info-card">
                  <strong>TaskFlow AI Assistant</strong>
                  <p>Trợ lý có thể hỗ trợ lập kế hoạch và trả lời câu hỏi dựa trên thông tin TaskFlow được cấp quyền. Bạn có thể mở trợ lý từ nút AI trong ứng dụng.</p>
                  <p>Hiện chưa có tùy chọn cá nhân hóa lời chào hoặc giao diện AI. Khóa API và cấu hình máy chủ không được hiển thị trong cài đặt tài khoản.</p>
                </div>
              </>
            )}

            {section === 'general' && (
              <>
                <div className="settings-section-heading">
                  <h2 id="settings-panel-title">Cài đặt chung</h2>
                  <p>Thông tin ứng dụng và các tùy chọn khả dụng.</p>
                </div>
                <div className="settings-info-card">
                  <strong>TaskFlow</strong>
                  <span>Không gian quản lý công việc và cộng tác nhóm.</span>
                  <p>Giao diện hiện sử dụng tiếng Việt. Chọn ngôn ngữ và múi giờ cá nhân chưa được hỗ trợ; định dạng ngày hiển thị theo quy ước hiện tại của ứng dụng.</p>
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </main>
  )
}
