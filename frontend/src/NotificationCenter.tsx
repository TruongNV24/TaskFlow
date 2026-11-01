import { useCallback, useEffect, useMemo, useState } from 'react'

type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'REVOKED' | 'EXPIRED'
type NotificationFilter = 'all' | 'unread' | 'invitations' | 'tasks'

interface NotificationItem {
  id: string
  type: string
  group_id: string | null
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
  onUnreadCountChange: (count: number) => void
  onOpenGroup: (groupId: string) => void
  onOpenNavigation: () => void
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
  onUnreadCountChange,
  onOpenGroup,
  onOpenNavigation,
}: NotificationCenterProps) {
  const [notifications, setNotifications] = useState<NotificationItem[]>([])
  const [linkInvitation, setLinkInvitation] = useState<LinkInvitation | null>(null)
  const [filter, setFilter] = useState<NotificationFilter>('all')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [busyId, setBusyId] = useState('')
  const [acceptedGroup, setAcceptedGroup] = useState<{ id: string; name: string } | null>(null)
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

  const visibleNotifications = useMemo(
    () =>
      notifications.filter((notification) => {
        if (filter === 'unread') return !notification.read_at
        if (filter === 'invitations') return notification.type === 'GROUP_INVITATION'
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

  async function markAsRead(notificationId: string) {
    setBusyId(notificationId)
    setError('')
    try {
      const response = await fetch(
        `/api/notifications/${encodeURIComponent(notificationId)}/read`,
        { method: 'PATCH', credentials: 'include' },
      )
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
      <header className="tasks-topbar">
        <button
          className="icon-button mobile-menu-button"
          type="button"
          aria-label="Mở menu điều hướng"
          onClick={onOpenNavigation}
        >
          <span aria-hidden="true">☰</span>
        </button>
        <div className="breadcrumbs">
          <span>TaskFlow</span><span>›</span><strong>Thông báo</strong>
        </div>
      </header>
      <div className="tasks-content">
        <div className="page-heading notification-heading">
          <div>
            <p className="section-eyebrow">CẬP NHẬT</p>
            <h1>Thông báo</h1>
            <p className="page-description">
              Theo dõi lời mời và các hoạt động liên quan đến bạn.
            </p>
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
                >
                  <div className="notification-card-content">
                    <p className="section-eyebrow">
                      {isInvitation
                        ? 'LỜI MỜI THAM GIA NHÓM'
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
                  ) : !notification.read_at ? (
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      disabled={busyId === notification.id}
                      onClick={() => void markAsRead(notification.id)}
                    >
                      Đánh dấu đã đọc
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
