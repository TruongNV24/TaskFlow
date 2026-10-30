import { useEffect, useMemo, useState } from 'react'

interface User {
  id: string
  email: string
  displayName: string
}

interface GroupSummary {
  id: string
  name: string
  description: string | null
  role: 'owner' | 'admin' | 'member'
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface GroupDetail extends GroupSummary {
  created_by_user_id: string
}

interface GroupMember {
  id: string
  email: string
  display_name: string
  role: 'owner' | 'admin' | 'member'
  joined_at: string
}

interface GroupInvitation {
  id: string
  email: string
  role: 'owner' | 'admin' | 'member'
  created_at: string
  expires_at: string
  accepted_at: string | null
  revoked_at: string | null
}

interface GroupProject {
  id: string
  name: string
  description: string | null
  created_by_user_id: string
  created_at: string
  updated_at: string
  archived_at: string | null
}

interface GroupTask {
  id: string
  title: string
  description: string | null
  status: 'todo' | 'in_progress' | 'done' | 'cancelled'
  priority: 'low' | 'medium' | 'high' | 'urgent'
  due_at: string | null
  created_at: string
  group_id: string
}

function readApiError(response: Response, fallback: string) {
  return response.json().then((result: unknown) => {
    if (
      typeof result === 'object' &&
      result !== null &&
      'message' in result &&
      typeof result.message === 'string'
    ) {
      return result.message
    }
    return fallback
  }).catch(() => fallback)
}

function formatDateTime(value: string | null) {
  if (!value) return '—'
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function formatDate(value: string | null) {
  if (!value) return '—'
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(value))
}

function roleLabel(role: GroupSummary['role']) {
  if (role === 'owner') return 'Owner'
  if (role === 'admin') return 'Admin'
  return 'Member'
}

async function fetchGroups(): Promise<GroupSummary[]> {
  const response = await fetch('/api/groups', { credentials: 'include' })
  if (!response.ok) {
    throw new Error(await readApiError(response, 'Không thể tải danh sách nhóm.'))
  }
  const result: { groups: GroupSummary[] } = await response.json()
  return result.groups
}

export default function GroupManagement({
  user,
  onBackToTasks,
}: {
  user: User
  onBackToTasks: () => void
}) {
  const [groups, setGroups] = useState<GroupSummary[]>([])
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null)
  const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null)
  const [members, setMembers] = useState<GroupMember[]>([])
  const [projects, setProjects] = useState<GroupProject[]>([])
  const [invitations, setInvitations] = useState<GroupInvitation[]>([])
  const [groupTasks, setGroupTasks] = useState<GroupTask[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [tab, setTab] = useState<'overview' | 'tasks' | 'projects' | 'members' | 'activity'>('overview')
  const [groupForm, setGroupForm] = useState({ name: '', description: '' })
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'member' as GroupSummary['role'] })
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [savingGroup, setSavingGroup] = useState(false)
  const [sendingInvite, setSendingInvite] = useState(false)
  const [toast, setToast] = useState('')

  const currentRole = groupDetail?.role ?? 'member'
  const canManageGroup = currentRole === 'owner' || currentRole === 'admin'
  const canTransferOwner = currentRole === 'owner'

  async function loadGroups() {
    try {
      const loadedGroups = await fetchGroups()
      setListError('')
      setGroups(loadedGroups)
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Không thể kết nối máy chủ.')
    }
  }

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const loadedGroups = await fetchGroups()
        if (active) {
          setListError('')
          setGroups(loadedGroups)
        }
      } catch (error) {
        if (active) {
          setListError(error instanceof Error ? error.message : 'Không thể kết nối máy chủ.')
        }
      } finally {
        if (active) {
          setListLoading(false)
        }
      }
    })()
    return () => {
      active = false
    }
  }, [])

  async function loadGroupDetail(groupId: string) {
    setDetailLoading(true)
    setDetailError('')
    try {
      const [groupResponse, membersResponse, projectsResponse, invitationsResponse, tasksResponse] = await Promise.all([
        fetch(`/api/groups/${groupId}`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/members`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/projects`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/invitations`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/tasks`, { credentials: 'include' }),
      ])

      const groupResult: { group: GroupDetail } | null = groupResponse.ok ? await groupResponse.json() : null
      const membersResult: { members: GroupMember[] } | null = membersResponse.ok ? await membersResponse.json() : null
      const projectsResult: { projects: GroupProject[] } | null = projectsResponse.ok ? await projectsResponse.json() : null
      const invitationsResult: { invitations: GroupInvitation[] } | null = invitationsResponse.ok ? await invitationsResponse.json() : null
      const tasksResult: { tasks: GroupTask[] } | null = tasksResponse.ok ? await tasksResponse.json() : null

      if (!groupResponse.ok) {
        throw new Error(await readApiError(groupResponse, 'Không thể tải thông tin nhóm.'))
      }

      setGroupDetail(groupResult?.group ?? null)
      setMembers(membersResult?.members ?? [])
      setProjects(projectsResult?.projects ?? [])
      setInvitations(invitationsResult?.invitations ?? [])
      setGroupTasks(tasksResult?.tasks ?? [])
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tải dữ liệu nhóm.')
    } finally {
      setDetailLoading(false)
    }
  }

  async function handleCreateGroup(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = groupForm.name.trim()
    if (!name) {
      setListError('Tên nhóm không được để trống.')
      return
    }

    setCreatingGroup(true)
    setListError('')
    try {
      const response = await fetch('/api/groups', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, description: groupForm.description.trim() || null }),
      })

      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể tạo nhóm mới.'))
      }

      const result: { group: GroupDetail } = await response.json()
      setGroupForm({ name: '', description: '' })
      setSelectedGroupId(result.group.id)
      setToast('Đã tạo nhóm mới.')
      await loadGroups()
      await loadGroupDetail(result.group.id)
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Không thể tạo nhóm mới.')
    } finally {
      setCreatingGroup(false)
    }
  }

  async function handleSaveGroup() {
    if (!groupDetail) return
    const name = groupDetail.name.trim()
    if (!name) {
      setDetailError('Tên nhóm không được để trống.')
      return
    }

    setSavingGroup(true)
    setDetailError('')
    try {
      const response = await fetch(`/api/groups/${groupDetail.id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          description: groupDetail.description?.trim() ?? null,
        }),
      })

      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật nhóm.'))
      }

      const result: { group: GroupDetail } = await response.json()
      setGroupDetail(result.group)
      setGroups((current) => current.map((item) => item.id === result.group.id ? { ...item, name: result.group.name, description: result.group.description } : item))
      setToast('Đã cập nhật thông tin nhóm.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật nhóm.')
    } finally {
      setSavingGroup(false)
    }
  }

  async function handleSendInvitation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!groupDetail) return
    const email = inviteForm.email.trim()
    if (!email || !email.includes('@')) {
      setDetailError('Email mời không hợp lệ.')
      return
    }

    setSendingInvite(true)
    setDetailError('')
    try {
      const response = await fetch(`/api/groups/${groupDetail.id}/invitations`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, role: inviteForm.role }),
      })

      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể tạo lời mời.'))
      }

      const result: { invitation: GroupInvitation; inviteUrl?: string } = await response.json()
      setInviteForm({ email: '', role: 'member' })
      setInvitations((current) => [result.invitation, ...current])
      setToast(result.inviteUrl ? `Lời mời đã được tạo. Link: ${result.inviteUrl}` : 'Lời mời đã được tạo.')
      await loadGroupDetail(groupDetail.id)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tạo lời mời.')
    } finally {
      setSendingInvite(false)
    }
  }

  async function handleMemberRole(member: GroupMember, nextRole: GroupSummary['role']) {
    if (!groupDetail) return
    try {
      const response = await fetch(`/api/groups/${groupDetail.id}/members/${member.id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: nextRole }),
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật vai trò thành viên.'))
      }
      const result: { member: { user_id: string; role: GroupSummary['role'] } } = await response.json()
      setMembers((current) => current.map((item) => item.id === result.member.user_id ? { ...item, role: result.member.role } : item))
      setToast('Vai trò thành viên đã được cập nhật.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật vai trò thành viên.')
    }
  }

  async function handleRemoveMember(member: GroupMember) {
    if (!groupDetail) return
    try {
      const response = await fetch(`/api/groups/${groupDetail.id}/members/${member.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể xóa thành viên.'))
      }
      setMembers((current) => current.filter((item) => item.id !== member.id))
      setToast('Đã xóa thành viên khỏi nhóm.')
      if (member.id === user.id) {
        setSelectedGroupId(null)
        setGroupDetail(null)
      }
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể xóa thành viên.')
    }
  }

  async function handleLeaveGroup() {
    if (!groupDetail) return
    await handleRemoveMember({
      id: user.id,
      email: user.email,
      display_name: user.displayName,
      role: currentRole,
      joined_at: new Date().toISOString(),
    })
  }

  const overviewStats = useMemo(() => ({
    members: members.length,
    projects: projects.length,
    tasks: groupTasks.length,
    invitations: invitations.length,
  }), [members.length, projects.length, groupTasks.length, invitations.length])

  function openGroup(groupId: string) {
    setSelectedGroupId(groupId)
    void loadGroupDetail(groupId)
  }

  function renderMemberTable() {
    if (members.length === 0) return <p className="empty-state-copy">Nhóm chưa có thành viên nào.</p>

    return (
      <div className="group-table-wrap">
        <table className="group-table">
          <thead>
            <tr>
              <th>Thành viên</th>
              <th>Vai trò</th>
              <th>Tham gia</th>
              <th>Hành động</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.id}>
                <td>
                  <div className="member-name-cell">
                    <span className="member-avatar">{member.display_name.trim().slice(0, 1).toUpperCase()}</span>
                    <div>
                      <strong>{member.display_name || member.email}</strong>
                      <small>{member.email}</small>
                    </div>
                  </div>
                </td>
                <td>
                  {canManageGroup && member.id !== user.id ? (
                    <select
                      value={member.role}
                      onChange={(event) => void handleMemberRole(member, event.target.value as GroupSummary['role'])}
                    >
                      <option value="owner">Owner</option>
                      <option value="admin">Admin</option>
                      <option value="member">Member</option>
                    </select>
                  ) : (
                    <span className="pill pill--role">{roleLabel(member.role)}</span>
                  )}
                </td>
                <td>{formatDate(member.joined_at)}</td>
                <td>
                  {canManageGroup && member.id !== user.id && (
                    <button className="button button--secondary button--small" type="button" onClick={() => void handleRemoveMember(member)}>
                      Xóa
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  if (!selectedGroupId || !groupDetail) {
    return (
      <main className="tasks-main">
        <header className="tasks-topbar">
          <div className="breadcrumbs">
            <span>TaskFlow</span>
            <span>›</span>
            <strong>Nhóm</strong>
          </div>
          <div className="topbar-actions">
            <button className="button button--secondary" type="button" onClick={onBackToTasks}>Quay lại Công việc của tôi</button>
          </div>
        </header>

        <div className="tasks-content">
          <div className="page-heading">
            <div>
              <p className="section-eyebrow">QUẢN LÝ NHÓM</p>
              <h1>Nhóm của bạn</h1>
              <p className="page-description">Theo dõi nhóm, quyền truy cập và lời mời từ một nơi.</p>
            </div>
            <button className="button button--primary" type="button" onClick={() => setSelectedGroupId('create')}>
              + Tạo nhóm
            </button>
          </div>

          {selectedGroupId === 'create' && (
            <div className="group-create-card">
              <form onSubmit={(event) => void handleCreateGroup(event)}>
                <label htmlFor="group-name">Tên nhóm</label>
                <input
                  id="group-name"
                  value={groupForm.name}
                  onChange={(event) => setGroupForm((current) => ({ ...current, name: event.target.value }))}
                  maxLength={100}
                  placeholder="Ví dụ: Đội phát triển sản phẩm"
                />
                <label htmlFor="group-description">Mô tả</label>
                <textarea
                  id="group-description"
                  value={groupForm.description}
                  onChange={(event) => setGroupForm((current) => ({ ...current, description: event.target.value }))}
                  rows={4}
                  maxLength={2000}
                  placeholder="Mô tả ngắn về nhóm" 
                />
                <div className="dialog-actions">
                  <button className="button button--secondary" type="button" onClick={() => { setSelectedGroupId(null); setGroupForm({ name: '', description: '' }) }}>Hủy</button>
                  <button className="button button--primary" type="submit" disabled={creatingGroup}>
                    {creatingGroup ? 'Đang tạo…' : 'Tạo nhóm'}
                  </button>
                </div>
              </form>
            </div>
          )}

          {listError && <p className="field-error" role="alert">{listError}</p>}

          {listLoading ? (
            <div className="group-empty-state"><p>Đang tải danh sách nhóm…</p></div>
          ) : groups.length === 0 ? (
            <div className="group-empty-state">
              <h2>Chưa có nhóm nào</h2>
              <p>Bắt đầu bằng cách tạo nhóm mới để cộng tác với đồng đội.</p>
            </div>
          ) : (
            <div className="group-grid">
              {groups.map((group) => (
                <button type="button" key={group.id} className="group-card" onClick={() => openGroup(group.id)}>
                  <div className="group-card-header">
                    <span className="group-badge">{group.name.slice(0, 1).toUpperCase()}</span>
                    <span className="pill pill--role">{roleLabel(group.role)}</span>
                  </div>
                  <h2>{group.name}</h2>
                  <p>{group.description || 'Không có mô tả'}</p>
                  <div className="group-card-meta">
                    <span>Cập nhật {formatDateTime(group.updated_at)}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </main>
    )
  }

  return (
    <main className="tasks-main">
      <header className="tasks-topbar">
        <div className="breadcrumbs">
          <span>TaskFlow</span>
          <span>›</span>
          <button type="button" className="breadcrumb-button" onClick={onBackToTasks}>Công việc của tôi</button>
          <span>›</span>
          <strong>{groupDetail.name}</strong>
        </div>
        <div className="topbar-actions">
          <button className="button button--secondary" type="button" onClick={() => setSelectedGroupId(null)}>
            Quay lại danh sách
          </button>
        </div>
      </header>

      <div className="tasks-content">
        <div className="page-heading">
          <div>
            <p className="section-eyebrow">NHÓM</p>
            <h1>{groupDetail.name}</h1>
            <p className="page-description">{groupDetail.description || 'Chưa có mô tả cho nhóm.'}</p>
          </div>
          {canManageGroup && (
            <button className="button button--primary" type="button" onClick={handleSaveGroup} disabled={savingGroup}>
              {savingGroup ? 'Đang lưu…' : 'Lưu thay đổi'}
            </button>
          )}
        </div>

        {detailError && <p className="field-error" role="alert">{detailError}</p>}
        {detailLoading && <p className="info-message">Đang tải chi tiết nhóm…</p>}

        <div className="group-editor-card">
          <label htmlFor="detail-group-name">Tên nhóm</label>
          <input
            id="detail-group-name"
            value={groupDetail.name}
            onChange={(event) => setGroupDetail((current) => current ? { ...current, name: event.target.value } : current)}
            disabled={!canManageGroup}
          />
          <label htmlFor="detail-group-description">Mô tả</label>
          <textarea
            id="detail-group-description"
            value={groupDetail.description ?? ''}
            onChange={(event) => setGroupDetail((current) => current ? { ...current, description: event.target.value } : current)}
            rows={4}
            disabled={!canManageGroup}
          />
        </div>

        <div className="group-tabs">
          {['overview', 'tasks', 'projects', 'members', 'activity'].map((item) => (
            <button
              key={item}
              type="button"
              className={`group-tab ${tab === item ? 'group-tab--active' : ''}`}
              onClick={() => setTab(item as typeof tab)}
            >
              {item === 'overview' && 'Tổng quan'}
              {item === 'tasks' && 'Công việc chung'}
              {item === 'projects' && 'Dự án'}
              {item === 'members' && 'Thành viên'}
              {item === 'activity' && 'Hoạt động'}
            </button>
          ))}
        </div>

        {tab === 'overview' && (
          <div className="group-dashboard-grid">
            <div className="group-stat-card">
              <span>Thành viên</span>
              <strong>{overviewStats.members}</strong>
            </div>
            <div className="group-stat-card">
              <span>Dự án</span>
              <strong>{overviewStats.projects}</strong>
            </div>
            <div className="group-stat-card">
              <span>Công việc</span>
              <strong>{overviewStats.tasks}</strong>
            </div>
            <div className="group-stat-card">
              <span>Lời mời chờ</span>
              <strong>{overviewStats.invitations}</strong>
            </div>
          </div>
        )}

        {tab === 'tasks' && (
          <div className="content-card">
            {groupTasks.length === 0 ? (
              <p className="empty-state-copy">Chưa có công việc chung nào trong nhóm.</p>
            ) : (
              <ul className="group-list">
                {groupTasks.map((task) => (
                  <li key={task.id} className="group-list-item">
                    <div>
                      <strong>{task.title}</strong>
                      <small>{task.description || 'Không có mô tả'}</small>
                    </div>
                    <span className="pill pill--status">{task.status}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'projects' && (
          <div className="content-card">
            {projects.length === 0 ? (
              <p className="empty-state-copy">Chưa có dự án nào trong nhóm.</p>
            ) : (
              <ul className="group-list">
                {projects.map((project) => (
                  <li key={project.id} className="group-list-item">
                    <div>
                      <strong>{project.name}</strong>
                      <small>{project.description || 'Không có mô tả dự án'}</small>
                    </div>
                    <span className="pill">{formatDate(project.updated_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'members' && (
          <div className="content-card">
            {renderMemberTable()}
          </div>
        )}

        {tab === 'activity' && (
          <div className="content-card">
            <ul className="group-list">
              <li className="group-list-item"><div><strong>Nhóm được tạo</strong><small>{formatDateTime(groupDetail.created_at)}</small></div><span className="pill">Sự kiện</span></li>
              <li className="group-list-item"><div><strong>Thành viên hiện có</strong><small>{members.length} người</small></div><span className="pill">{roleLabel(groupDetail.role)}</span></li>
              <li className="group-list-item"><div><strong>Dự án đang hoạt động</strong><small>{projects.length} dự án</small></div><span className="pill">Theo dõi</span></li>
              <li className="group-list-item"><div><strong>Lời mời đang chờ</strong><small>{invitations.length} lời mời</small></div><span className="pill">Đang mở</span></li>
            </ul>
          </div>
        )}

        {canManageGroup && (
          <div className="group-section-grid">
            <div className="content-card">
              <h3>Quản lý lời mời</h3>
              <form onSubmit={(event) => void handleSendInvitation(event)} className="invite-form">
                <div className="invite-row">
                  <input
                    type="email"
                    placeholder="email@domain.com"
                    value={inviteForm.email}
                    onChange={(event) => setInviteForm((current) => ({ ...current, email: event.target.value }))}
                  />
                  <select
                    value={inviteForm.role}
                    onChange={(event) => setInviteForm((current) => ({ ...current, role: event.target.value as GroupSummary['role'] }))}
                  >
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
                <button className="button button--primary" type="submit" disabled={sendingInvite}>
                  {sendingInvite ? 'Đang gửi…' : 'Gửi lời mời'}
                </button>
              </form>
              {invitations.length === 0 ? (
                <p className="empty-state-copy">Chưa có lời mời nào đang chờ.</p>
              ) : (
                <ul className="group-list compact-list">
                  {invitations.map((invitation) => (
                    <li key={invitation.id} className="group-list-item">
                      <div>
                        <strong>{invitation.email}</strong>
                        <small>{roleLabel(invitation.role)} · Hết hạn {formatDateTime(invitation.expires_at)}</small>
                      </div>
                      <span className="pill">Đang chờ</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="content-card">
              <h3>Thao tác nhóm</h3>
              <div className="group-action-list">
                <button type="button" className="button button--secondary" onClick={handleSaveGroup} disabled={savingGroup}>
                  {savingGroup ? 'Đang lưu…' : 'Cập nhật thông tin'}
                </button>
                {canTransferOwner && (
                  <button type="button" className="button button--secondary" onClick={() => setToast('Chuyển owner cần API bổ sung trên backend.')}>Chuyển quyền Owner</button>
                )}
                <button type="button" className="button button--secondary" onClick={() => void handleLeaveGroup()}>
                  Rời nhóm
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {toast && <div className="task-toast" role="status" aria-live="polite">{toast}</div>}
    </main>
  )
}
