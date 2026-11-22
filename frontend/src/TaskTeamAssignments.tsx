import { useState } from 'react'

export interface ProjectTeamSummary {
  project_id: string
  team_id: string
  team_name: string
  responsibility: string | null
  project_team_leader_user_id: string | null
  joined_at: string
  left_at: string | null
}

interface TeamAssignment {
  id: string
  task_id: string
  project_id: string
  team_id: string
  status: 'PENDING' | 'ACCEPTED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
  assigned_at: string
  accepted_at: string | null
  completed_at: string | null
  cancelled_at: string | null
  released_at: string | null
}

interface TaskAssignee {
  id: string
  email: string
  display_name: string
  status: 'assigned' | 'in_progress' | 'completed' | 'blocked' | 'unassigned'
  team_id: string | null
  assignment_kind: 'direct' | 'team'
}

interface ProjectTeamMember {
  user_id: string
  display_name: string
  email: string
}

interface ApiError {
  message?: string
}

async function readApiError(response: Response, fallback: string) {
  const result = (await response.json().catch(() => ({}))) as ApiError
  return typeof result.message === 'string' ? result.message : fallback
}

const assignmentLabels: Record<TeamAssignment['status'], string> = {
  PENDING: 'Chờ Team tiếp nhận',
  ACCEPTED: 'Đã tiếp nhận',
  IN_PROGRESS: 'Đang thực hiện',
  COMPLETED: 'Hoàn thành',
  CANCELLED: 'Đã hủy',
}

const memberStatusLabels: Record<TaskAssignee['status'], string> = {
  assigned: 'Đã giao',
  in_progress: 'Đang thực hiện',
  completed: 'Hoàn thành',
  blocked: 'Bị chặn',
  unassigned: 'Đã kết thúc',
}

function isActive(assignment: TeamAssignment) {
  return assignment.released_at === null &&
    ['PENDING', 'ACCEPTED', 'IN_PROGRESS'].includes(assignment.status)
}

