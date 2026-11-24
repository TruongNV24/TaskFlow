import { useCallback, useEffect, useRef, useState } from 'react'
import TeamTaskInbox from './TeamTaskInbox.js'

interface TeamOption {
  id: string
  name: string
  role: 'owner' | 'admin' | 'member'
}

interface SearchableTeam {
  id: string
  name: string
  description?: string | null
  owner_name?: string | null
  member_count?: number
}

interface ProjectMemberOption {
  id: string
  email: string
  display_name: string
}

interface TaskSummary {
  id: string
  title: string
  parent_task_id: string | null
  assignees: Array<{
    id: string
    email: string
    display_name: string
    status: 'assigned' | 'in_progress' | 'completed' | 'blocked' | 'unassigned'
    team_id: string | null
    assignment_kind: 'direct' | 'team'
  }>
}

interface ProjectTeam {
  project_id: string
  team_id: string
  team_name: string
  responsibility: string | null
  project_team_leader_user_id: string | null
  project_team_leader_name: string | null
  project_team_leader_email: string | null
  joined_at: string
  left_at: string | null
}

interface ProjectTeamMember {
  project_id: string
  team_id: string
  user_id: string
  display_name: string
  email: string
  joined_at: string
  left_at: string | null
}

interface TeamRosterMember {
  user_id: string
  display_name: string
  email: string
  joined_at: string | null
  left_at: string | null
  participation_status: 'active' | 'left' | 'not_joined'
}

interface SentInvitation {
  id: string
  teamId: string
  teamName: string
  status: string
  expiresAt: string
}

interface ApiError {
  message?: string
}

async function readApiError(response: Response, fallback: string) {
  const result = (await response.json().catch(() => ({}))) as ApiError
  return typeof result.message === 'string' ? result.message : fallback
}

function invitationStatusLabel(status: string) {
  return {
    PENDING: 'Đang chờ',
    ACCEPTED: 'Đã chấp nhận',
    REJECTED: 'Đã từ chối',
    CANCELLED: 'Đã hủy',
  }[status] ?? status
}

