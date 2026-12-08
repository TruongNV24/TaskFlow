import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNotificationReadObserver } from './useNotificationReadObserver.js'
import WorkspaceTopbar from './WorkspaceTopbar.js'

type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'REVOKED' | 'EXPIRED'
type NotificationFilter = 'all' | 'unread' | 'invitations' | 'tasks'

interface NotificationItem {
  id: string
  type: string
  group_id: string | null
  target_type: string | null
  target_id: string | null
  payload: Record<string, unknown>
  title: string
  body: string
  read_at: string | null
  processed_at: string | null
  created_at: string
  invitation_id: string | null
  invitation_status: InvitationStatus | null
  group_name: string | null
  inviter_name: string | null
  invitation_role: 'admin' | 'member' | null
  invitation_email: string | null
  invitation_expires_at: string | null
}

interface LinkInvitation {
  id: string
  group_id: string
  group_name: string
  inviter_name: string
  email: string
  role: 'admin' | 'member'
  created_at: string
  expires_at: string
}

interface NotificationCenterProps {
  user: { displayName: string }
  searchText: string
  onSearchTextChange: (value: string) => void
  unreadNotificationCount: number
  onUnreadCountChange: (count: number) => void
  onOpenGroup: (groupId: string) => void
  onOpenNavigation: () => void
  onOpenNotifications: () => void
  onOpenProjects: () => void
  onSearchTasks: (query: string) => void
}

const filters: Array<{ value: NotificationFilter; label: string }> = [
  { value: 'all', label: 'Tất cả' },
  { value: 'unread', label: 'Chưa đọc' },
  { value: 'invitations', label: 'Lời mời' },
  { value: 'tasks', label: 'Công việc' },
]

function isTaskNotification(type: string) {
  return /TASK|PROJECT|COMMENT|DUE|OVERDUE|ASSIGN/i.test(type)
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value))
}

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