export default function TaskTeamAssignments({
  groupId,
  projectId,
  taskId,
  taskAssignees,
  projectTeams,
  userId,
  isProjectManager,
  onRefreshTask,
}: {
  groupId: string
  projectId: string
  taskId: string
  taskAssignees: TaskAssignee[]
  projectTeams: ProjectTeamSummary[]
  userId: string
  isProjectManager: boolean
  onRefreshTask: () => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [assignments, setAssignments] = useState<TeamAssignment[]>([])
  const [selectedTeamId, setSelectedTeamId] = useState('')
  const [teamMembers, setTeamMembers] = useState<Record<string, ProjectTeamMember[]>>({})
  const [selectedAssignees, setSelectedAssignees] = useState<Record<string, string[]>>({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const teamById = new Map(projectTeams.map((team) => [team.team_id, team]))
  const activeTeamIds = new Set(
    assignments.filter(isActive).map((assignment) => assignment.team_id),
  )
  const availableTeams = projectTeams.filter((team) =>
    team.project_id === projectId &&
    team.left_at === null &&
    team.project_team_leader_user_id !== null &&
    !activeTeamIds.has(team.team_id),
  )

  async function loadAssignments() {
    setLoading(true)
    setError('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
        { credentials: 'include' },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể tải Team Assignment của Task.'))
      }
      const result: { assignments: TeamAssignment[] } = await response.json()
      setAssignments(result.assignments)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Không thể tải Team Assignment của Task.')
    } finally {
      setLoading(false)
    }
  }

  async function toggleExpanded() {
    const next = !expanded
    setExpanded(next)
    setNotice('')
    if (next) await loadAssignments()
  }

  async function assignTaskToTeam(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || loading) return
    if (!availableTeams.some((team) => team.team_id === selectedTeamId)) {
      setError('Chọn một Project Team đang hoạt động để giao Task.')
      return
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/tasks/${taskId}/team-assignments`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ teamId: selectedTeamId }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể giao Task cho Team.'))
      }
      const result: { assignment: TeamAssignment } = await response.json()
      setAssignments((current) => [result.assignment, ...current])
      setSelectedTeamId('')
      setNotice('Đã giao Task cho Team.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể giao Task cho Team.')
    } finally {
      setSaving(false)
    }
  }

  async function changeAssignment(
    assignment: TeamAssignment,
    action: 'accept' | 'reject' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED',
  ) {
    if (action === 'reject' && !window.confirm('Từ chối nhận Task này cho Team?')) return
    if (action === 'CANCELLED' && !window.confirm('Hủy trách nhiệm của Team đối với Task này?')) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const isStatusChange = ['IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(action)
      const response = await fetch(
        isStatusChange
          ? `/api/groups/${assignment.team_id}/projects/${projectId}/team-task-assignments/${assignment.id}/status`
          : `/api/groups/${assignment.team_id}/projects/${projectId}/team-task-assignments/${assignment.id}/${action}`,
        {
          method: isStatusChange ? 'PATCH' : 'POST',
          credentials: 'include',
          ...(isStatusChange
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ status: action }),
              }
            : {}),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật Team Assignment.'))
      }
      await loadAssignments()
      if (action !== 'reject') await onRefreshTask()
      setNotice(
        action === 'accept' ? 'Team đã tiếp nhận Task.'
          : action === 'reject' ? 'Đã từ chối Team Assignment.'
            : action === 'CANCELLED' ? 'Đã hủy Team Assignment.'
              : 'Đã cập nhật trạng thái Team Assignment.',
      )
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể cập nhật Team Assignment.')
    } finally {
      setSaving(false)
    }
  }

  async function loadMembers(teamId: string) {
    if (teamMembers[teamId]) return
    try {
      const response = await fetch(
        `/api/groups/${groupId}/projects/${projectId}/teams/${teamId}/members`,
        { credentials: 'include' },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể tải Project Team Member.'))
      }
      const result: { members: Array<ProjectTeamMember & { left_at: string | null }> } =
        await response.json()
      setTeamMembers((current) => ({
        ...current,
        [teamId]: result.members.filter((member) => member.left_at === null),
      }))
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Không thể tải Project Team Member.')
    }
  }

  async function assignMembers(assignment: TeamAssignment) {
    const assigneeUserIds = selectedAssignees[assignment.team_id] ?? []
    if (assigneeUserIds.length === 0 || saving) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch(
        `/api/groups/${assignment.team_id}/projects/${projectId}/tasks/${taskId}/team-assignees`,
        {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assigneeUserIds }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể phân công thành viên Project Team.'))
      }
      setSelectedAssignees((current) => ({ ...current, [assignment.team_id]: [] }))
      await onRefreshTask()
      setNotice('Đã phân công thành viên Project Team.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể phân công thành viên Project Team.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="task-team-assignment">
      <button
        type="button"
        className="button button--secondary button--small"
        aria-expanded={expanded}
        onClick={() => void toggleExpanded()}
      >
        {expanded ? 'Ẩn Team Assignment' : 'Team Assignment'}
      </button>
      {expanded && (
        <div className="task-team-assignment-panel">
          {loading && <p className="info-message">Đang tải Team Assignment…</p>}
          {isProjectManager && availableTeams.length > 0 && (
            <form className="project-team-toolbar" onSubmit={(event) => void assignTaskToTeam(event)}>
              <select
                aria-label="Giao Task cho Team"
                value={selectedTeamId}
                onChange={(event) => setSelectedTeamId(event.target.value)}
                required
              >
                <option value="">Chọn Project Team</option>
                {availableTeams.map((team) => (
                  <option key={team.team_id} value={team.team_id}>
                    {team.team_name}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="button button--primary button--small"
                disabled={!availableTeams.some((team) => team.team_id === selectedTeamId) || saving || loading}
              >
                Giao Task cho Team
              </button>
            </form>
          )}
          {isProjectManager && !loading && availableTeams.length === 0 && (
            <p className="empty-state-copy">Không có Team phù hợp để giao Task.</p>
          )}
          {!loading && assignments.length === 0 && (
            <p className="empty-state-copy">Task chưa được giao cho Team nào.</p>
          )}
          {assignments.map((assignment) => {
            const team = teamById.get(assignment.team_id)
            const isProjectTeamLeader = team?.project_team_leader_user_id === userId
            const teamAssignees = taskAssignees.filter((assignee) =>
              assignee.assignment_kind === 'team' && assignee.team_id === assignment.team_id,
            )
            const members = teamMembers[assignment.team_id] ?? []
            const availableMembers = members.filter((member) =>
              !teamAssignees.some((assignee) => assignee.id === member.user_id),
            )
            const selectedMemberIds = selectedAssignees[assignment.team_id] ?? []

            return (
              <article className="task-team-assignment-card" key={assignment.id}>
                <div className="project-team-heading">
                  <div>
                    <strong>{team?.team_name ?? 'Team'}</strong>
                    <small>Giao {new Date(assignment.assigned_at).toLocaleString('vi-VN')}</small>
                  </div>
                  <span className={`pill task-team-status task-team-status--${assignment.status.toLowerCase()}`}>
                    {assignmentLabels[assignment.status]}
                  </span>
                </div>
                {teamAssignees.length > 0 && (
                  <div className="task-team-assignee-list">
                    <strong>Team Assignee ({teamAssignees.length})</strong>
                    {teamAssignees.map((assignee) => (
                      <div className="task-assignee-row" key={`${assignment.team_id}:${assignee.id}`}>
                        <span>{assignee.display_name || assignee.email}<small>{assignee.email}</small></span>
                        <span className="pill">{memberStatusLabels[assignee.status]}</span>
                      </div>
                    ))}
                  </div>
                )}
                {isProjectTeamLeader && isActive(assignment) && (
                  <div className="task-team-assignment-actions">
                    {assignment.status === 'PENDING' && (
                      <>
                        <button
                          type="button"
                          className="button button--primary button--small"
                          disabled={saving}
                          onClick={() => void changeAssignment(assignment, 'accept')}
                        >
                          Tiếp nhận
                        </button>
                        <button
                          type="button"
                          className="button button--secondary button--small"
                          disabled={saving}
                          onClick={() => void changeAssignment(assignment, 'reject')}
                        >
                          Từ chối
                        </button>
                      </>
                    )}
                    {assignment.status === 'ACCEPTED' && (
                      <button
                        type="button"
                        className="button button--primary button--small"
                        disabled={saving}
                        onClick={() => void changeAssignment(assignment, 'IN_PROGRESS')}
                      >
                        Bắt đầu
                      </button>
                    )}
                    {assignment.status === 'IN_PROGRESS' && (
                      <button
                        type="button"
                        className="button button--primary button--small"
                        disabled={saving}
                        onClick={() => void changeAssignment(assignment, 'COMPLETED')}
                      >
                        Hoàn thành trách nhiệm Team
                      </button>
                    )}
                  </div>
                )}
                {isProjectManager && isActive(assignment) && (
                  <button
                    type="button"
                    className="button button--secondary button--small"
                    disabled={saving}
                    onClick={() => void changeAssignment(assignment, 'CANCELLED')}
                  >
                    Hủy Team Assignment
                  </button>
                )}
                {isProjectTeamLeader && ['ACCEPTED', 'IN_PROGRESS'].includes(assignment.status) && (
                  <div className="task-team-member-editor">
                    <strong>Thêm Project Team Member</strong>
                    <button
                      type="button"
                      className="button button--secondary button--small"
                      onClick={() => void loadMembers(assignment.team_id)}
                    >
                      {members.length ? 'Cập nhật danh sách thành viên' : 'Tải thành viên'}
                    </button>
                    {members.length > 0 && availableMembers.length > 0 && (
                      <>
                        <select
                          aria-label={`Chọn thành viên cho ${team?.team_name ?? 'Team'}`}
                          multiple
                          size={Math.min(availableMembers.length, 5)}
                          value={selectedMemberIds}
                          onChange={(event) => setSelectedAssignees((current) => ({
                            ...current,
                            [assignment.team_id]: Array.from(
                              event.target.selectedOptions,
                              (option) => option.value,
                            ),
                          }))}
                        >
                          {availableMembers.map((member) => (
                            <option key={member.user_id} value={member.user_id}>
                              {member.display_name || member.email} · {member.email}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="button button--primary button--small"
                          disabled={selectedMemberIds.length === 0 || saving}
                          onClick={() => void assignMembers(assignment)}
                        >
                          Giao cho thành viên đã chọn
                        </button>
                      </>
                    )}
                    {members.length > 0 && availableMembers.length === 0 && (
                      <p className="empty-state-copy">Không còn thành viên Project Team chưa được giao.</p>
                    )}
                  </div>
                )}
              </article>
            )
          })}
          {error && <p className="field-error" role="alert">{error}</p>}
          {notice && <p className="form-message form-message--success" role="status">{notice}</p>}
        </div>
      )}
    </section>
  )
}
