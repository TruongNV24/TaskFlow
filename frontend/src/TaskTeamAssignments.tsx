import { useState } from 'react'

export interface ProjectTeamSummary {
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

interface TeamAssignment {
  id: string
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

interface DescendantTaskWork {
  id: string
  title: string
  status: 'todo' | 'in_progress' | 'done' | 'cancelled'
  team_id: string | null
  assignees: TaskAssignee[]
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
  initialAssignments,
  taskAssignees,
  descendantTasks,
  projectTeams,
  userId,
  isProjectManager,
  onRefreshTask,
}: {
  groupId: string
  projectId: string
  taskId: string
  initialAssignments: TeamAssignment[]
  taskAssignees: TaskAssignee[]
  descendantTasks: DescendantTaskWork[]
  projectTeams: ProjectTeamSummary[]
  userId: string
  isProjectManager: boolean
  onRefreshTask: () => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const assignments = initialAssignments
  const [selectedTeamId, setSelectedTeamId] = useState('')
  const [teamMembers, setTeamMembers] = useState<Record<string, ProjectTeamMember[]>>({})
  const [selectedAssignees, setSelectedAssignees] = useState<Record<string, string[]>>({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const teamById = new Map(projectTeams.map((team) => [team.team_id, team]))
  const activeTeamIds = new Set(
    assignments.filter(isActive).map((assignment) => assignment.team_id),
  )
  const hasActiveTeamAssignment = assignments.some(isActive)
  const availableTeams = projectTeams.filter((team) =>
    team.project_id === projectId &&
    team.left_at === null &&
    team.project_team_leader_user_id !== null &&
    !hasActiveTeamAssignment &&
    !activeTeamIds.has(team.team_id),
  )

  async function assignTaskToTeam(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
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
      setSelectedTeamId('')
      await onRefreshTask()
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
    if (saving) return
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
      await onRefreshTask()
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
    const selectedMemberIds = selectedAssignees[assignment.team_id] ?? []
    if (selectedMemberIds.length === 0 || saving) return
    const existingAssigneeIds = taskAssignees
      .filter((assignee) =>
        assignee.assignment_kind === 'team' &&
        assignee.team_id === assignment.team_id &&
        assignee.status !== 'unassigned',
      )
      .map((assignee) => assignee.id)
    const assigneeUserIds = [...new Set([...existingAssigneeIds, ...selectedMemberIds])]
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
      <div className="task-team-assignment-panel">
        <h4>Phân công theo Team</h4>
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
                disabled={!availableTeams.some((team) => team.team_id === selectedTeamId) || saving}
              >
                Giao Task cho Team
              </button>
            </form>
          )}
          {isProjectManager && availableTeams.length === 0 && (
            <p className="empty-state-copy">
              {hasActiveTeamAssignment
                ? 'Task đang được giao cho Team. Hãy hủy Assignment hiện tại trước khi giao lại.'
                : 'Không có Team phù hợp để giao Task.'}
            </p>
          )}
          {assignments.length === 0 && (
            <p className="empty-state-copy">Task chưa được giao cho Team nào.</p>
          )}
          {assignments.map((assignment) => {
            const team = teamById.get(assignment.team_id)
            const isProjectTeamLeader = team?.project_team_leader_user_id === userId
            const incompleteDescendantTasks = descendantTasks.filter((task) =>
              task.status !== 'done' && task.status !== 'cancelled',
            )
            const teamAssignees = taskAssignees.filter((assignee) =>
              assignee.assignment_kind === 'team' &&
              assignee.team_id === assignment.team_id &&
              assignee.status !== 'unassigned',
            )
            const incompleteTasksForMember = (userId: string) =>
              incompleteDescendantTasks.filter((task) =>
                task.team_id === assignment.team_id &&
                task.assignees.some((assignee) =>
                  assignee.id === userId &&
                  assignee.status !== 'completed' &&
                  assignee.status !== 'unassigned' &&
                  (assignee.assignment_kind !== 'team' ||
                    assignee.team_id === assignment.team_id),
                ),
              )
            const memberStatus = (assignee: TaskAssignee): TaskAssignee['status'] => {
              const outstandingTasks = incompleteTasksForMember(assignee.id)
              if (outstandingTasks.length === 0) return 'completed'
              if (outstandingTasks.some((task) =>
                task.assignees.some((item) =>
                  item.id === assignee.id && item.status === 'blocked',
                ),
              )) return 'blocked'
              if (outstandingTasks.some((task) => task.status === 'in_progress')) {
                return 'in_progress'
              }
              return 'assigned'
            }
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
                    <small>
                      Team Leader chịu trách nhiệm:{' '}
                      {team?.project_team_leader_name ||
                        team?.project_team_leader_email ||
                        'Chưa xác định'}
                    </small>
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
                        <span>
                          {assignee.display_name || assignee.email}
                          {assignee.id === team?.project_team_leader_user_id && (
                            <small>Team Leader · chịu trách nhiệm chính</small>
                          )}
                          {assignee.id !== team?.project_team_leader_user_id && (
                            <small>{assignee.email}</small>
                          )}
                        </span>
                        <span className="pill">
                          {memberStatusLabels[
                            assignee.id === team?.project_team_leader_user_id
                              ? assignment.status === 'IN_PROGRESS'
                                ? 'in_progress'
                                : assignment.status === 'COMPLETED'
                                  ? 'completed'
                                  : assignee.status
                              : memberStatus(assignee)
                          ]}
                        </span>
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
                      <>
                        <button
                          type="button"
                          className="button button--primary button--small"
                          disabled={saving || incompleteDescendantTasks.length > 0}
                          onClick={() => void changeAssignment(assignment, 'COMPLETED')}
                        >
                          {saving ? 'Đang cập nhật…' : 'Hoàn thành trách nhiệm Team'}
                        </button>
                        {incompleteDescendantTasks.length > 0 && (
                          <div className="field-error" role="status">
                            <p>Còn công việc chưa hoàn thành:</p>
                            <ul>
                              {incompleteDescendantTasks.map((task) => {
                                const assignees = task.assignees
                                  .filter((assignee) =>
                                    assignee.status !== 'completed' &&
                                    assignee.status !== 'unassigned',
                                  )
                                  .map((assignee) => assignee.display_name || assignee.email)
                                const hasAssignments = task.assignees.some((assignee) =>
                                  assignee.status !== 'unassigned',
                                )
                                return (
                                  <li key={task.id}>
                                    {task.title}
                                    {assignees.length > 0
                                      ? ` — ${assignees.join(', ')}`
                                      : hasAssignments
                                        ? ' — Phân công hiện tại đã hoàn thành nhưng Task vẫn còn việc chưa xong'
                                        : ' — Chưa có thành viên được giao phần việc còn mở'}
                                  </li>
                                )
                              })}
                            </ul>
                          </div>
                        )}
                      </>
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
                {isProjectTeamLeader && !isProjectManager && (
                  <p className="empty-state-copy">
                    Team Leader không thể phân công lại Team Assignee của Task gốc. Hãy tạo công việc con để giao cho thành viên Team.
                  </p>
                )}
                {isProjectManager && ['ACCEPTED', 'IN_PROGRESS'].includes(assignment.status) && (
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
    </section>
  )
}