export default function NotificationCenter({
  user,
  searchText,
  onSearchTextChange,
  unreadNotificationCount,
  onUnreadCountChange,
  onOpenGroup,
  onOpenNavigation,
  onOpenNotifications,
  onOpenProjects,
  onSearchTasks,
}: NotificationCenterProps) {
  const [notifications, setNotifications] = useState<NotificationItem[]>([])
  const [linkInvitation, setLinkInvitation] = useState<LinkInvitation | null>(null)
  const [filter, setFilter] = useState<NotificationFilter>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [busyId, setBusyId] = useState('')
  const [acceptedGroup, setAcceptedGroup] = useState<{ id: string; name: string } | null>(null)
  const [pushStatus, setPushStatus] = useState<
    'unsupported' | 'off' | 'on' | 'denied'
  >(() => {
    if (
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    ) {
      return 'unsupported'
    }
    return Notification.permission === 'denied' ? 'denied' : 'off'
  })
  const [pushBusy, setPushBusy] = useState(false)
  const [pushMessage, setPushMessage] = useState('')
  const token = new URLSearchParams(window.location.search).get('token')

  const loadNotifications = useCallback(async () => {
    const response = await fetch('/api/notifications', { credentials: 'include' })
    if (!response.ok) {
      throw new Error(await readApiError(response, 'Không thể tải thông báo.'))
    }
    const result: { notifications: NotificationItem[]; unreadCount: number } =
      await response.json()
    setNotifications(result.notifications)
    onUnreadCountChange(result.unreadCount)
  }, [onUnreadCountChange])

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true)
      setError('')
      try {
        await loadNotifications()
        if (token) {
          const response = await fetch(
            `/api/groups/invitations/${encodeURIComponent(token)}`,
            { credentials: 'include' },
          )
          if (!response.ok) {
            throw new Error(
              await readApiError(response, 'Liên kết lời mời không còn hiệu lực.'),
            )
          }
          const result: { invitation: LinkInvitation } = await response.json()
          if (!active) return
          setLinkInvitation(result.invitation)
          window.history.replaceState({}, '', '/')
        }
      } catch (loadError) {
        if (active) {
          setError(
            loadError instanceof Error
              ? loadError.message
              : 'Không thể tải thông báo.',
          )
        }
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [loadNotifications, token])

  useEffect(() => {
    function handleNotificationUpdate() {
      void loadNotifications()
    }
    window.addEventListener('taskflow-notifications-updated', handleNotificationUpdate)
    return () => {
      window.removeEventListener(
        'taskflow-notifications-updated',
        handleNotificationUpdate,
      )
    }
  }, [loadNotifications])

  useEffect(() => {
    if (
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window) ||
      Notification.permission === 'denied'
    ) return
    void Promise.all([
      navigator.serviceWorker.getRegistration(),
      fetch('/api/notifications/push/status', { credentials: 'include' }),
    ]).then(async ([registration, response]) => {
      if (!response.ok) {
        setPushStatus('off')
        return
      }
      const status: {
        subscriptionCount: number
        supportedByServer: boolean
      } = await response.json()
      if (!status.supportedByServer) {
        setPushStatus('off')
        setPushMessage('Thông báo đẩy chưa được cấu hình trên máy chủ.')
        return
      }
      const subscription = registration
        ? await registration.pushManager.getSubscription()
        : null
      setPushStatus(status.subscriptionCount > 0 && subscription ? 'on' : 'off')
    }).catch(() => setPushStatus('off'))
  }, [])

  const visibleNotifications = useMemo(
    () =>
      notifications.filter((notification) => {
        if (filter === 'unread') return !notification.read_at
        if (filter === 'invitations') {
          return notification.type === 'GROUP_INVITATION' ||
            notification.type.startsWith('PROJECT_ACCESS_INVITATION')
        }
        if (filter === 'tasks') return isTaskNotification(notification.type)
        return true
      }),
    [filter, notifications],
  )

  async function refresh() {
    await loadNotifications()
  }

  async function retryLoading() {
    setLoading(true)
    setError('')
    try {
      await loadNotifications()
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : 'Không thể tải thông báo.',
      )
    } finally {
      setLoading(false)
    }
  }

  function urlBase64ToUint8Array(base64String: string) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/')
    const raw = window.atob(base64)
    const output = new Uint8Array(raw.length)
    for (let index = 0; index < raw.length; index += 1) {
      output[index] = raw.charCodeAt(index)
    }
    return output
  }

  async function enablePush() {
    if (pushBusy) return
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setPushMessage('Trình duyệt này không hỗ trợ thông báo đẩy.')
      return
    }
    if (Notification.permission === 'denied') {
      setPushStatus('denied')
      setPushMessage('Quyền thông báo đang bị chặn. Hãy cho phép TaskFlow trong cài đặt trang của trình duyệt rồi thử lại.')
      return
    }
    setPushBusy(true)
    setPushMessage('')
    try {
      const permission =
        Notification.permission === 'granted'
          ? 'granted'
          : await Notification.requestPermission()
      if (permission !== 'granted') {
        setPushStatus(permission === 'denied' ? 'denied' : 'off')
        setPushMessage('Quyền thông báo đã bị từ chối. Hãy cho phép trong cài đặt trình duyệt.')
        return
      }
      const registration = await navigator.serviceWorker.register('/sw.js')
      const keyResponse = await fetch('/api/notifications/push/vapid-public-key', {
        credentials: 'include',
      })
      if (!keyResponse.ok) throw new Error(await readApiError(keyResponse, 'Chưa thể cấu hình thông báo đẩy.'))
      const keyResult: { publicKey: string } = await keyResponse.json()
      let subscription = await registration.pushManager.getSubscription()
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyResult.publicKey).buffer,
        })
      }
      const response = await fetch('/api/notifications/push/subscriptions', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể bật thông báo đẩy.'))
      setPushStatus('on')
      setPushMessage('Thông báo đẩy đã được bật cho thiết bị này.')
    } catch (pushError) {
      setPushStatus('off')
      setPushMessage(
        pushError instanceof Error
          ? pushError.message
          : 'Không thể bật thông báo đẩy.',
      )
    } finally {
      setPushBusy(false)
    }
  }

  async function disablePush() {
    if (pushBusy) return
    setPushBusy(true)
    setPushMessage('')
    try {
      const registration = await navigator.serviceWorker.getRegistration()
      const subscription = registration
        ? await registration.pushManager.getSubscription()
        : null
      if (subscription) {
        const response = await fetch('/api/notifications/push/subscriptions', {
          method: 'DELETE',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        })
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tắt thông báo đẩy.'))
        }
        await subscription.unsubscribe()
      }
      setPushStatus('off')
      setPushMessage('Thông báo đẩy đã được tắt cho thiết bị này.')
    } catch (pushError) {
      setPushMessage(
        pushError instanceof Error
          ? pushError.message
          : 'Không thể tắt thông báo đẩy.',
      )
    } finally {
      setPushBusy(false)
    }
  }

  async function respondToInvitation(
    invitation: Pick<LinkInvitation, 'id' | 'group_id' | 'group_name'>,
    action: 'accept' | 'decline',
  ) {
    setBusyId(invitation.id)
    setError('')
    try {
      const response = await fetch(
        action === 'accept'
          ? `/api/groups/invitations/${encodeURIComponent(invitation.id)}/accept`
          : `/api/groups/invitations/${encodeURIComponent(invitation.id)}/decline`,
        { method: 'POST', credentials: 'include' },
      )
      if (!response.ok) {
        throw new Error(
          await readApiError(
            response,
            action === 'accept'
              ? 'Không thể chấp nhận lời mời.'
              : 'Không thể từ chối lời mời.',
          ),
        )
      }

      if (action === 'accept') {
        setAcceptedGroup({ id: invitation.group_id, name: invitation.group_name })
        setToast(`Đã tham gia nhóm ${invitation.group_name}.`)
      } else {
        setToast(`Đã từ chối lời mời tham gia nhóm ${invitation.group_name}.`)
      }
      setLinkInvitation(null)
      await refresh()
    } catch (actionError) {
      setError(
        actionError instanceof Error
          ? actionError.message
          : 'Không thể xử lý lời mời.',
      )
    } finally {
      setBusyId('')
    }
  }

  const markNotificationsRead = useCallback(async (notificationIds: string[]) => {
    setError('')
    try {
      const response = await fetch(
        '/api/notifications/read',
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notificationIds }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật thông báo.'))
      }
      setNotifications((current) =>
        current.map((notification) =>
          notificationIds.includes(notification.id) && !notification.read_at
            ? { ...notification, read_at: new Date().toISOString() }
            : notification,
        ),
      )
      const result = await fetch('/api/notifications', { credentials: 'include' })
      if (result.ok) {
        const unreadResult: { unreadCount: number } = await result.json()
        onUnreadCountChange(unreadResult.unreadCount)
      }
      window.dispatchEvent(new Event('taskflow-notifications-updated'))
    } catch (readError) {
      setError(
        readError instanceof Error
          ? readError.message
          : 'Không thể cập nhật thông báo.',
      )
    }
  }, [onUnreadCountChange])

  useNotificationReadObserver(
    visibleNotifications
      .filter((notification) => !notification.read_at)
      .map((notification) => notification.id),
    markNotificationsRead,
  )

  async function markAllAsRead() {
    setBusyId('all')
    setError('')
    try {
      const response = await fetch('/api/notifications/read-all', {
        method: 'PATCH',
        credentials: 'include',
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật thông báo.'))
      }
      await refresh()
    } catch (readError) {
      setError(
        readError instanceof Error
          ? readError.message
          : 'Không thể cập nhật thông báo.',
      )
    } finally {
      setBusyId('')
    }
  }

  function renderInvitationActions(
    invitation: Pick<LinkInvitation, 'id' | 'group_id' | 'group_name'>,
  ) {
    return (
      <div className="notification-actions">
        <button
          type="button"
          className="button button--primary button--small"
          disabled={busyId === invitation.id}
          onClick={() => void respondToInvitation(invitation, 'accept')}
        >
          {busyId === invitation.id ? 'Đang xử lý…' : 'Chấp nhận'}
        </button>
        <button
          type="button"
          className="button button--secondary button--small"
          disabled={busyId === invitation.id}
          onClick={() => void respondToInvitation(invitation, 'decline')}
        >
          Từ chối
        </button>
      </div>
    )
  }

  return (
    <main className="tasks-main">
      <WorkspaceTopbar
        user={user}
        searchText={searchText}
        onSearchTextChange={onSearchTextChange}
        unreadNotificationCount={unreadNotificationCount}
        onOpenNavigation={onOpenNavigation}
        onOpenNotifications={onOpenNotifications}
        onSearchTasks={onSearchTasks}
      />
      <div className="tasks-content">
        <div className="page-heading notification-heading workspace-hero-heading workspace-hero-heading--notifications">
          <div className="workspace-hero-copy">
            <span className="workspace-hero-icon" aria-hidden="true">🔔</span>
            <div>
            <p className="section-eyebrow">CẬP NHẬT</p>
            <h1>Thông báo</h1>
            <p className="page-description">
              Theo dõi lời mời và các hoạt động liên quan đến bạn.
            </p>
            </div>
          </div>
          {notifications.some((item) => !item.read_at) && (
            <button
              type="button"
              className="button button--secondary"
              disabled={busyId === 'all'}
              onClick={() => void markAllAsRead()}
            >
              Đánh dấu tất cả đã đọc
            </button>
          )}
        </div>

        <div className="notification-filters" role="group" aria-label="Lọc thông báo">
          {filters.map((item) => (
            <button
              key={item.value}
              type="button"
              className={`view-tab${filter === item.value ? ' view-tab--active' : ''}`}
              aria-pressed={filter === item.value}
              onClick={() => setFilter(item.value)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {pushStatus !== 'unsupported' && (
          <section className="content-card push-settings" aria-label="Cài đặt thông báo đẩy">
            <div>
              <p className="section-eyebrow">THIẾT BỊ</p>
              <h2>Thông báo đẩy trên trình duyệt</h2>
              <p>
                {pushStatus === 'on'
                  ? 'Đang bật cho thiết bị này.'
                  : pushStatus === 'denied'
                    ? 'Trình duyệt đang từ chối quyền thông báo.'
                    : 'Thông báo đẩy đang tắt.'}
              </p>
              {pushMessage && <small>{pushMessage}</small>}
            </div>
            {pushStatus === 'on' ? (
              <button type="button" className="button button--secondary" disabled={pushBusy} onClick={() => void disablePush()}>
                {pushBusy ? 'Đang tắt…' : 'Tắt Push Notification'}
              </button>
            ) : (
              <button
                type="button"
                className="button button--primary"
                disabled={pushBusy}
                onClick={() => void enablePush()}
              >
                {pushBusy ? 'Đang bật…' : 'Bật Push Notification'}
              </button>
            )}
          </section>
        )}

        {error && (
          <div className="notification-error" role="alert">
            <p className="field-error">{error}</p>
            <button
              type="button"
              className="button button--secondary button--small"
              disabled={loading}
              onClick={() => void retryLoading()}
            >
              Thử lại
            </button>
          </div>
        )}
        {toast && <p className="notification-toast" role="status">{toast}</p>}
        {acceptedGroup && (
          <section className="content-card notification-success" role="status">
            <span>Nhóm đã được thêm vào danh sách nhóm của bạn.</span>
            <button
              type="button"
              className="button button--primary button--small"
              onClick={() => onOpenGroup(acceptedGroup.id)}
            >
              Mở nhóm {acceptedGroup.name}
            </button>
          </section>
        )}

        {linkInvitation &&
          !notifications.some(
            (item) => item.invitation_id === linkInvitation.id,
          ) && (
            <article className="content-card notification-card notification-card--invitation">
              <div className="notification-card-content">
                <p className="section-eyebrow">LỜI MỜI THAM GIA NHÓM</p>
                <h2>{linkInvitation.group_name}</h2>
                <p>
                  {linkInvitation.inviter_name} đã mời bạn tham gia với vai trò{' '}
                  {linkInvitation.role === 'admin' ? 'Quản trị viên' : 'Thành viên'}.
                </p>
                <small>Gửi lúc {formatDate(linkInvitation.created_at)}</small>
              </div>
              {renderInvitationActions(linkInvitation)}
            </article>
          )}

        {loading ? (
          <div className="task-empty-state"><h2>Đang tải thông báo…</h2></div>
        ) : visibleNotifications.length === 0 ? (
          <div className="task-empty-state">
            <h2>Không có thông báo</h2>
            <p>
              {filter === 'unread'
                ? 'Bạn đã đọc tất cả thông báo.'
                : 'Các cập nhật mới sẽ xuất hiện tại đây.'}
            </p>
          </div>
        ) : (
          <div className="notification-list">
            {visibleNotifications.map((notification) => {
              const isInvitation = notification.type === 'GROUP_INVITATION'
              const isProjectInvitation = notification.type.startsWith('PROJECT_ACCESS_INVITATION')
              const isTeamProjectInvitation =
                notification.type === 'PROJECT_TEAM_INVITATION'
                || notification.type === 'PROJECT_TEAM_INVITATION_ACCEPTED'
              const invitationPending =
                isInvitation && notification.invitation_status === 'PENDING'
              const roleLabel =
                notification.invitation_role === 'admin'
                  ? 'Quản trị viên'
                  : 'Thành viên'

              return (
                <article
                  className={`content-card notification-card${!notification.read_at ? ' notification-card--unread' : ''}`}
                  key={notification.id}
                  data-notification-id={notification.id}
                >
                  <div className="notification-card-content">
                    {!notification.read_at && (
                      <span className="notification-unread-dot" aria-label="Chưa đọc" />
                    )}
                    <p className="section-eyebrow">
                      {isInvitation
                        ? 'LỜI MỜI THAM GIA NHÓM'
                        : isProjectInvitation
                          ? 'LỜI MỜI DỰ ÁN'
                        : isTeamProjectInvitation
                          ? 'LỜI MỜI TEAM THAM GIA DỰ ÁN'
                        : isTaskNotification(notification.type)
                          ? 'CÔNG VIỆC'
                          : 'HOẠT ĐỘNG'}
                    </p>
                    <h2>{notification.title}</h2>
                    {isInvitation && notification.invitation_id ? (
                      <>
                        <p>
                          {notification.inviter_name} đã mời bạn tham gia{' '}
                          {notification.group_name} với vai trò {roleLabel}.
                        </p>
                        <small>
                          Gửi lúc {formatDate(notification.created_at)}
                          {notification.invitation_expires_at &&
                            ` · Hết hạn ${formatDate(notification.invitation_expires_at)}`}
                        </small>
                        {!invitationPending && (
                          <span className={`notification-status notification-status--${notification.invitation_status?.toLowerCase()}`}>
                            {notification.invitation_status === 'ACCEPTED'
                              ? 'Đã chấp nhận'
                              : notification.invitation_status === 'DECLINED'
                                ? 'Đã từ chối'
                                : notification.invitation_status === 'REVOKED'
                                  ? 'Đã thu hồi'
                                  : notification.invitation_status === 'EXPIRED'
                                    ? 'Đã hết hạn'
                                    : 'Không còn khả dụng'}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <p>{notification.body || 'Bạn có một cập nhật mới.'}</p>
                        <small>{formatDate(notification.created_at)}</small>
                      </>
                    )}
                  </div>
                  {invitationPending && notification.invitation_id && notification.group_id ? (
                    renderInvitationActions({
                      id: notification.invitation_id,
                      group_id: notification.group_id,
                      group_name: notification.group_name ?? 'nhóm',
                    })
                  ) : notification.invitation_status === 'ACCEPTED' &&
                    notification.group_id ? (
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      onClick={() => {
                        const groupId = notification.group_id
                        if (groupId) onOpenGroup(groupId)
                      }}
                    >
                      Mở nhóm
                    </button>
                  ) : isTeamProjectInvitation && notification.group_id ? (
                    <button
                      type="button"
                      className="button button--primary button--small"
                      onClick={() => onOpenGroup(notification.group_id as string)}
                    >
                      Xem lời mời Team
                    </button>
                  ) : isProjectInvitation ? (
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      onClick={onOpenProjects}
                    >
                      Mở dự án
                    </button>
                  ) : null}
                </article>
              )
            })}
          </div>
        )}
      </div>
    </main>
  )
}
