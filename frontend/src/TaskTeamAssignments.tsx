import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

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
  const [membersLoading, setMembersLoading] = useState(false)
  const assignments = initialAssignments
  const [isOpen, setIsOpen] = useState(false)
  const [selectedTeamId, setSelectedTeamId] = useState('')
  const [memberSearch, setMemberSearch] = useState('')
  const [teamMembers, setTeamMembers] = useState<Record<string, ProjectTeamMember[]>>({})
  const [selectedAssignees, setSelectedAssignees] = useState<Record<string, string[]>>({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const dialogRef = useRef<HTMLElement>(null)
  const savingRef = useRef(false)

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
  const activeAssignment = assignments.find(isActive)
  const displayAssignment = activeAssignment ?? [...assignments].sort(
    (first, second) => Date.parse(second.assigned_at) - Date.parse(first.assigned_at),
  )[0]

  useEffect(() => {
    if (!isOpen) return

    const previousBodyOverflow = document.body.style.overflow
    const previousDocumentOverflow = document.documentElement.style.overflow
    const previousScrollX = window.scrollX
    const previousScrollY = window.scrollY
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    const dialog = dialogRef.current
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    dialog?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled])')
      ?.focus({ preventScroll: true })

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !savingRef.current) {
        event.preventDefault()
        setIsOpen(false)
      }
      if (event.key !== 'Tab' || !dialog) return
      const focusable = dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled])',
      )
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) {
        event.preventDefault()
        dialog.focus({ preventScroll: true })
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = previousBodyOverflow
      document.documentElement.style.overflow = previousDocumentOverflow
      window.scrollTo(previousScrollX, previousScrollY)
      previousFocus?.focus({ preventScroll: true })
    }
  }, [isOpen])

  async function assignTaskToTeam(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!availableTeams.some((team) => team.team_id === selectedTeamId)) {
      setError('Chọn một Project Team đang hoạt động để giao Task.')
      return
    }
    savingRef.current = true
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
      savingRef.current = false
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
    savingRef.current = true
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
      savingRef.current = false
      setSaving(false)
    }
  }

  async function loadMembers(teamId: string) {
    if (teamMembers[teamId]) return
    setMembersLoading(true)
    setError('')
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
    } finally {
      setMembersLoading(false)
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
    savingRef.current = true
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
      savingRef.current = false
      setSaving(false)
    }
  }

  const team = displayAssignment ? teamById.get(displayAssignment.team_id) : undefined
  const teamAssignees = displayAssignment
    ? taskAssignees.filter((assignee) =>
        assignee.assignment_kind === 'team' &&
        assignee.team_id === displayAssignment.team_id &&
        assignee.status !== 'unassigned',
      )
    : []
  const visibleMembers = displayAssignment
    ? (teamMembers[displayAssignment.team_id] ?? []).filter((member) => {
        const query = memberSearch.trim().toLocaleLowerCase()
        return !query || `${member.display_name} ${member.email}`.toLocaleLowerCase().includes(query)
      })
    : []

  return (
      <section className="task-team-assignment">
        {displayAssignment ? (
          <div className="task-assignment-summary">
            <div className="task-assignment-summary__details">
              <span className="task-assignment-summary__label">Team Assignment</span>
              <strong>{team?.team_name ?? 'Project Team'}</strong>
              <span>Team Leader: {team?.project_team_leader_name || team?.project_team_leader_email || 'Chưa xác định'}</span>
              <span>{teamAssignees.length} thành viên được phân công</span>
            </div>
            <span className={`pill task-team-status task-team-status--${displayAssignment.status.toLowerCase()}`}>
              {assignmentLabels[displayAssignment.status]}
            </span>
            <button type="button" className="button button--secondary button--small" onClick={() => { setError(''); setNotice(''); setIsOpen(true) }}>
              Manage Assignment
            </button>
          </div>
        ) : (
          <button type="button" className="button button--secondary button--small" onClick={() => { setError(''); setNotice(''); setIsOpen(true) }}>
    Manage Assignment
          </button>
        )}
        {isOpen && createPortal(
          <div className="task-assignment-backdrop" role="presentation" onClick={(event) => {
    if (event.target === event.currentTarget && !saving) setIsOpen(false)
          }}>
    <section
      className="task-assignment-dialog"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`assignment-title-${taskId}`}
      tabIndex={-1}
      onClick={(event) => event.stopPropagation()}
    >
      <header className="task-assignment-dialog__header">
        <div>
          <p className="section-eyebrow">TASK ASSIGNMENT</p>
          <h2 id={`assignment-title-${taskId}`}>Manage Assignment</h2>
        </div>
        <button type="button" className="button button--secondary button--small" disabled={saving} onClick={() => setIsOpen(false)}>Đóng</button>
      </header>
      {isProjectManager && availableTeams.length > 0 && (
        <form className="project-team-toolbar" onSubmit={(event) => void assignTaskToTeam(event)}>
          <select
            aria-label="Giao Task cho Team"
            value={selectedTeamId}
            onChange={(event) => setSelectedTeamId(event.target.value)}
            required
          >
            <option value="">Chọn Project Team</option>
            {availableTeams.map((item) => (
              <option key={item.team_id} value={item.team_id}>{item.team_name}</option>
            ))}
          </select>
          <button type="submit" className="button button--primary button--small" disabled={!availableTeams.some((item) => item.team_id === selectedTeamId) || saving}>
            Giao Task cho Team
          </button>
        </form>
      )}
      {isProjectManager && availableTeams.length === 0 && (
        <p className="empty-state-copy">
          {activeAssignment
            ? 'Đã có Team đang phụ trách. Hủy Team Assignment hiện tại trước khi giao lại.'
            : 'Không có Project Team phù hợp để giao Task.'}
        </p>
      )}
      {assignments.length === 0 && !isProjectManager && (
        <p className="empty-state-copy">Task chưa được giao cho Team nào.</p>
      )}
      {assignments.map((assignment) => {
        const assignmentTeam = teamById.get(assignment.team_id)
        const isProjectTeamLeader = assignmentTeam?.project_team_leader_user_id === userId
        const incompleteDescendantTasks = descendantTasks.filter((task) =>
          task.status !== 'done' && task.status !== 'cancelled',
        )
        const assigneesForTeam = taskAssignees.filter((assignee) =>
          assignee.assignment_kind === 'team' &&
          assignee.team_id === assignment.team_id &&
          assignee.status !== 'unassigned',
        )
        const incompleteTasksForMember = (memberId: string) =>
          incompleteDescendantTasks.filter((task) =>
            task.team_id === assignment.team_id &&
            task.assignees.some((assignee) =>
              assignee.id === memberId &&
              assignee.status !== 'completed' &&
              assignee.status !== 'unassigned' &&
              (assignee.assignment_kind !== 'team' || assignee.team_id === assignment.team_id),
            ),
          )
        const memberStatus = (assignee: TaskAssignee): TaskAssignee['status'] => {
          const outstandingTasks = incompleteTasksForMember(assignee.id)
          if (outstandingTasks.length === 0) return 'completed'
          if (outstandingTasks.some((task) => task.assignees.some((item) => item.id === assignee.id && item.status === 'blocked'))) return 'blocked'
          if (outstandingTasks.some((task) => task.status === 'in_progress')) return 'in_progress'
          return 'assigned'
        }
        const members = teamMembers[assignment.team_id] ?? []
        const availableMembersForTeam = members.filter((member) =>
          !assigneesForTeam.some((assignee) => assignee.id === member.user_id),
        )
        const selectedMemberIds = selectedAssignees[assignment.team_id] ?? []

        return (
          <article className="task-team-assignment-card" key={assignment.id}>
            <div className="project-team-heading">
              <div>
                <strong>{assignmentTeam?.team_name ?? 'Team'}</strong>
                <small>Team Leader: {assignmentTeam?.project_team_leader_name || assignmentTeam?.project_team_leader_email || 'Chưa xác định'}</small>
                <small>Giao {new Date(assignment.assigned_at).toLocaleString('vi-VN')}</small>
              </div>
              <span className={`pill task-team-status task-team-status--${assignment.status.toLowerCase()}`}>{assignmentLabels[assignment.status]}</span>
            </div>
            {assigneesForTeam.length > 0 && (
              <div className="task-team-assignee-list">
                <strong>Project Team Members</strong>
                {assigneesForTeam.map((assignee) => (
                  <div className="task-assignee-row" key={`${assignment.team_id}:${assignee.id}`}>
                    <span>{assignee.display_name || assignee.email}<small>{assignee.email}</small></span>
                    <span className="pill">{memberStatusLabels[
                      assignee.id === assignmentTeam?.project_team_leader_user_id
                        ? assignment.status === 'IN_PROGRESS' ? 'in_progress' : assignment.status === 'COMPLETED' ? 'completed' : assignee.status
                        : memberStatus(assignee)
                    ]}</span>
                  </div>
                ))}
              </div>
            )}
            {isProjectTeamLeader && !isProjectManager && (
              <p className="empty-state-copy">
                Team Leader không thể phân công lại Team Assignee của Task gốc. Hãy tạo công việc con để giao cho thành viên Team.
              </p>
            )}
            {isProjectTeamLeader && isActive(assignment) && (
              <div className="task-team-assignment-actions">
                {assignment.status === 'PENDING' && <>
                  <button type="button" className="button button--primary button--small" disabled={saving} onClick={() => void changeAssignment(assignment, 'accept')}>Tiếp nhận</button>
                  <button type="button" className="button button--secondary button--small" disabled={saving} onClick={() => void changeAssignment(assignment, 'reject')}>Từ chối</button>
                </>}
                {assignment.status === 'ACCEPTED' && <button type="button" className="button button--primary button--small" disabled={saving} onClick={() => void changeAssignment(assignment, 'IN_PROGRESS')}>Bắt đầu</button>}
                {assignment.status === 'IN_PROGRESS' && <>
                  <button type="button" className="button button--primary button--small" disabled={saving || incompleteDescendantTasks.length > 0} onClick={() => void changeAssignment(assignment, 'COMPLETED')}>Hoàn thành trách nhiệm Team</button>
                  {incompleteDescendantTasks.length > 0 && (
                    <div className="field-error" role="status">
                      <p>Còn công việc chưa hoàn thành:</p>
                      <ul>{incompleteDescendantTasks.map((task) => {
                        const unfinishedAssignees = task.assignees
                          .filter((assignee) => assignee.status !== 'completed' && assignee.status !== 'unassigned')
                          .map((assignee) => assignee.display_name || assignee.email)
                        const hasAssignments = task.assignees.some((assignee) => assignee.status !== 'unassigned')
                        return (
                          <li key={task.id}>
                            {task.title}
                            {unfinishedAssignees.length > 0
                              ? ` — ${unfinishedAssignees.join(', ')}`
                              : hasAssignments
                                ? ' — Phân công hiện tại đã hoàn thành nhưng Task vẫn còn việc chưa xong'
                                : ' — Chưa có thành viên được giao phần việc còn mở'}
                          </li>
                        )
                      })}</ul>
                    </div>
                  )}
                </>}
              </div>
            )}
            {isProjectManager && isActive(assignment) && (
              <button type="button" className="button button--secondary button--small" disabled={saving} onClick={() => void changeAssignment(assignment, 'CANCELLED')}>Hủy Team Assignment</button>
            )}
            {isProjectManager && ['ACCEPTED', 'IN_PROGRESS'].includes(assignment.status) && (
              <div className="task-team-member-editor">
                <strong>Thêm Project Team Member</strong>
                {!teamMembers[assignment.team_id] && (
                  <button type="button" className="button button--secondary button--small" disabled={membersLoading} onClick={() => void loadMembers(assignment.team_id)}>
                    {membersLoading ? 'Đang tải thành viên…' : 'Tải thành viên'}
                  </button>
                )}
                {members.length > 0 && availableMembersForTeam.length > 0 && (
                  <>
                    <input
                      type="search"
                      aria-label="Tìm Project Team Member"
                      placeholder="Tìm thành viên..."
                      value={memberSearch}
                      onChange={(event) => setMemberSearch(event.target.value)}
                    />
                    <div className="assignee-picker task-assignment-member-picker">
                      {visibleMembers.filter((member) =>
                        availableMembersForTeam.some((available) => available.user_id === member.user_id),
                      ).map((member) => (
                        <label key={member.user_id}>
                          <input
                            type="checkbox"
                            checked={selectedMemberIds.includes(member.user_id)}
                            onChange={(event) => setSelectedAssignees((current) => ({
                              ...current,
                              [assignment.team_id]: updateSelection(current[assignment.team_id] ?? [], member.user_id, event.target.checked),
                            }))}
                          />
                          <span>{member.display_name || member.email}<small>{member.email}</small></span>
                        </label>
                      ))}
                    </div>
                    {visibleMembers.filter((member) =>
                      availableMembersForTeam.some((available) => available.user_id === member.user_id),
                    ).length === 0 && <p className="empty-state-copy">Không tìm thấy thành viên phù hợp.</p>}
                    <button type="button" className="button button--primary button--small" disabled={selectedMemberIds.length === 0 || saving} onClick={() => void assignMembers(assignment)}>
                      Giao cho thành viên đã chọn
                    </button>
                  </>
                )}
                {members.length === 0 && teamMembers[assignment.team_id] && (
                  <p className="empty-state-copy">Project Team chưa có thành viên khả dụng.</p>
                )}
                {members.length > 0 && availableMembersForTeam.length === 0 && <p className="empty-state-copy">Không còn thành viên Project Team chưa được giao.</p>}
              </div>
            )}
          </article>
        )
      })}
      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="form-message form-message--success" role="status">{notice}</p>}
      <footer className="dialog-actions">
        <button type="button" className="button button--secondary" disabled={saving} onClick={() => setIsOpen(false)}>Hủy</button>
      </footer>
    </section>
          </div>,
          document.body,
        )}
      </section>
    )
}

function updateSelection(current: string[], userId: string, selected: boolean) {
  const next = new Set(current)
  if (selected) next.add(userId)
  else next.delete(userId)
  return [...next]
}
