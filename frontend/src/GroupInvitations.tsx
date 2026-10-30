import { useEffect, useState } from 'react'

interface GroupInvitation {
  id: string
  group_id: string
  group_name: string
  inviter_name: string
  email: string
  role: 'admin' | 'member'
  created_at: string
  expires_at: string
}

interface GroupInvitationsProps {
  email: string
  onCountChange: (count: number) => void
  onOpenGroup: (groupId: string) => void
}

function formatInvitationDate(value: string) {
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

export default function GroupInvitations({
  email,
  onCountChange,
  onOpenGroup,
}: GroupInvitationsProps) {
  const token = new URLSearchParams(window.location.search).get('token')
  const [invitations, setInvitations] = useState<GroupInvitation[]>([])
  const [linkInvitation, setLinkInvitation] = useState<GroupInvitation | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [statusMessage, setStatusMessage] = useState('')
  const [success, setSuccess] = useState<{ groupId: string; groupName: string } | null>(null)
  const [busyInvitationId, setBusyInvitationId] = useState('')

  useEffect(() => {
    let active = true
    async function loadInvitations() {
      setLoading(true)
      setError('')
      try {
        const [listResponse, linkResponse] = await Promise.all([
          fetch('/api/groups/invitations/received', { credentials: 'include' }),
          token
            ? fetch(`/api/groups/invitations/${encodeURIComponent(token)}`, { credentials: 'include' })
            : Promise.resolve(null),
        ])
        if (!listResponse.ok) {
          throw new Error(await readApiError(listResponse, 'Không thể tải lời mời nhóm.'))
        }
        const listResult: { invitations: GroupInvitation[] } = await listResponse.json()
        if (!active) return
        setInvitations(listResult.invitations)
        onCountChange(listResult.invitations.length)

        if (linkResponse) {
          if (!linkResponse.ok) {
            throw new Error(await readApiError(linkResponse, 'Liên kết lời mời không còn hiệu lực.'))
          }
          const linkResult: { invitation: GroupInvitation } = await linkResponse.json()
          if (active) setLinkInvitation(linkResult.invitation)
        }
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : 'Không thể tải lời mời nhóm.')
        }
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadInvitations()
    return () => {
      active = false
    }
  }, [onCountChange, token])

  async function refreshInvitations() {
    const response = await fetch('/api/groups/invitations/received', { credentials: 'include' })
    if (!response.ok) {
      throw new Error(await readApiError(response, 'Không thể làm mới lời mời.'))
    }
    const result: { invitations: GroupInvitation[] } = await response.json()
    setInvitations(result.invitations)
    onCountChange(result.invitations.length)
  }

  async function respond(invitation: GroupInvitation, action: 'accept' | 'decline') {
    setBusyInvitationId(invitation.id)
    setError('')
    try {
      const requestToken = token && linkInvitation?.id === invitation.id ? token : invitation.id
      const response = await fetch(
        action === 'accept'
          ? `/api/groups/invitations/${encodeURIComponent(requestToken)}/accept`
          : `/api/groups/invitations/${encodeURIComponent(invitation.id)}/decline`,
        {
          method: 'POST',
          credentials: 'include',
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, action === 'accept' ? 'Không thể chấp nhận lời mời.' : 'Không thể từ chối lời mời.'))
      }
      if (action === 'accept') {
        setSuccess({ groupId: invitation.group_id, groupName: invitation.group_name })
        setStatusMessage('')
        setLinkInvitation(null)
        if (token) {
          window.history.replaceState({}, '', '/')
        }
      } else {
        setLinkInvitation((current) => current?.id === invitation.id ? null : current)
        setStatusMessage(`Đã từ chối lời mời tham gia nhóm ${invitation.group_name}.`)
      }
      await refreshInvitations()
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Không thể xử lý lời mời.')
    } finally {
      setBusyInvitationId('')
    }
  }

  const visibleInvitations = linkInvitation && !invitations.some((item) => item.id === linkInvitation.id)
    ? [linkInvitation, ...invitations]
    : invitations

  return (
    <main className="tasks-main">
      <header className="tasks-topbar">
        <div className="breadcrumbs">
          <span>TaskFlow</span><span>›</span><strong>Lời mời tham gia nhóm</strong>
        </div>
      </header>
      <div className="tasks-content">
        <div className="page-heading">
          <div>
            <p className="section-eyebrow">NHÓM</p>
            <h1>Lời mời tham gia nhóm</h1>
            <p className="page-description">Xem lời mời được gửi đến email tài khoản của bạn và chọn chấp nhận hoặc từ chối.</p>
          </div>
        </div>

        {error && <p className="field-error" role="alert">{error}</p>}
        {statusMessage && <p className="invitation-status-message" role="status">{statusMessage}</p>}
        {success && (
          <section className="content-card invitation-success" role="status">
            <h2>Đã tham gia nhóm {success.groupName}</h2>
            <p>Nhóm đã được thêm vào danh sách nhóm của bạn.</p>
            <button type="button" className="button button--primary" onClick={() => onOpenGroup(success.groupId)}>
              Mở nhóm
            </button>
          </section>
        )}

        {loading ? (
          <div className="group-empty-state"><p>Đang tải lời mời…</p></div>
        ) : visibleInvitations.length === 0 ? (
          <div className="group-empty-state">
            <h2>Không có lời mời đang chờ</h2>
            <p>Các lời mời được gửi đến {email} sẽ xuất hiện tại đây.</p>
          </div>
        ) : (
          <div className="invitation-list">
            {visibleInvitations.map((invitation) => (
              <article className="content-card invitation-card" key={invitation.id}>
                <div>
                  <p className="section-eyebrow">LỜI MỜI NHÓM</p>
                  <h2>{invitation.group_name}</h2>
                  <p className="page-description">Được mời bởi {invitation.inviter_name} với vai trò {invitation.role === 'admin' ? 'Quản trị viên' : 'Thành viên'}.</p>
                  <div className="group-card-meta">
                    <span>Gửi lúc {formatInvitationDate(invitation.created_at)}</span>
                    <span>Hết hạn {formatInvitationDate(invitation.expires_at)}</span>
                  </div>
                </div>
                <div className="group-action-list">
                  <button
                    type="button"
                    className="button button--primary"
                    disabled={busyInvitationId === invitation.id}
                    onClick={() => void respond(invitation, 'accept')}
                  >
                    {busyInvitationId === invitation.id ? 'Đang xử lý…' : 'Chấp nhận'}
                  </button>
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={busyInvitationId === invitation.id}
                    onClick={() => void respond(invitation, 'decline')}
                  >
                    Từ chối
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  )
}