export default function ProjectTeams({
  groupId,
  projectId,
  userId,
  teams: teamOptions,
  projectMembers,
  projectTasks,
  canManageProject,
  onRefreshTasks,
}: {
  groupId: string
  projectId: string
  userId: string
  teams: TeamOption[]
  projectMembers: ProjectMemberOption[]
  projectTasks: TaskSummary[]
  canManageProject: boolean
  onRefreshTasks: () => Promise<void>
}) {
  const [teams, setTeams] = useState<ProjectTeam[]>([])
  const [selectedTeamId, setSelectedTeamId] = useState('')
  const [teamMembers, setTeamMembers] = useState<ProjectTeamMember[]>([])
  const [teamRoster, setTeamRoster] = useState<TeamRosterMember[]>([])
  const [loading, setLoading] = useState(true)
  const [teamLoading, setTeamLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showAddMembers, setShowAddMembers] = useState(false)
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([])
  const [newLeaderId, setNewLeaderId] = useState('')
  const [replacementLeaderId, setReplacementLeaderId] = useState('')
  const [sentInvitations, setSentInvitations] = useState<SentInvitation[]>([])
  const [externalSearch, setExternalSearch] = useState('')
  const [externalTeams, setExternalTeams] = useState<SearchableTeam[]>([])
  const [searchingTeams, setSearchingTeams] = useState(false)
  const [teamName, setTeamName] = useState('')
  const [teamDescription, setTeamDescription] = useState('')
  const [teamResponsibility, setTeamResponsibility] = useState('')
  const [initialTeamMemberIds, setInitialTeamMemberIds] = useState<string[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const addMembersDialogRef = useRef<HTMLDialogElement>(null)

  const selectedTeam = teams.find((team) => team.team_id === selectedTeamId) ?? null
  const selectedTeamOption = teamOptions.find((team) => team.id === selectedTeamId)
  const isTeamLeader = selectedTeamOption?.role === 'owner'
  const isProjectTeamLeader =
    selectedTeam?.project_team_leader_user_id === userId
  const availableMembers = teamRoster.filter((member) => member.participation_status !== 'active')

  useEffect(() => {
    const dialog = addMembersDialogRef.current
    if (!dialog) return
    if (showAddMembers && !dialog.open) dialog.showModal()
    if (!showAddMembers && dialog.open) dialog.close()
  }, [showAddMembers])

  const loadTeam = useCallback(async (teamId: string) => {
    setTeamLoading(true)
    setError('')
    try {
      const [teamResponse, membersResponse] = await Promise.all([
        fetch(`/api/groups/${groupId}/projects/${projectId}/teams/${teamId}`, {
          credentials: 'include',
        }),
        fetch(`/api/groups/${groupId}/projects/${projectId}/teams/${teamId}/members`, {
          credentials: 'include',
        }),
      ])
      if (!teamResponse.ok) {
        throw new Error(await readApiError(teamResponse, 'Không thể tải Project Team.'))
      }
      if (!membersResponse.ok) {
        throw new Error(await readApiError(membersResponse, 'Không thể tải thành viên Project Team.'))
      }
      const teamResult: { team: ProjectTeam } = await teamResponse.json()
      const membersResult: {
        members: ProjectTeamMember[]
        teamRoster?: TeamRosterMember[]
      } = await membersResponse.json()
      setTeams((current) => current.map((team) =>
        team.team_id === teamId ? teamResult.team : team,
      ))
      setTeamMembers(membersResult.members.filter((member) => member.left_at === null))
      setTeamRoster(membersResult.teamRoster ?? [])
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Không thể tải Project Team.')
    } finally {
      setTeamLoading(false)
    }
  }, [groupId, projectId])

  useEffect(() => {
    const term = externalSearch.trim()
    if (term.length < 1) {
      setExternalTeams([])
      setSearchingTeams(false)
      return
    }
    const timeout = window.setTimeout(async () => {
      setError('')
      setSearchingTeams(true)
      try {
        const response = await fetch(
          `/api/projects/${projectId}/teams/available?search=${encodeURIComponent(term)}`,
          { credentials: 'include' },
        )
        if (!response.ok) throw new Error(await readApiError(response, 'Không thể tìm Team.'))
        const result: { teams: SearchableTeam[] } = await response.json()
        setExternalTeams(result.teams)
      } catch (searchError) {
        setError(searchError instanceof Error ? searchError.message : 'Không thể tìm Team.')
      } finally {
        setSearchingTeams(false)
      }
    }, 350)
    return () => window.clearTimeout(timeout)
  }, [externalSearch, projectId])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const [response, invitationsResponse] = await Promise.all([
          fetch(
            `/api/groups/${groupId}/projects/${projectId}/teams`,
            { credentials: 'include' },
          ),
          canManageProject
            ? fetch(`/api/groups/${groupId}/projects/${projectId}/team-invitations`, {
                credentials: 'include',
              })
            : Promise.resolve(null),
        ])
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tải danh sách Project Team.'))
        }
        const result: { teams: ProjectTeam[] } = await response.json()
        if (invitationsResponse && !invitationsResponse.ok) {
          throw new Error(await readApiError(invitationsResponse, 'Không thể tải trạng thái lời mời Team.'))
        }
        const invitationResult: {
          invitations: Array<{
            id: string
            team_id: string
            team_name: string
            status: string
            expires_at: string
          }>
        } | null = invitationsResponse ? await invitationsResponse.json() : null
        if (active) {
          setTeams(result.teams)
          setSentInvitations((invitationResult?.invitations ?? []).map((invitation) => ({
            id: invitation.id,
            teamId: invitation.team_id,
            teamName: invitation.team_name,
            status: invitation.status,
            expiresAt: invitation.expires_at,
          })))
          setError('')
        }
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : 'Không thể tải danh sách Project Team.')
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [canManageProject, groupId, projectId])

  function selectTeam(teamId: string) {
    if (teamId === selectedTeamId) return
    setTeamMembers([])
    setTeamRoster([])
    setReplacementLeaderId('')
    setSelectedTeamId(teamId)
    if (teamId) void loadTeam(teamId)
  }

  async function sendInvitationToTeam(team: { id: string; name: string }) {
    if (saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/team-invitations`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId: team.id }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể gửi lời mời Team.'))
      }
      const result: { invitation: { id: string; status: string; expires_at: string } } =
        await response.json()
      setSentInvitations((current) => [
        {
          id: result.invitation.id,
          teamId: team.id,
          teamName: team.name,
          status: result.invitation.status,
          expiresAt: result.invitation.expires_at,
        },
        ...current,
      ])
      setExternalTeams((current) => current.filter((item) => item.id !== team.id))
      setNotice(`Đã gửi lời mời đến Team ${team.name}.`)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể gửi lời mời Team.')
    } finally {
      setSaving(false)
    }
  }

  async function searchExternalTeams(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await performExternalSearch()
  }

  async function performExternalSearch() {
    const term = externalSearch.trim()
    if (term.length < 1) {
      setExternalTeams([])
      return
    }
    setError('')
    try {
      const response = await fetch(
        `/api/projects/${projectId}/teams/available?search=${encodeURIComponent(term)}`,
        { credentials: 'include' },
      )
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể tìm Team.'))
      const result: { teams: SearchableTeam[] } = await response.json()
      setExternalTeams(result.teams)
      if (result.teams.length === 0) setNotice('Không tìm thấy Team phù hợp.')
    } catch (searchError) {
      setError(searchError instanceof Error ? searchError.message : 'Không thể tìm Team.')
    }
  }

  async function createTeamInProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!teamName.trim() || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/projects/${projectId}/teams`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: teamName.trim(),
          description: teamDescription.trim() || null,
          responsibility: teamResponsibility.trim() || null,
          memberUserIds: initialTeamMemberIds,
        }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể tạo Team trong Project.'))
      const teamsResponse = await fetch(`/api/groups/${groupId}/projects/${projectId}/teams`, {
        credentials: 'include',
      })
      if (!teamsResponse.ok) throw new Error(await readApiError(teamsResponse, 'Team đã tạo nhưng không thể tải lại danh sách.'))
      const result: { teams: ProjectTeam[] } = await teamsResponse.json()
      setTeams(result.teams)
      setTeamName('')
      setTeamDescription('')
      setTeamResponsibility('')
      setInitialTeamMemberIds([])
      setNotice('Đã tạo Team. Hãy chọn Project Team Member và Project Team Leader riêng trong quản lý Project Team.')
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Không thể tạo Team trong Project.')
    } finally {
      setSaving(false)
    }
  }

  async function cancelInvitation(invitation: SentInvitation) {
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${invitation.teamId}/projects/${projectId}/team-invitations/${invitation.id}/cancel`,
        { method: 'POST', credentials: 'include' },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể hủy lời mời Team.'))
      }
      setSentInvitations((current) => current.map((item) =>
        item.id === invitation.id ? { ...item, status: 'CANCELLED' } : item,
      ))
      setNotice(`Đã hủy lời mời đến Team ${invitation.teamName}.`)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể hủy lời mời Team.')
    } finally {
      setSaving(false)
    }
  }

  async function addMembers(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedTeam || selectedMemberIds.length === 0 || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/teams/${selectedTeam.team_id}/members`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userIds: selectedMemberIds }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể bổ sung thành viên vào Project Team.'))
      }
      setSelectedMemberIds([])
      setShowAddMembers(false)
      await loadTeam(selectedTeam.team_id)
      setNotice('Đã bổ sung thành viên vào Project Team.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể bổ sung thành viên vào Project Team.')
    } finally {
      setSaving(false)
    }
  }

  async function removeMember(member: ProjectTeamMember, replacementUserId?: string) {
    if (!selectedTeam || saving) return
    if (!window.confirm(`Loại ${member.display_name || member.email} khỏi Project Team?`)) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/teams/${selectedTeam.team_id}/members/${member.user_id}`,
        {
          method: 'DELETE',
          credentials: 'include',
          ...(replacementUserId
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ replacementUserId }),
              }
            : {}),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể loại thành viên Project Team.'))
      }
      await loadTeam(selectedTeam.team_id)
      setNotice('Đã kết thúc membership của thành viên.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể loại thành viên Project Team.')
    } finally {
      setSaving(false)
    }
  }

  async function appointLeader() {
    if (!selectedTeam || !newLeaderId || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/teams/${selectedTeam.team_id}/leader`,
        {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: newLeaderId }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể bổ nhiệm Project Team Leader.'))
      }
      setNewLeaderId('')
      await loadTeam(selectedTeam.team_id)
      setNotice('Đã cập nhật Project Team Leader.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể bổ nhiệm Project Team Leader.')
    } finally {
      setSaving(false)
    }
  }

  const manageableTeam = canManageProject || isTeamLeader || isProjectTeamLeader

  return (
    <div className="project-team-workspace">
      {canManageProject && (
        <section className="content-card project-team-section">
          <h3>Tạo Team trong Project</h3>
          <form className="project-team-toolbar" onSubmit={(event) => void createTeamInProject(event)}>
            <input
              required
              maxLength={100}
              aria-label="Tên Team mới trong Project"
              placeholder="Tên Team"
              value={teamName}
              onChange={(event) => setTeamName(event.target.value)}
            />
            <input
              maxLength={2000}
              aria-label="Mô tả Team"
              placeholder="Mô tả Team (không bắt buộc)"
              value={teamDescription}
              onChange={(event) => setTeamDescription(event.target.value)}
            />
            <input
              maxLength={2000}
              aria-label="Trách nhiệm Team trong Project"
              placeholder="Trách nhiệm trong Project (không bắt buộc)"
              value={teamResponsibility}
              onChange={(event) => setTeamResponsibility(event.target.value)}
            />
            <label className="project-team-member-picker">
              <span>Thành viên Team ban đầu (không tự cấp quyền Project)</span>
              <select
                multiple
                aria-label="Chọn thành viên Project để thêm vào Team mới"
                value={initialTeamMemberIds}
                onChange={(event) => setInitialTeamMemberIds(
                  Array.from(event.currentTarget.selectedOptions, (option) => option.value),
                )}
              >
                {projectMembers.filter((member) => member.id !== userId).map((member) => (
                  <option key={member.id} value={member.id}>{member.display_name || member.email} · {member.email}</option>
                ))}
              </select>
            </label>
            <button type="submit" className="button button--primary" disabled={saving || !teamName.trim()}>
              {saving ? 'Đang tạo…' : 'Tạo Team'}
            </button>
          </form>
          <h3>Thêm Team đã tồn tại</h3>
          <form className="project-team-toolbar" onSubmit={(event) => void searchExternalTeams(event)}>
            <input
              type="search"
              aria-label="Tìm Team bên ngoài"
              placeholder="Tìm Team theo tên…"
              value={externalSearch}
              onChange={(event) => setExternalSearch(event.target.value)}
            />
            <button type="submit" className="button button--secondary" disabled={saving}>Tìm Team</button>
          </form>
          {searchingTeams && <p className="empty-state-copy">Đang tìm Team…</p>}
          {externalTeams.length > 0 && (
            <ul className="group-list compact-list">
              {externalTeams.map((team) => (
                <li key={team.id} className="group-list-item">
                  <div>
                    <strong>{team.name}</strong>
                    <small>
                      {team.owner_name ? `Chủ quản: ${team.owner_name}` : 'Team bên ngoài'}
                      {typeof team.member_count === 'number' ? ` · ${team.member_count} thành viên` : ''}
                    </small>
                    {team.description && <small>{team.description}</small>}
                  </div>
                  <button
                    type="button"
                    className="button button--primary button--small"
                    disabled={saving}
                    onClick={() => void sendInvitationToTeam(team)}
                  >Mời tham gia</button>
                </li>
              ))}
            </ul>
          )}
          {sentInvitations.length > 0 && (
            <ul className="group-list compact-list">
              {sentInvitations.map((invitation) => (
                <li key={invitation.id} className="group-list-item">
                  <div>
                    <strong>{invitation.teamName}</strong>
                    <small>Hết hạn {new Date(invitation.expiresAt).toLocaleString('vi-VN')}</small>
                  </div>
                  <div className="group-action-list">
                    <span className="pill">{invitationStatusLabel(invitation.status)}</span>
                    {invitation.status === 'PENDING' && (
                      <button
                        type="button"
                        className="button button--secondary button--small"
                        disabled={saving}
                        onClick={() => void cancelInvitation(invitation)}
                      >
                        Hủy lời mời
                      </button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="content-card project-team-section">
        <div className="project-team-heading">
          <div>
            <h3>Team đang tham gia Project</h3>
            <p className="empty-state-copy">Team Leader và Project Team Leader là hai vai trò độc lập.</p>
          </div>
          {teams.length > 0 && (
            <select
              aria-label="Chọn Project Team"
              value={selectedTeamId}
              onChange={(event) => selectTeam(event.target.value)}
            >
              <option value="">Chọn Team để xem chi tiết</option>
              {teams.map((team) => (
                <option key={team.team_id} value={team.team_id}>{team.team_name}</option>
              ))}
            </select>
          )}
        </div>
        {loading && <p className="info-message">Đang tải Project Team…</p>}
        {!loading && teams.length === 0 && (
          <p className="empty-state-copy">Chưa có Team nào tham gia Project.</p>
        )}
        {teams.length > 0 && (
          <ul className="group-list compact-list">
            {teams.map((team) => (
              <li key={team.team_id} className="group-list-item">
                <div>
                  <strong>{team.team_name}</strong>
                  <small>{team.responsibility || 'Chưa thiết lập phạm vi trách nhiệm'}</small>
                  <small>
                    Project Team Leader:{' '}
                    {team.project_team_leader_user_id
                      ? projectMembers.find((member) => member.id === team.project_team_leader_user_id)?.display_name
                        ?? 'Đã bổ nhiệm'
                      : 'Chưa bổ nhiệm'}
                  </small>
                </div>
                <div className="group-action-list">
                  {teamOptions.find((option) => option.id === team.team_id)?.role === 'owner' && (
                    <span className="pill">Bạn là Team Leader</span>
                  )}
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    aria-pressed={selectedTeamId === team.team_id}
                    onClick={() => selectTeam(team.team_id)}
                  >
                    {selectedTeamId === team.team_id ? 'Đang xem' : 'Chi tiết'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {selectedTeam && (
        <section className="content-card project-team-section">
          <div className="project-team-heading">
            <div>
              <h3>{selectedTeam.team_name}</h3>
              <p className="empty-state-copy">
                {isTeamLeader && 'Bạn là Team Leader. '}
                {isProjectTeamLeader && 'Bạn là Project Team Leader trong Project này.'}
                {!isTeamLeader && !isProjectTeamLeader && 'Chi tiết thành viên Project Team.'}
              </p>
            </div>
            {canManageProject && teamMembers.length > 0 && (
              <div className="project-team-toolbar">
                <select
                  aria-label="Chọn Project Team Leader"
                  value={newLeaderId}
                  onChange={(event) => setNewLeaderId(event.target.value)}
                >
                  <option value="">Bổ nhiệm hoặc thay Project Team Leader</option>
                  {teamMembers.map((member) => (
                    <option key={member.user_id} value={member.user_id}>
                      {member.display_name || member.email}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={!newLeaderId || saving}
                  onClick={() => void appointLeader()}
                >
                  Bổ nhiệm
                </button>
              </div>
            )}
          </div>
          {teamLoading && <p className="info-message">Đang tải chi tiết Team…</p>}
          {!teamLoading && isTeamLeader && (
            <section aria-labelledby="project-team-not-participating-title">
              <div className="project-team-heading">
                <h3 id="project-team-not-participating-title">Thành viên Team chưa tham gia Project</h3>
                <button
                  type="button"
                  className="button button--primary"
                  disabled={saving || availableMembers.length === 0}
                  onClick={() => {
                    setSelectedMemberIds([])
                    setShowAddMembers(true)
                  }}
                >
                  + Thêm thành viên
                </button>
              </div>
              {availableMembers.length === 0 ? (
                <p className="empty-state-copy">Tất cả thành viên Team đang hoạt động đã tham gia Project.</p>
              ) : (
                <ul className="group-list compact-list">
                  {availableMembers.map((member) => (
                    <li key={member.user_id} className="group-list-item">
                      <div>
                        <strong>{member.display_name || member.email}</strong>
                        <small>{member.email}</small>
                      </div>
                      <span className="pill">
                        {member.participation_status === 'left'
                          ? 'Đã rời Project trước đó'
                          : 'Chưa từng tham gia'}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {!teamLoading && teamMembers.length === 0 && (
            <p className="empty-state-copy">Chưa có thành viên nào tham gia Project Team.</p>
          )}
          {!teamLoading && teamMembers.length > 0 && (
            <ul className="group-list compact-list">
              {teamMembers.map((member) => {
                const isLeader = selectedTeam.project_team_leader_user_id === member.user_id
                return (
                  <li key={member.user_id} className="group-list-item">
                    <div>
                      <strong>{member.display_name || member.email}</strong>
                      <small>
                        {member.email} · Project Team Member · Tham gia {new Date(member.joined_at).toLocaleDateString('vi-VN')}
                      </small>
                    </div>
                    <div className="group-action-list">
                      {isLeader && <span className="pill pill--role">Project Team Leader</span>}
                      {manageableTeam && (
                        isLeader ? (
                          <div className="project-team-toolbar">
                            <select
                              aria-label={`Project Team Leader thay thế cho ${member.display_name || member.email}`}
                              value={replacementLeaderId}
                              onChange={(event) => setReplacementLeaderId(event.target.value)}
                            >
                              <option value="">Chọn Project Team Leader thay thế</option>
                              {teamMembers
                                .filter((candidate) => candidate.user_id !== member.user_id)
                                .map((candidate) => (
                                  <option key={candidate.user_id} value={candidate.user_id}>
                                    {candidate.display_name || candidate.email}
                                  </option>
                                ))}
                            </select>
                            <button
                              type="button"
                              className="button button--secondary button--small"
                              disabled={saving || !replacementLeaderId}
                              onClick={() => void removeMember(member, replacementLeaderId)}
                            >
                              Thay Leader và loại
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="button button--secondary button--small"
                            disabled={saving}
                            onClick={() => void removeMember(member)}
                          >
                            Loại
                          </button>
                        )
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          <dialog
            ref={addMembersDialogRef}
            className="task-dialog"
            aria-labelledby="add-project-team-members-title"
            onCancel={(event) => {
              event.preventDefault()
              setShowAddMembers(false)
            }}
          >
            <form className="task-form" onSubmit={(event) => void addMembers(event)}>
              <div className="dialog-heading">
                <div>
                  <p className="section-eyebrow">PROJECT TEAM</p>
                  <h2 id="add-project-team-members-title">Bổ sung thành viên</h2>
                </div>
                <button
                  className="icon-button"
                  type="button"
                  onClick={() => setShowAddMembers(false)}
                  aria-label="Đóng"
                >
                  ×
                </button>
              </div>
              {availableMembers.length === 0 ? (
                <p className="empty-state-copy">Không còn thành viên nào để bổ sung.</p>
              ) : (
                <fieldset className="project-team-member-picker">
                  <legend>Chọn thành viên còn thiếu của Team</legend>
                  <div className="project-team-member-list">
                    {availableMembers.map((member) => (
                      <label key={member.user_id} className="project-team-member-option">
                        <input
                          type="checkbox"
                          checked={selectedMemberIds.includes(member.user_id)}
                          onChange={(event) => setSelectedMemberIds((current) =>
                            event.target.checked
                              ? [...current, member.user_id]
                              : current.filter((id) => id !== member.user_id),
                          )}
                        />
                        <span className="project-team-member-avatar" aria-hidden="true">
                          {(member.display_name || member.email).slice(0, 1).toUpperCase()}
                        </span>
                        <span className="project-team-member-info">
                          <strong>{member.display_name || member.email}</strong>
                          <small>{member.email}</small>
                          <small>
                            {member.participation_status === 'left'
                              ? 'Đã rời Project trước đó'
                              : 'Chưa từng tham gia Project'}
                          </small>
                        </span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {error && <p className="field-error" role="alert">{error}</p>}
              <div className="dialog-actions">
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={saving}
                  onClick={() => setShowAddMembers(false)}
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={saving || selectedMemberIds.length === 0}
                >
                  {saving ? 'Đang bổ sung…' : 'Xác nhận bổ sung'}
                </button>
              </div>
            </form>
          </dialog>
          {(canManageProject || isProjectTeamLeader) && (
            <TeamTaskInbox
              teamId={selectedTeam.team_id}
              projectId={projectId}
              isProjectTeamLeader={isProjectTeamLeader}
              tasks={projectTasks}
              onRefreshTasks={onRefreshTasks}
            />
          )}
        </section>
      )}

      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="form-message form-message--success" role="status">{notice}</p>}
    </div>
  )
}
