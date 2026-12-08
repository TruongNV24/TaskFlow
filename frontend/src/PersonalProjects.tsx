import { useCallback, useEffect, useState } from 'react'
import { localDateTimeToTimestamp } from './task-time.js'
import WorkspaceTopbar from './WorkspaceTopbar.js'

type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled'
type TaskPriority = 'low' | 'medium' | 'high' | 'urgent'

interface PersonalProject {
  id: string
  group_id: string | null
  name: string
  description: string | null
  status: 'active' | 'completed'
  project_type: 'personal' | 'collaborative'
  role: 'admin' | 'member'
  is_project_manager: boolean
  start_date?: string | null
  due_at?: string | null
  task_total: number
  task_completed: number
  progress: number | null
}

interface ProjectInvitation {
  id: string
  project_id: string
  project_name: string
  inviter_name: string
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'
  expires_at: string
}

interface ProjectTask {
  id: string
  title: string
  description: string | null
  status: TaskStatus
  priority: TaskPriority
  parent_task_id: string | null
  child_count: number
  due_at: string | null
}

const statusLabels: Record<TaskStatus, string> = {
  todo: 'Chưa bắt đầu',
  in_progress: 'Đang thực hiện',
  done: 'Hoàn thành',
  cancelled: 'Đã hủy',
}

const priorityLabels: Record<TaskPriority, string> = {
  low: 'Thấp',
  medium: 'Bình thường',
  high: 'Cao',
  urgent: 'Khẩn cấp',
}

