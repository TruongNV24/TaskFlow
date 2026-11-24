import { useEffect, useState } from 'react'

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
  task_title: string
}

interface TaskAssignee {
  id: string
  email: string
  display_name: string
  status: 'assigned' | 'in_progress' | 'completed' | 'blocked' | 'unassigned'
  team_id: string | null
  assignment_kind: 'direct' | 'team'
}

interface TaskSummary {
  id: string
  title: string
  parent_task_id: string | null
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
  PENDING: 'Chờ tiếp nhận',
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

export default function TeamTaskInbox({
  teamId,
  projectId,
  isProjectTeamLeader,
  tasks,
  onRefreshTasks,
}: {
  teamId: string
  projectId: string
  isProjectTeamLeader: boolean
  tasks: TaskSummary[]
  onRefreshTasks: () => Promise<void>
}) {
  const [assignments, setAssignments] = useState<TeamAssignment[]>([])
  const [loading, setLoading] = useState(true)
  const [savingId, setSavingId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const response = await fetch(
          `/api/groups/${teamId}/team-task-assignments?projectId=${encodeURIComponent(projectId)}`,
          { credentials: 'include' },
        )
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tải Task được giao cho Team.'))
        }
        const result: { assignments: TeamAssignment[] } = await response.json()
        if (active) {
          setAssignments(result.assignments.filter((assignment) =>
            assignment.project_id === projectId,
          ))
          setError('')
        }
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : 'Không thể tải Task được giao cho Team.')
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [projectId, teamId])

  async function respond(
    assignment: TeamAssignment,
    action: 'accept' | 'reject' | 'IN_PROGRESS' | 'COMPLETED',
  ) {
    if (action === 'reject' && !window.confirm('Từ chối nhận Task này cho Project Team?')) return
    setSavingId(assignment.id)
    setError('')
    setNotice('')
    try {
      const isStatusChange = action === 'IN_PROGRESS' || action === 'COMPLETED'
      const response = await fetch(
        isStatusChange
          ? `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignment.id}/status`
          : `/api/groups/${teamId}/projects/${projectId}/team-task-assignments/${assignment.id}/${action}`,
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
      const result: { assignment: { id: string; status: TeamAssignment['status'] } } =
        await response.json()
      setAssignments((current) => current.map((item) =>
        item.id === assignment.id ? { ...item, status: result.assignment.status } : item,
      ))
      if (action !== 'reject') await onRefreshTasks()
      setNotice(action === 'accept' ? 'Project Team đã tiếp nhận Task.'
        : action === 'reject' ? 'Đã từ chối Task.'
          : 'Đã cập nhật trạng thái trách nhiệm Team.')
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể cập nhật Team Assignment.')
    } finally {
      setSavingId('')
    }
  }

  return (
    <section className="content-card project-team-section">
      <div className="project-team-heading">
        <div>
          <h3>Task được giao cho Team</h3>
          <p className="empty-state-copy">Direct Assignment và Team Assignment được theo dõi riêng.</p>
        </div>
        {loading && <span className="info-message">Đang tải…</span>}
      </div>
      {!loading && assignments.length === 0 && (
        <p className="empty-state-copy">Chưa có Task nào được giao cho Team này.</p>
      )}
      {!loading && assignments.map((assignment) => {
        const taskIds = new Set([assignment.task_id])
        let foundChild = true
        while (foundChild) {
          foundChild = false
          for (const candidate of tasks) {
            if (
              candidate.parent_task_id &&
              taskIds.has(candidate.parent_task_id) &&
              !taskIds.has(candidate.id)
            ) {
              taskIds.add(candidate.id)
              foundChild = true
            }
          }
        }
        const teamAssignees = tasks.flatMap((candidate) =>
          taskIds.has(candidate.id)
            ? candidate.assignees
              .filter((assignee) =>
                assignee.assignment_kind === 'team' && assignee.team_id === teamId,
              )
              .map((assignee) => ({
                taskId: candidate.id,
                taskTitle: candidate.title,
                assignee,
              }))
            : [],
        )
        const completedAssignees = teamAssignees.filter((assignee) =>
          assignee.assignee.status === 'completed',
        ).length
        const progress = teamAssignees.length > 0
          ? Math.round((completedAssignees / teamAssignees.length) * 100)
          : null
        const busy = savingId === assignment.id
        return (
          <article className="task-team-assignment-card" key={assignment.id}>
            <div className="project-team-heading">
              <div>
                <strong>{assignment.task_title}</strong>
                <small>Giao {new Date(assignment.assigned_at).toLocaleString('vi-VN')}</small>
              </div>
              <span className={`pill task-team-status task-team-status--${assignment.status.toLowerCase()}`}>
                {assignmentLabels[assignment.status]}
              </span>
            </div>
            <div className="task-team-assignee-list">
              <strong>Team Assignee ({teamAssignees.length})</strong>
              {progress === null ? (
                <p className="empty-state-copy">Chưa có dữ liệu tiến độ thành viên.</p>
              ) : (
                <div className="group-stat-card">
                  <span>Tiến độ thành viên</span>
                  <strong>{completedAssignees}/{teamAssignees.length} · {progress}%</strong>
                  <div className="progress-track"><span style={{ width: `${progress}%` }} /></div>
                </div>
              )}
              {teamAssignees.length === 0 ? (
                <p className="empty-state-copy">Chưa phân công thành viên cho Task này.</p>
              ) : teamAssignees.map(({ taskId, taskTitle, assignee }) => (
                <div className="task-assignee-row" key={`${taskId}:${assignee.id}`}>
                  <span>
                    {assignee.display_name || assignee.email}
                    <small>{assignee.email} · {taskTitle}</small>
                  </span>
                  <span className="pill">{memberStatusLabels[assignee.status]}</span>
                </div>
              ))}
            </div>
            {isProjectTeamLeader && assignment.status === 'PENDING' && (
              <div className="task-team-assignment-actions">
                <button
                  type="button"
                  className="button button--primary button--small"
                  disabled={busy}
                  onClick={() => void respond(assignment, 'accept')}
                >
                  {busy ? 'Đang cập nhật…' : 'Tiếp nhận'}
                </button>
                <button
                  type="button"
                  className="button button--secondary button--small"
                  disabled={busy}
                  onClick={() => void respond(assignment, 'reject')}
                >
                  Từ chối
                </button>
              </div>
            )}
            {isProjectTeamLeader && assignment.status === 'ACCEPTED' && (
              <button
                type="button"
                className="button button--primary button--small"
                disabled={busy}
                onClick={() => void respond(assignment, 'IN_PROGRESS')}
              >
                Bắt đầu thực hiện
              </button>
            )}
            {isProjectTeamLeader && assignment.status === 'IN_PROGRESS' && (
              <button
                type="button"
                className="button button--primary button--small"
                disabled={busy}
                onClick={() => void respond(assignment, 'COMPLETED')}
              >
                Hoàn thành trách nhiệm Team
              </button>
            )}
          </article>
        )
      })}
      {error && <p className="field-error" role="alert">{error}</p>}
      {notice && <p className="form-message form-message--success" role="status">{notice}</p>}
    </section>
  )
}