async function getApiError(response: Response, fallback: string) {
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

function formatDueDate(value: string | null) {
  if (!value) return 'Không có hạn'
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

export default function PersonalProjects({
  user,
  searchText,
  onSearchTextChange,
  unreadNotificationCount,
  onOpenNotifications,
  onSearchTasks,
  onOpenNavigation,
  onOpenCollaborativeProject,
}: {
  user: { displayName: string }
  searchText: string
  onSearchTextChange: (value: string) => void
  unreadNotificationCount: number
  onOpenNotifications: () => void
  onSearchTasks: (query: string) => void
  onOpenNavigation: () => void
  onOpenCollaborativeProject: (project: PersonalProject) => void
}) {
  const [projects, setProjects] = useState<PersonalProject[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null)
  const [tasks, setTasks] = useState<ProjectTask[]>([])
  const [projectName, setProjectName] = useState('')
  const [projectDescription, setProjectDescription] = useState('')
  const [projectStartDate, setProjectStartDate] = useState('')
  const [projectDueAt, setProjectDueAt] = useState('')
  const [taskTitle, setTaskTitle] = useState('')
  const [taskDescription, setTaskDescription] = useState('')
  const [taskParentId, setTaskParentId] = useState<string | null>(null)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [showArchivedProjects, setShowArchivedProjects] = useState(false)
  const [showArchivedTasks, setShowArchivedTasks] = useState(false)
  const [editingProject, setEditingProject] = useState(false)
  const [collapsedIds, setCollapsedIds] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [search, setSearch] = useState('')
  const [invitations, setInvitations] = useState<ProjectInvitation[]>([])
  const [invitationBusyId, setInvitationBusyId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null

  const loadProjects = useCallback(async () => {
    try {
      const response = await fetch(
        `/api/projects?archived=${showArchivedProjects}&search=${encodeURIComponent(search.trim())}`,
        { credentials: 'include', cache: 'no-store' },
      )
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể tải dự án.'))
      const result: { projects: PersonalProject[] } = await response.json()
      setProjects(result.projects)
      setSelectedProjectId((current) =>
        current && result.projects.some((project) => project.id === current)
          ? current
          : null,
      )
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Không thể tải dự án.')
    } finally {
      setLoading(false)
    }
  }, [search, showArchivedProjects])

  useEffect(() => {
    void Promise.resolve().then(() => loadProjects())
  }, [loadProjects, reloadKey])

  useEffect(() => {
    let active = true
    void fetch('/api/projects/invitations/received?status=PENDING', { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) throw new Error(await getApiError(response, 'Không thể tải lời mời Project.'))
        const result: { invitations: ProjectInvitation[] } = await response.json()
        if (active) setInvitations(result.invitations)
      })
      .catch((loadError: unknown) => {
        if (active) setError(loadError instanceof Error ? loadError.message : 'Không thể tải lời mời Project.')
      })
    return () => { active = false }
  }, [reloadKey])

  useEffect(() => {
    if (!selectedProjectId) {
      return
    }
    const controller = new AbortController()
    void fetch(
      `/api/tasks/projects/${selectedProjectId}/tasks${showArchivedTasks ? '?archived=true' : ''}`,
      {
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
      },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(await getApiError(response, 'Không thể tải công việc dự án.'))
        const result: { tasks: ProjectTask[] } = await response.json()
        if (!controller.signal.aborted) setTasks(result.tasks)
      })
      .catch((loadError: unknown) => {
        if (!controller.signal.aborted) {
          setError(loadError instanceof Error ? loadError.message : 'Không thể tải công việc dự án.')
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [selectedProjectId, reloadKey, showArchivedTasks])

  async function createProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!projectName.trim() || saving) return
    if (projectStartDate && projectStartDate < new Date().toISOString().slice(0, 10)) {
      setError('Ngày bắt đầu dự án không được nằm trong quá khứ.')
      return
    }
    if (projectStartDate && projectDueAt && projectDueAt.slice(0, 10) < projectStartDate) {
      setError('Ngày kết thúc dự án không được trước ngày bắt đầu.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const response = await fetch('/api/tasks/projects', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: projectName.trim(),
          description: projectDescription.trim() || null,
          startDate: projectStartDate || null,
          dueAt: projectDueAt ? localDateTimeToTimestamp(projectDueAt) : null,
        }),
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể tạo dự án.'))
      const result: { project: PersonalProject } = await response.json()
      setProjects((current) => [
        result.project,
        ...current.filter((project) => project.id !== result.project.id),
      ])
      setProjectName('')
      setProjectDescription('')
      setProjectStartDate('')
      setProjectDueAt('')
      setShowArchivedProjects(false)
      setSearch('')
      setTasks([])
      setError('')
      setSelectedProjectId(null)
      setReloadKey((key) => key + 1)
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Không thể tạo dự án.')
    } finally {
      setSaving(false)
    }
  }

  async function saveProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedProjectId || !projectName.trim() || saving) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`/api/tasks/projects/${selectedProjectId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: projectName.trim(),
          description: projectDescription.trim() || null,
        }),
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể cập nhật dự án.'))
      setEditingProject(false)
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Không thể cập nhật dự án.')
    } finally {
      setSaving(false)
    }
  }

  async function updateProjectStatus(status: 'active' | 'completed') {
    if (!selectedProjectId) return
    setError('')
    try {
      const response = await fetch(`/api/tasks/projects/${selectedProjectId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể cập nhật trạng thái dự án.'))
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (statusError) {
      setError(statusError instanceof Error ? statusError.message : 'Không thể cập nhật trạng thái dự án.')
    }
  }

  async function archiveProject(project: PersonalProject) {
    if (!window.confirm(`Lưu trữ dự án "${project.name}"?`)) return
    setError('')
    try {
      const response = await fetch(`/api/tasks/projects/${project.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể lưu trữ dự án.'))
      setSelectedProjectId(null)
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (archiveError) {
      setError(archiveError instanceof Error ? archiveError.message : 'Không thể lưu trữ dự án.')
    }
  }

  async function restoreProject(project: PersonalProject) {
    setError('')
    try {
      const response = await fetch(`/api/tasks/projects/${project.id}/restore`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể khôi phục dự án.'))
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : 'Không thể khôi phục dự án.')
    }
  }

  async function respondToInvitation(invitation: ProjectInvitation, action: 'accept' | 'reject') {
    if (invitationBusyId) return
    setInvitationBusyId(invitation.id)
    setError('')
    setNotice('')
    try {
      const response = await fetch(`/api/projects/invitations/${invitation.id}/${action}`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể phản hồi lời mời Project.'))
      setInvitations((current) => current.filter((item) => item.id !== invitation.id))
      setNotice(action === 'accept' ? `Đã tham gia Project "${invitation.project_name}".` : 'Đã từ chối lời mời Project.')
      if (action === 'accept') setReloadKey((key) => key + 1)
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : 'Không thể phản hồi lời mời Project.')
    } finally {
      setInvitationBusyId(null)
    }
  }

  async function createTask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedProjectId || !taskTitle.trim() || saving) return
    setSaving(true)
    setError('')
    try {
      const editing = editingTaskId !== null
      const response = await fetch(
        editing ? `/api/tasks/${editingTaskId}` : `/api/tasks/projects/${selectedProjectId}/tasks`,
        {
        method: editing ? 'PATCH' : 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: taskTitle.trim(),
          description: taskDescription.trim() || null,
          ...(!editing ? { parentTaskId: taskParentId } : {}),
        }),
        },
      )
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể lưu công việc.'))
      setTaskTitle('')
      setTaskDescription('')
      setTaskParentId(null)
      setEditingTaskId(null)
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Không thể lưu công việc.')
    } finally {
      setSaving(false)
    }
  }

  async function updateTaskStatus(task: ProjectTask) {
    const nextStatus: TaskStatus =
      task.status === 'todo' ? 'in_progress' :
        task.status === 'in_progress' ? 'done' : 'todo'
    setError('')
    try {
      const response = await fetch(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: nextStatus }),
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể cập nhật trạng thái.'))
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : 'Không thể cập nhật trạng thái.')
    }
  }

  async function archiveTask(task: ProjectTask) {
    if (!window.confirm(`Lưu trữ công việc "${task.title}" và các công việc con?`)) return
    setError('')
    try {
      const response = await fetch(`/api/tasks/${task.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể lưu trữ công việc.'))
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (archiveError) {
      setError(archiveError instanceof Error ? archiveError.message : 'Không thể lưu trữ công việc.')
    }
  }

  async function restoreTask(task: ProjectTask) {
    setError('')
    try {
      const response = await fetch(`/api/tasks/${task.id}/restore`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await getApiError(response, 'Không thể khôi phục công việc.'))
      setLoading(true)
      setReloadKey((key) => key + 1)
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : 'Không thể khôi phục công việc.')
    }
  }

  const tasksById = new Map(tasks.map((task) => [task.id, task]))
  const childrenByParent = new Map<string, ProjectTask[]>()
  for (const task of tasks) {
    if (task.parent_task_id && tasksById.has(task.parent_task_id)) {
      const children = childrenByParent.get(task.parent_task_id) ?? []
      children.push(task)
      childrenByParent.set(task.parent_task_id, children)
    }
  }

  function renderTask(task: ProjectTask, depth = 0): React.ReactNode {
    const children = childrenByParent.get(task.id) ?? []
    const isCollapsed = collapsedIds.includes(task.id)
    return (
      <article
        className={`group-task-card${task.status === 'done' ? ' group-task-card--completed' : ''}`}
        key={task.id}
      >
        <div className="group-task-heading">
          <div className="group-task-title">
            {children.length ? (
              <button
                type="button"
                className="task-tree-toggle"
                aria-label={`${isCollapsed ? 'Mở rộng' : 'Thu gọn'} ${task.title}`}
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsedIds((current) =>
                  isCollapsed ? current.filter((id) => id !== task.id) : [...current, task.id],
                )}
              >
                {isCollapsed ? '▶' : '▼'}
              </button>
            ) : <span className="task-tree-spacer" aria-hidden="true">•</span>}
            <div>
              <h3>{task.title}</h3>
              <p>{task.description || 'Không có mô tả'}</p>
            </div>
          </div>
          <span className={`pill pill--status task-status--${task.status}`}>{statusLabels[task.status]}</span>
        </div>
        <div className="group-task-meta">
          <span>Ưu tiên: {priorityLabels[task.priority]}</span>
          <span>Hạn: {formatDueDate(task.due_at)}</span>
          {children.length > 0 && (
            <span>
              Công việc con hoàn thành: {children.filter((child) => child.status === 'done').length}/{children.length}
            </span>
          )}
        </div>
        <div className="group-action-list">
          {showArchivedTasks ? (
            <button type="button" className="button button--secondary button--small" onClick={() => void restoreTask(task)}>
              Khôi phục
            </button>
          ) : !children.length && (
            <button type="button" className="button button--secondary button--small" onClick={() => void updateTaskStatus(task)}>
              {task.status === 'todo' ? 'Bắt đầu' : task.status === 'in_progress' ? 'Hoàn thành' : 'Mở lại'}
            </button>
          )}
          {!showArchivedTasks && (
            <>
              <button type="button" className="button button--secondary button--small" onClick={() => {
                setEditingTaskId(task.id)
                setTaskTitle(task.title)
                setTaskDescription(task.description ?? '')
                setTaskParentId(null)
              }}>
                Chỉnh sửa
              </button>
              <button type="button" className="button button--secondary button--small" onClick={() => {
                setEditingTaskId(null)
                setTaskParentId(task.id)
                setTaskTitle('')
                setTaskDescription('')
              }}>
                + Công việc con
              </button>
              <button type="button" className="button button--secondary button--small" onClick={() => void archiveTask(task)}>
                Lưu trữ
              </button>
            </>
          )}
        </div>
        {children.length > 0 && !isCollapsed && (
          <div className="group-task-children" style={{ paddingLeft: `${Math.min((depth + 1) * 16, 96)}px` }}>
            {[...children]
              .sort((first, second) => Number(first.status === 'done') - Number(second.status === 'done'))
              .map((child) => renderTask(child, depth + 1))}
          </div>
        )}
      </article>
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
        {selectedProject ? (
          <>
            <div className="page-heading workspace-hero-heading workspace-hero-heading--projects">
              <div className="workspace-hero-copy">
                <span className="workspace-hero-icon" aria-hidden="true">
                  {selectedProject.project_type === 'personal' ? '📁' : '🚀'}
                </span>
                <div>
                <p className="section-eyebrow">DỰ ÁN CÁ NHÂN</p>
                <h1>{selectedProject.name}</h1>
                <p className="page-description">{selectedProject.description || 'Quản lý công việc theo cấu trúc cha-con.'}</p>
                </div>
              </div>
              <div className="group-action-list">
                <button className="button button--secondary" type="button" onClick={() => {
                  setTasks([])
                  setError('')
                  setSelectedProjectId(null)
                  setTaskParentId(null)
                  setEditingProject(false)
                  setShowArchivedTasks(false)
                }}>Quay lại dự án</button>
                <button className="button button--secondary" type="button" onClick={() => {
                  setProjectName(selectedProject.name)
                  setProjectDescription(selectedProject.description ?? '')
                  setEditingProject((current) => !current)
                }}>Chỉnh sửa dự án</button>
                <button
                  className="button button--secondary"
                  type="button"
                  onClick={() => void updateProjectStatus(selectedProject.status === 'completed' ? 'active' : 'completed')}
                >
                  {selectedProject.status === 'completed' ? 'Mở lại dự án' : 'Hoàn thành dự án'}
                </button>
                <button className="button button--secondary" type="button" onClick={() => void archiveProject(selectedProject)}>
                  Lưu trữ
                </button>
              </div>
            </div>
            {editingProject && (
              <form className="personal-project-create" onSubmit={(event) => void saveProject(event)}>
                <input
                  required
                  maxLength={100}
                  aria-label="Tên dự án"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                />
                <input
                  maxLength={2000}
                  aria-label="Mô tả dự án"
                  value={projectDescription}
                  onChange={(event) => setProjectDescription(event.target.value)}
                />
                <button className="button button--primary" type="submit" disabled={saving}>
                  {saving ? 'Đang lưu…' : 'Lưu dự án'}
                </button>
              </form>
            )}
            <div className="project-overview">
              <div><strong>{selectedProject.task_total}</strong><span>Công việc</span></div>
              <div><strong>{selectedProject.task_completed}</strong><span>Hoàn thành</span></div>
              <div><strong>{selectedProject.progress === null ? '—' : `${selectedProject.progress}%`}</strong><span>Tiến độ</span></div>
            </div>
            {!showArchivedTasks && (
            <form className="personal-project-task-form" onSubmit={(event) => void createTask(event)}>
              <label htmlFor="personal-project-task-title">
                {editingTaskId
                  ? 'Chỉnh sửa công việc'
                  : taskParentId
                    ? `Công việc con của: ${tasksById.get(taskParentId)?.title ?? ''}`
                    : 'Thêm công việc cấp cao nhất'}
              </label>
              <div className="personal-project-task-fields">
                <input
                  id="personal-project-task-title"
                  required
                  maxLength={200}
                  value={taskTitle}
                  onChange={(event) => setTaskTitle(event.target.value)}
                  placeholder="Tên công việc"
                />
                <input
                  aria-label="Mô tả công việc"
                  maxLength={5000}
                  value={taskDescription}
                  onChange={(event) => setTaskDescription(event.target.value)}
                  placeholder="Mô tả (không bắt buộc)"
                />
                <button className="button button--primary" type="submit" disabled={saving}>
                  {saving ? 'Đang lưu…' : editingTaskId ? 'Lưu công việc' : 'Thêm công việc'}
                </button>
                {(taskParentId || editingTaskId) && (
                  <button className="button button--secondary" type="button" onClick={() => {
                    setTaskParentId(null)
                    setEditingTaskId(null)
                    setTaskTitle('')
                    setTaskDescription('')
                  }}>
                    Hủy
                  </button>
                )}
              </div>
            </form>
            )}
            <div className="project-toolbar">
              <button
                type="button"
                className="button button--secondary"
                aria-pressed={showArchivedTasks}
                onClick={() => {
                  setShowArchivedTasks((current) => !current)
                  setLoading(true)
                }}
              >
                {showArchivedTasks ? 'Đang xem công việc lưu trữ' : 'Xem công việc đã lưu trữ'}
              </button>
            </div>
            {error && <p className="field-error" role="alert">{error}</p>}
            {tasks.length ? (
              <div className="group-task-list">
                {tasks
                  .filter((task) => !task.parent_task_id || !tasksById.has(task.parent_task_id))
                  .sort((first, second) => Number(first.status === 'done') - Number(second.status === 'done'))
                  .map((task) => renderTask(task))}
              </div>
            ) : loading ? (
              <div className="task-empty-state"><h2>Đang tải công việc…</h2></div>
            ) : (
              <div className="task-empty-state"><h2>Dự án chưa có công việc</h2><p>Thêm công việc đầu tiên để bắt đầu.</p></div>
            )}
          </>
        ) : (
          <>
            <div className="page-heading workspace-hero-heading workspace-hero-heading--projects">
              <div className="workspace-hero-copy">
                <span className="workspace-hero-icon" aria-hidden="true">🚀</span>
                <div>
                <p className="section-eyebrow">KHÔNG GIAN CÔNG VIỆC</p>
                <h1>Dự án</h1>
                <p className="page-description">Quản lý dự án cá nhân và các dự án cộng tác tại cùng một nơi.</p>
                </div>
              </div>
            </div>
            {invitations.length > 0 && (
              <section className="content-card" aria-labelledby="project-invitations-title">
                <h2 id="project-invitations-title">Lời mời Project</h2>
                <ul className="group-list">
                  {invitations.map((invitation) => (
                    <li key={invitation.id} className="group-list-item">
                      <div>
                        <strong>{invitation.project_name}</strong>
                        <small>Mời bởi {invitation.inviter_name} · Hết hạn {new Date(invitation.expires_at).toLocaleDateString('vi-VN')}</small>
                      </div>
                      <div className="group-action-list">
                        <button type="button" className="button button--primary button--small" disabled={invitationBusyId !== null} onClick={() => void respondToInvitation(invitation, 'accept')}>
                          {invitationBusyId === invitation.id ? 'Đang xử lý…' : 'Chấp nhận'}
                        </button>
                        <button type="button" className="button button--secondary button--small" disabled={invitationBusyId !== null} onClick={() => void respondToInvitation(invitation, 'reject')}>Từ chối</button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <form className="personal-project-create" onSubmit={(event) => void createProject(event)}>
              <input
                required
                maxLength={100}
                aria-label="Tên dự án mới"
                value={projectName}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder="Tên dự án mới"
              />
              <input
                maxLength={2000}
                aria-label="Mô tả dự án"
                value={projectDescription}
                onChange={(event) => setProjectDescription(event.target.value)}
                placeholder="Mô tả (không bắt buộc)"
              />
              <label>
                Ngày bắt đầu
                <input
                  type="date"
                  aria-label="Ngày bắt đầu dự án"
                  min={new Date().toISOString().slice(0, 10)}
                  value={projectStartDate}
                  onChange={(event) => setProjectStartDate(event.target.value)}
                />
              </label>
              <label>
                Ngày hoàn thành
                <input
                  type="datetime-local"
                  aria-label="Ngày kết thúc dự án"
                  min={projectStartDate ? `${projectStartDate}T00:00` : undefined}
                  value={projectDueAt}
                  onChange={(event) => setProjectDueAt(event.target.value)}
                />
              </label>
              <button className="button button--primary" type="submit" disabled={saving}>
                {saving ? 'Đang tạo…' : 'Tạo dự án'}
              </button>
            </form>
            <div className="project-toolbar">
              <input
                type="search"
                aria-label="Tìm kiếm dự án"
                placeholder="Tìm dự án…"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              <button
                type="button"
                className="button button--secondary"
                aria-pressed={showArchivedProjects}
                onClick={() => {
                  setShowArchivedProjects((current) => !current)
                  setLoading(true)
                }}
              >
                {showArchivedProjects ? 'Đang xem dự án lưu trữ' : 'Xem dự án đã lưu trữ'}
              </button>
            </div>
            {error && <p className="field-error" role="alert">{error}</p>}
            {notice && <p className="field-success" role="status">{notice}</p>}
            {loading ? (
              <div className="task-empty-state"><h2>Đang tải dự án…</h2></div>
            ) : projects.length ? (
              <div className="personal-project-grid">
                {projects.map((project) => (
                  <article className="personal-project-card" key={project.id}>
                    <button
                      type="button"
                      disabled={showArchivedProjects}
                      onClick={() => {
                        if (showArchivedProjects) return
                        if (project.project_type === 'collaborative') {
                          onOpenCollaborativeProject(project)
                          return
                        }
                        setTasks([])
                        setError('')
                        setLoading(true)
                        setSelectedProjectId(project.id)
                      }}
                    >
                      <span className="project-card-icon" aria-hidden="true">
                        {project.project_type === 'personal' ? '📁' : '🚀'}
                      </span>
                      <span className="section-eyebrow">{project.project_type === 'personal' ? 'DỰ ÁN CÁ NHÂN' : 'DỰ ÁN CỘNG TÁC'}</span>
                      <strong>{project.name}</strong>
                      <span>{project.description || 'Chưa có mô tả'}</span>
                      <span>{project.task_completed}/{project.task_total} công việc hoàn thành · {project.progress === null ? 'Chưa có tiến độ' : `${project.progress}%`}</span>
                    </button>
                    {showArchivedProjects && (
                      project.project_type === 'personal' ? (
                        <button className="button button--secondary button--small" type="button" onClick={() => void restoreProject(project)}>
                          Khôi phục
                        </button>
                      ) : <span className="pill">Dự án cộng tác đã lưu trữ</span>
                    )}
                  </article>
                ))}
              </div>
            ) : (
              <div className="task-empty-state"><h2>{error ? 'Không thể tải danh sách dự án' : 'Chưa có dự án cá nhân'}</h2><p>Tạo dự án đầu tiên để bắt đầu sắp xếp công việc.</p></div>
            )}
          </>
        )}
      </div>
    </main>
  )
}
