import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import taskflowLogo from '../../logo.png'
import Dashboard from './Dashboard.js'
import ChristmasEffects from './ChristmasEffects.js'
import GroupManagement from './GroupManagement.js'
import NotificationCenter from './NotificationCenter.js'
import PersonalProjects from './PersonalProjects.js'
import SettingsPage from './SettingsPage.js'
import WorkspaceTopbar from './WorkspaceTopbar.js'
import { applyAppTheme, type AppTheme } from './settings-theme.js'
import { localDateTimeToTimestamp, taskScheduleValidationError } from './task-time.js'
import './Tasks.css'
import './SettingsPage.css'

interface User {
  id: string
  email: string
  displayName: string
}

const CHRISTMAS_THEME_STORAGE_KEY = 'taskflow-christmas-theme'

function loadChristmasThemeEnabled() {
  try {
    return window.localStorage.getItem(CHRISTMAS_THEME_STORAGE_KEY) === 'true'
  } catch (error) {
    console.error(getErrorMessage(error, 'Không thể tải chủ đề Giáng Sinh đã lưu.'))
    return false
  }
}

function getGroupRoute(pathname: string): { groupId: string; projectId?: string } | null {
  const projectMatch = pathname.match(/^\/groups\/([^/]+)\/projects\/([^/]+)\/?$/)
  if (projectMatch?.[1] && projectMatch[2]) {
    return { groupId: projectMatch[1], projectId: projectMatch[2] }
  }
  const groupMatch = pathname.match(/^\/groups\/([^/]+)\/?$/)
  return groupMatch?.[1] ? { groupId: groupMatch[1] } : null
}

interface TaskLabel {
  id: string
  name: string
  color: string | null
}

type TaskStatus = 'todo' | 'in_progress' | 'done' | 'cancelled'
type TaskPriority = 'low' | 'medium' | 'high' | 'urgent'
type TaskView = 'all' | 'today' | 'upcoming' | 'overdue' | 'completed'
type TaskSort = 'due' | 'priority' | 'created'

interface Task {
  id: string
  title: string
  description: string | null
  status: TaskStatus
  priority: TaskPriority
  start_date: string | null
  started_at: string | null
  due_at: string | null
  completed_at: string | null
  created_at: string
  updated_at: string
  project_id?: string | null
  group_id?: string | null
  parent_task_id?: string | null
  parent_title?: string | null
  project_name?: string | null
  assignee_status?: 'assigned' | 'in_progress' | 'completed' | 'blocked' | null
  child_count?: number
  labels: TaskLabel[]
}

interface TaskStats {
  total: number
  todo: number
  in_progress: number
  done: number
}

interface TaskListResponse {
  tasks: Task[]
  total: number
  page: number
  pageSize: number
  stats: TaskStats
}

interface TaskForm {
  title: string
  description: string
  status: TaskStatus
  priority: TaskPriority
  startDate: string
  dueAt: string
}

const initialForm: TaskForm = {
  title: '',
  description: '',
  status: 'todo',
  priority: 'medium',
  startDate: '',
  dueAt: '',
}

const viewOptions: Array<{ value: TaskView; label: string }> = [
  { value: 'all', label: 'Tất cả' },
  { value: 'today', label: 'Hôm nay' },
  { value: 'upcoming', label: 'Sắp tới' },
  { value: 'overdue', label: 'Quá hạn' },
  { value: 'completed', label: 'Đã hoàn thành' },
]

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

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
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

function localDateTimeValue(value: string | null) {
  if (!value) {
    return ''
  }
  const date = new Date(value)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

function localDateTimeMinimum() {
  const date = new Date()
  date.setSeconds(0, 0)
  date.setMinutes(date.getMinutes() + 1)
  return localDateTimeValue(date.toISOString())
}

function utcDateKey() {
  return new Date().toISOString().slice(0, 10)
}

function formatDueDate(value: string) {
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function formatStartDate(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number)
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(year, month - 1, day))
}

function isValidDateOnly(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

function getTemporalLabels(task: Task, now = new Date()) {
  const today = now.toISOString().slice(0, 10)
  const upcoming = Boolean(task.start_date && task.start_date.slice(0, 10) > today)
  const overdue =
    task.due_at !== null &&
    task.status !== 'done' &&
    task.status !== 'cancelled' &&
    new Date(task.due_at).getTime() < now.getTime()
  const onTime =
    task.due_at !== null &&
    !upcoming &&
    !overdue &&
    task.status !== 'cancelled' &&
    (task.status !== 'done' ||
      (task.completed_at !== null &&
        new Date(task.completed_at).getTime() <= new Date(task.due_at).getTime()))

  return { upcoming, overdue, onTime }
}

function Icon({
  name,
  size = 18,
}: {
  name: 'grid' | 'check' | 'users' | 'folder' | 'bell' | 'settings' | 'plus' | 'search' | 'menu' | 'more' | 'calendar' | 'close' | 'chevron-left' | 'chevron-right'
  size?: number
}) {
  const paths: Record<typeof name, React.ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /></>,
    check: <><path d="m5 12 4 4L19 6" /><path d="M21 12a9 9 0 1 1-4.1-7.55" /></>,
    users: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>,
    folder: <><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></>,
    bell: <><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" /><path d="M10 21h4" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.6.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.6-.9l-1.7.7-1.4-2.4L7.5 15a8 8 0 0 1 0-1.9L6.1 12l1.4-2.4 1.7.7a8 8 0 0 1 1.6-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.6.9l1.7-.7 1.4 2.4-1.4 1.1a8 8 0 0 1-.1 1.9Z" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    menu: <><path d="M4 6h16M4 12h16M4 18h16" /></>,
    more: <><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 11h18" /></>,
    close: <><path d="m18 6-12 12M6 6l12 12" /></>,
    'chevron-left': <path d="m15 18-6-6 6-6" />,
    'chevron-right': <path d="m9 18 6-6-6-6" />,
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  )
}

function TaskDialog({
  task,
  busy,
  onClose,
  onSave,
}: {
  task: Task | null
  busy: boolean
  onClose: () => void
  onSave: (form: TaskForm) => Promise<void>
}) {
  const readOnly = Boolean(task?.group_id)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLInputElement>(null)
  const [form, setForm] = useState<TaskForm>(() =>
    task
      ? {
          title: task.title,
          description: task.description ?? '',
          status: task.status,
          priority: task.priority,
          startDate: task.start_date?.slice(0, 10) ?? '',
          dueAt: localDateTimeValue(task.due_at),
        }
      : initialForm,
  )
  const [formError, setFormError] = useState('')
  const minimumStartDate = utcDateKey()
  const minimumDueAt = localDateTimeMinimum()
  const originalStartDate = task?.start_date?.slice(0, 10) ?? ''
  const originalDueAt = localDateTimeValue(task?.due_at ?? null)

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) {
      dialog.showModal()
      titleRef.current?.focus()
    }
  }, [task])

  function close() {
    if (!busy) {
      dialogRef.current?.close()
      onClose()
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || readOnly) {
      return
    }
    const title = form.title.trim()
    if (!title) {
      setFormError('Vui lòng nhập tên công việc.')
      titleRef.current?.focus()
      return
    }
    if (title.length > 200 || form.description.length > 5000) {
      setFormError('Tên tối đa 200 ký tự và mô tả tối đa 5.000 ký tự.')
      return
    }
    if (form.startDate && !isValidDateOnly(form.startDate)) {
      setFormError('Ngày bắt đầu dự kiến không hợp lệ.')
      return
    }
    if (
      form.startDate &&
      form.startDate !== originalStartDate &&
      form.startDate < minimumStartDate
    ) {
      setFormError('Ngày bắt đầu dự kiến không được nằm trong quá khứ.')
      return
    }
    if (
      form.dueAt &&
      !Number.isFinite(new Date(form.dueAt).getTime())
    ) {
      setFormError('Hạn hoàn thành không hợp lệ.')
      return
    }
    const scheduleError = taskScheduleValidationError(form.startDate, form.dueAt)
    if (scheduleError) {
      setFormError(scheduleError)
      return
    }
    if (
      form.dueAt &&
      form.dueAt !== originalDueAt &&
      new Date(form.dueAt).getTime() < Date.now()
    ) {
      setFormError('Hạn hoàn thành không được nằm trong quá khứ.')
      return
    }
    setFormError('')
    try {
      await onSave({ ...form, title })
    } catch (error) {
      setFormError(getErrorMessage(error, 'Không thể lưu công việc.'))
    }
  }

  return (
    <dialog
      className="task-dialog"
      ref={dialogRef}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) {
          close()
        }
      }}
      aria-labelledby="task-dialog-title"
    >
      <form className="task-form" onSubmit={(event) => void submit(event)}>
        <div className="dialog-heading">
          <div>
            <p className="section-eyebrow">
              {readOnly ? 'CHI TIẾT' : task ? 'CẬP NHẬT' : 'CÔNG VIỆC MỚI'}
            </p>
            <h2 id="task-dialog-title">
              {readOnly ? 'Chi tiết công việc' : task ? 'Chỉnh sửa công việc' : 'Tạo công việc'}
            </h2>
          </div>
          <button className="icon-button" type="button" onClick={close} aria-label="Đóng">
            <Icon name="close" />
          </button>
        </div>
        {readOnly && (
          <div className="task-context">
            {task?.project_name && <p>Dự án: <strong>{task.project_name}</strong></p>}
            {task?.parent_title && <p>Công việc cha: <strong>{task.parent_title}</strong></p>}
          </div>
        )}
        <label htmlFor="task-title">Tên công việc <span aria-hidden="true">*</span></label>
        <input
          ref={titleRef}
          id="task-title"
          autoFocus
          maxLength={200}
          required
          readOnly={readOnly}
          value={form.title}
          onChange={(event) => setForm({ ...form, title: event.target.value })}
          placeholder="Ví dụ: Hoàn thiện bản đề xuất"
        />
        <label htmlFor="task-description">Mô tả</label>
        <textarea
          id="task-description"
          rows={4}
          maxLength={5000}
          readOnly={readOnly}
          value={form.description}
          onChange={(event) => setForm({ ...form, description: event.target.value })}
          placeholder="Thêm thông tin cần thiết cho công việc này"
        />
        <div className="form-grid">
          <div>
            <label htmlFor="task-start-date">Ngày bắt đầu dự kiến</label>
            <input
              id="task-start-date"
              type="date"
              disabled={readOnly}
              min={originalStartDate && originalStartDate < minimumStartDate ? originalStartDate : minimumStartDate}
              value={form.startDate}
              onChange={(event) => setForm({ ...form, startDate: event.target.value })}
            />
          </div>
          <div>
            <label htmlFor="task-due">Hạn hoàn thành</label>
            <input
              id="task-due"
              type="datetime-local"
              disabled={readOnly}
              min={originalDueAt && originalDueAt < minimumDueAt ? originalDueAt : minimumDueAt}
              value={form.dueAt}
              onChange={(event) => setForm({ ...form, dueAt: event.target.value })}
            />
          </div>
        </div>
        <div className="form-grid">
          <div>
            <label htmlFor="task-status">
              Trạng thái{task?.child_count ? ' (được tính từ công việc con)' : ''}
            </label>
            <select
              id="task-status"
              disabled={readOnly || Boolean(task?.child_count)}
              value={form.status}
              onChange={(event) =>
                setForm({ ...form, status: event.target.value as TaskStatus })
              }
            >
              {Object.entries(statusLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="task-priority">Mức ưu tiên</label>
            <select
              id="task-priority"
              disabled={readOnly}
              value={form.priority}
              onChange={(event) =>
                setForm({ ...form, priority: event.target.value as TaskPriority })
              }
            >
              {Object.entries(priorityLabels).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </select>
          </div>
        </div>
        {!readOnly && formError && <p className="field-error" role="alert">{formError}</p>}
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" onClick={close} disabled={busy}>
            {readOnly ? 'Đóng' : 'Hủy'}
          </button>
          {!readOnly && (
            <button className="button button--primary" type="submit" disabled={busy}>
              {busy ? 'Đang lưu…' : task ? 'Lưu thay đổi' : 'Tạo công việc'}
            </button>
          )}
        </div>
      </form>
    </dialog>
  )
}

function ArchiveConfirmation({
  task,
  busy,
  onCancel,
  onConfirm,
}: {
  task: Task
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => {
      if (dialog?.open) dialog.close()
    }
  }, [])

  function close() {
    if (!busy) {
      dialogRef.current?.close()
      onCancel()
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="task-dialog confirmation-dialog"
      aria-labelledby="archive-title"
      aria-describedby="archive-description"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) close()
      }}
    >
      <div className="confirmation-content">
        <span className="state-icon state-icon--archive"><Icon name="folder" /></span>
        <h2 id="archive-title">Lưu trữ công việc?</h2>
        <p id="archive-description">
          <strong>{task.title}</strong> sẽ được lưu trữ thay vì xóa vĩnh viễn.
        </p>
        <div className="dialog-actions">
          <button className="button button--secondary" type="button" disabled={busy} onClick={close} autoFocus>
            Giữ lại
          </button>
          <button className="button button--danger" type="button" disabled={busy} onClick={onConfirm}>
            {busy ? 'Đang lưu trữ…' : 'Lưu trữ'}
          </button>
        </div>
      </div>
    </dialog>
  )
}

export default function MyTasks({
  user,
  onUserUpdate,
  onLogout,
  logoutBusy,
}: {
  user: User
  onUserUpdate: (user: User) => void
  onLogout: () => void
  logoutBusy: boolean
}) {
  const [theme, setTheme] = useState<AppTheme>('system')
  const [christmasThemeEnabled, setChristmasThemeEnabled] = useState(loadChristmasThemeEnabled)
  const [tasks, setTasks] = useState<Task[]>([])
  const [stats, setStats] = useState<TaskStats>({
    total: 0,
    todo: 0,
    in_progress: 0,
    done: 0,
  })
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [view, setView] = useState<TaskView>('all')
  const [status, setStatus] = useState('')
  const [priority, setPriority] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [sort, setSort] = useState<TaskSort>('due')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [loadedQueryKey, setLoadedQueryKey] = useState('')
  const [loadErrorState, setLoadErrorState] = useState<{
    queryKey: string
    message: string
  } | null>(null)
  const [toast, setToast] = useState('')
  const [editingTask, setEditingTask] = useState<Task | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [archivingTask, setArchivingTask] = useState<Task | null>(null)
  const [parentTaskToCreate, setParentTaskToCreate] = useState<Task | null>(null)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [selectedNav, setSelectedNav] = useState<'dashboard' | 'tasks' | 'groups' | 'projects' | 'notifications' | 'settings'>(
    window.location.pathname === '/invite/group'
      ? 'notifications'
      : window.location.pathname === '/groups' || getGroupRoute(window.location.pathname)
        ? 'groups'
        : window.location.pathname === '/tasks'
          ? 'tasks'
          : window.location.pathname === '/projects' || window.location.pathname.startsWith('/projects/')
            ? 'projects'
            : window.location.pathname === '/settings'
              ? 'settings'
              : 'dashboard',
  )
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0)
  const [groupToOpen, setGroupToOpen] = useState<string | null>(
    () => getGroupRoute(window.location.pathname)?.groupId ?? null,
  )
  const [projectToOpen, setProjectToOpen] = useState<string | null>(
    () => getGroupRoute(window.location.pathname)?.projectId ?? null,
  )
  const [groupNavigationKey, setGroupNavigationKey] = useState(0)
  const [reloadKey, setReloadKey] = useState(0)
  const [updatingTaskIds, setUpdatingTaskIds] = useState<string[]>([])
  const updatingTaskIdsRef = useRef(new Set<string>())
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageSize = 20
  const pageCount = Math.max(1, Math.ceil(total / pageSize))
  const queryKey = JSON.stringify([
    view,
    sort,
    page,
    status,
    priority,
    showArchived,
    debouncedSearch,
    reloadKey,
  ])
  const loading = loadedQueryKey !== queryKey
  const loadError =
    loadErrorState?.queryKey === queryKey ? loadErrorState.message : ''

  useEffect(() => {
    let active = true
    void fetch('/api/settings', { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải giao diện tài khoản.'))
        const result: { settings: { theme: AppTheme } } = await response.json()
        if (active && ['light', 'dark', 'system'].includes(result.settings.theme)) {
          setTheme(result.settings.theme)
          applyAppTheme(result.settings.theme)
        }
      })
      .catch((error: unknown) => {
        console.error(getErrorMessage(error, 'Không thể tải giao diện tài khoản.'))
      })
    return () => { active = false }
  }, [])

  const updateUnreadNotificationCount = useCallback((count: number) => {
    setUnreadNotificationCount(count)
  }, [])

  const handleChristmasThemeChange = (enabled: boolean) => {
    window.localStorage.setItem(CHRISTMAS_THEME_STORAGE_KEY, String(enabled))
    setChristmasThemeEnabled(enabled)
  }

  const handleTaskSearch = (query: string) => {
    setSearch(query)
    setDebouncedSearch(query)
    setPage(1)
    setView('all')
    setStatus('')
    setPriority('')
    setShowArchived(false)
    setSelectedNav('tasks')
  }

  const openInvitedGroup = useCallback((groupId: string) => {
    setGroupToOpen(groupId)
    setProjectToOpen(null)
    setGroupNavigationKey((key) => key + 1)
    setSelectedNav('groups')
    window.history.pushState({}, '', `/groups/${encodeURIComponent(groupId)}`)
  }, [])

  useEffect(() => {
    function handlePopState() {
      const route = getGroupRoute(window.location.pathname)
      if (route) {
        if (selectedNav !== 'groups') {
          setGroupToOpen(route.groupId)
          setProjectToOpen(route.projectId ?? null)
          setSelectedNav('groups')
        }
      } else if (window.location.pathname === '/groups') {
        setSelectedNav('groups')
        setGroupToOpen(null)
        setProjectToOpen(null)
      } else if (window.location.pathname === '/invite/group') {
        setSelectedNav('notifications')
      } else if (window.location.pathname === '/dashboard') {
        setSelectedNav('dashboard')
      } else if (window.location.pathname === '/tasks') {
        setSelectedNav('tasks')
      } else if (window.location.pathname === '/settings') {
        setSelectedNav('settings')
      } else if (
        window.location.pathname === '/projects' ||
        window.location.pathname.startsWith('/projects/')
      ) {
        setSelectedNav('projects')
      } else if (selectedNav === 'groups') {
        setGroupToOpen(null)
        setProjectToOpen(null)
        setSelectedNav('tasks')
      }
    }

    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [selectedNav])

  useEffect(() => {
    let active = true
    void fetch('/api/notifications', { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tải số thông báo chưa đọc.'))
        }
        const result: { unreadCount: number } = await response.json()
        if (active) setUnreadNotificationCount(result.unreadCount)
      })
      .catch((error: unknown) => {
        console.error(getErrorMessage(error, 'Không thể tải số thông báo chưa đọc.'))
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    const channel =
      'BroadcastChannel' in window
        ? new BroadcastChannel('taskflow-notifications')
        : null

    async function refreshUnreadAndNotify(title?: string, broadcast = true) {
      try {
        const response = await fetch('/api/notifications', {
          credentials: 'include',
        })
        if (!response.ok) return
        const result: { unreadCount: number } = await response.json()
        if (active) setUnreadNotificationCount(result.unreadCount)
        window.dispatchEvent(new Event('taskflow-notifications-updated'))
        if (title) showToast(title)
        if (broadcast) channel?.postMessage({ type: 'sync' })
      } catch {
        // Realtime will retry through the EventSource connection.
      }
    }

    const eventSource = new EventSource('/api/notifications/stream', {
      withCredentials: true,
    })
    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as {
          event: string
          notification?: {
            id?: string
            read_at?: string | null
            payload?: Record<string, unknown>
          }
          notificationIds?: string[]
        }
        if (data.event === 'notification') {
          const notification = data.notification
          const title =
            typeof notification?.payload?.title === 'string'
              ? notification.payload.title
              : 'Bạn có thông báo mới'
          const body =
            typeof notification?.payload?.message === 'string'
              ? notification.payload.message
              : typeof notification?.payload?.body === 'string'
                ? notification.payload.body
                : ''
          if (
            typeof notification?.id === 'string' &&
            (notification.read_at === undefined ||
              notification.read_at === null)
          ) {
            window.dispatchEvent(
              new CustomEvent('taskflow-ai-notification', {
                detail: {
                  id: notification.id,
                  title,
                  body,
                },
              }),
            )
          }
          void refreshUnreadAndNotify(title)
        } else if (data.event === 'notifications-read') {
          if (Array.isArray(data.notificationIds)) {
            window.dispatchEvent(
              new CustomEvent('taskflow-ai-notifications-read', {
                detail: { notificationIds: data.notificationIds },
              }),
            )
          }
          void refreshUnreadAndNotify()
        }
      } catch {
        // Ignore malformed or heartbeat SSE frames.
      }
    }
    eventSource.onerror = () => {
      // The browser automatically reconnects SSE with the session cookie.
    }

    if (channel) {
      channel.onmessage = () => {
        void refreshUnreadAndNotify(undefined, false)
      }
    }

    return () => {
      active = false
      eventSource.close()
      channel?.close()
    }
  }, [])

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim())
      setPage(1)
    }, 250)
    return () => clearTimeout(timer)
  }, [search])

  const loadTasks = useCallback(async (signal: AbortSignal) => {
    const params = new URLSearchParams({
      view,
      sort,
      page: String(page),
      pageSize: String(pageSize),
    })
    if (status) params.set('status', status)
    if (priority) params.set('priority', priority)
    if (showArchived) params.set('archived', 'true')
    if (debouncedSearch) params.set('search', debouncedSearch)
    if (view === 'today') {
      const now = new Date()
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
      params.set('dayStart', start.toISOString())
      params.set('dayEnd', end.toISOString())
    }

    try {
      const response = await fetch(`/api/tasks?${params}`, {
        credentials: 'include',
        cache: 'no-store',
        signal,
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể tải công việc.'))
      }
      const result: TaskListResponse = await response.json()
      if (signal.aborted) return
      const lastPage = Math.max(1, Math.ceil(result.total / pageSize))
      if (page > lastPage) {
        setPage(lastPage)
        return
      }
      setTasks(result.tasks)
      setTotal(result.total)
      setStats({
        total: Number(result.stats.total),
        todo: Number(result.stats.todo),
        in_progress: Number(result.stats.in_progress),
        done: Number(result.stats.done),
      })
      setLoadedQueryKey(queryKey)
    } catch (error) {
      if (signal.aborted) return
      setLoadErrorState({
        queryKey,
        message: getErrorMessage(error, 'Không thể kết nối máy chủ.'),
      })
      setLoadedQueryKey(queryKey)
    }
  }, [view, sort, page, status, priority, showArchived, debouncedSearch, queryKey])

  useEffect(() => {
    const controller = new AbortController()
    void Promise.resolve().then(() => loadTasks(controller.signal))
    return () => controller.abort()
  }, [loadTasks, reloadKey])

  useEffect(() => {
    function handleTasksChanged() {
      setReloadKey((value) => value + 1)
    }
    window.addEventListener('taskflow-tasks-changed', handleTasksChanged)
    return () => {
      window.removeEventListener('taskflow-tasks-changed', handleTasksChanged)
    }
  }, [])

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
  }, [])

  function showToast(message: string) {
    setToast(message)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 3200)
  }

  function clearFilters() {
    setSearch('')
    setDebouncedSearch('')
    setView('all')
    setStatus('')
    setPriority('')
    setShowArchived(false)
    setPage(1)
  }

  function openCreateDialog() {
    setEditingTask(null)
    setParentTaskToCreate(null)
    setDialogOpen(true)
  }

  async function saveTask(form: TaskForm) {
    if (saving) return
    setSaving(true)
    try {
      const editing = editingTask !== null
      const response = await fetch(
        editing ? `/api/tasks/${editingTask.id}` : '/api/tasks',
        {
          method: editing ? 'PATCH' : 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: form.title,
            description: form.description.trim() || null,
            status: form.status,
            priority: form.priority,
            startDate: form.startDate || null,
            dueAt: form.dueAt ? localDateTimeToTimestamp(form.dueAt) : null,
            ...(!editingTask && parentTaskToCreate
              ? { parentTaskId: parentTaskToCreate.id }
              : {}),
          }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể lưu công việc.'))
      }
      setDialogOpen(false)
      setEditingTask(null)
      setParentTaskToCreate(null)
      setReloadKey((value) => value + 1)
      showToast(editing ? 'Đã cập nhật công việc.' : 'Đã tạo công việc mới.')
    } catch (error) {
      throw new Error(getErrorMessage(error, 'Không thể lưu công việc.'))
    } finally {
      setSaving(false)
    }
  }

  async function changeTaskStatus(
    task: Task,
    nextStatus: TaskStatus,
    successMessage: string,
  ) {
    if (updatingTaskIdsRef.current.has(task.id)) return
    updatingTaskIdsRef.current.add(task.id)
    setUpdatingTaskIds((current) => [...current, task.id])
    try {
      const response = await fetch(
        task.group_id
          ? `/api/groups/${task.group_id}/tasks/${task.id}/assignees/${user.id}`
          : `/api/tasks/${task.id}`,
        {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: task.group_id
            ? nextStatus === 'done' ? 'completed' : 'in_progress'
            : nextStatus,
        }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật trạng thái.'))
      }
      setReloadKey((value) => value + 1)
      showToast(successMessage)
    } catch (error) {
      showToast(getErrorMessage(error, 'Không thể cập nhật công việc.'))
    } finally {
      updatingTaskIdsRef.current.delete(task.id)
      setUpdatingTaskIds((current) => current.filter((id) => id !== task.id))
    }
  }

  async function archiveTask() {
    if (!archivingTask || archiveBusy) return
    setArchiveBusy(true)
    try {
      const response = await fetch(`/api/tasks/${archivingTask.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể lưu trữ công việc.'))
      }

      setArchivingTask(null)
      setReloadKey((value) => value + 1)
      showToast('Đã lưu trữ công việc.')
    } catch (error) {
      showToast(getErrorMessage(error, 'Không thể lưu trữ công việc.'))
    } finally {
      setArchiveBusy(false)
    }
  }

  async function restoreTask(task: Task) {
    try {
      const response = await fetch(`/api/tasks/${task.id}/restore`, {
        method: 'POST',
        credentials: 'include',
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể khôi phục công việc.'))
      }
      setReloadKey((value) => value + 1)
      showToast('Đã khôi phục công việc.')
    } catch (error) {
      showToast(getErrorMessage(error, 'Không thể khôi phục công việc.'))
    }
  }

  const visibleCount = useMemo(
    () => `${tasks.length} / ${total} công việc`,
    [tasks.length, total],
  )
  const visibleTaskRows = useMemo(() => {
    const taskIds = new Set(tasks.map((task) => task.id))
    const childrenByParent = new Map<string | null, Task[]>()
    for (const task of tasks) {
      const parentId =
        task.parent_task_id && taskIds.has(task.parent_task_id)
          ? task.parent_task_id
          : null
      const children = childrenByParent.get(parentId) ?? []
      children.push(task)
      childrenByParent.set(parentId, children)
    }

    const rows: Array<{ task: Task; depth: number }> = []
    function appendChildren(parentId: string | null, depth: number) {
      const children = childrenByParent.get(parentId) ?? []
      children
        .sort((first, second) => Number(first.status === 'done') - Number(second.status === 'done'))
        .forEach((task) => {
          rows.push({ task, depth })
          appendChildren(task.id, depth + 1)
        })
    }
    appendChildren(null, 0)
    return rows
  }, [tasks])

  const navItems = [
    { key: 'dashboard' as const, label: 'Dashboard', icon: 'grid' as const, active: selectedNav === 'dashboard' },
    { key: 'tasks' as const, label: 'Công việc của tôi', icon: 'check' as const, active: selectedNav === 'tasks' },
    { key: 'projects' as const, label: 'Dự án', icon: 'folder' as const, active: selectedNav === 'projects' },
    { key: 'groups' as const, label: 'Nhóm / Team', icon: 'users' as const, active: selectedNav === 'groups' },
    { key: 'notifications' as const, label: 'Thông báo', icon: 'bell' as const, active: selectedNav === 'notifications' },
    { key: 'settings' as const, label: 'Cài đặt', icon: 'settings' as const, active: selectedNav === 'settings' },
  ]

  const renderTasksPage = () => (
    <main className="tasks-main">
      <WorkspaceTopbar
        user={user}
        searchText={search}
        onSearchTextChange={setSearch}
        unreadNotificationCount={unreadNotificationCount}
        onOpenNavigation={() => setMobileNavOpen(true)}
        onOpenNotifications={() => setSelectedNav('notifications')}
        onSearchTasks={handleTaskSearch}
      />

      <div className="tasks-content">
        <div className="page-heading task-workspace-heading workspace-hero-heading workspace-hero-heading--tasks">
          <div className="workspace-hero-copy">
            <span className="workspace-hero-icon" aria-hidden="true">🎯</span>
            <div>
            <p className="section-eyebrow">CÁ NHÂN</p>
            <h1>Công việc của tôi</h1>
            <p className="page-description">Theo dõi và quản lý những việc bạn cần hoàn thành.</p>
            </div>
          </div>
          <button className="button button--primary" type="button" onClick={openCreateDialog}>
            <Icon name="plus" size={17} /> Tạo công việc
          </button>
        </div>

        <section className="task-stats" aria-label="Thống kê công việc">
          <div className="stat-item stat-item--total">
            <span className="stat-marker stat-marker--total" aria-hidden="true">📋</span>
            <div><span>Tổng công việc</span><strong>{stats.total}</strong></div>
          </div>
          <div className="stat-item stat-item--todo">
            <span className="stat-marker stat-marker--todo" aria-hidden="true">💡</span>
            <div><span>Chưa bắt đầu</span><strong>{stats.todo}</strong></div>
          </div>
          <div className="stat-item stat-item--progress">
            <span className="stat-marker stat-marker--progress" aria-hidden="true">🚀</span>
            <div><span>Đang thực hiện</span><strong>{stats.in_progress}</strong></div>
          </div>
          <div className="stat-item stat-item--done">
            <span className="stat-marker stat-marker--done" aria-hidden="true">✅</span>
            <div><span>Đã hoàn thành</span><strong>{stats.done}</strong></div>
          </div>
        </section>

        <section className="task-panel" aria-label="Danh sách công việc">
          <div className="task-toolbar">
            <div className="view-tabs" role="group" aria-label="Lọc công việc">
              {viewOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={view === option.value}
                  className={`view-tab${view === option.value ? ' view-tab--active' : ''}`}
                  onClick={() => {
                    setView(option.value)
                    setPage(1)
                  }}
                >
                  {option.label}
                </button>
              ))}
              <button
                type="button"
                aria-pressed={showArchived}
                className={`view-tab${showArchived ? ' view-tab--active' : ''}`}
                onClick={() => {
                  setShowArchived((current) => !current)
                  setPage(1)
                }}
              >
                {showArchived ? 'Đang xem lưu trữ' : 'Đã lưu trữ'}
              </button>
            </div>
          </div>
          <div className="filter-toolbar">
            <div className="filter-controls">
              <label>
                <span className="visually-hidden">Lọc theo trạng thái</span>
                <select value={status} onChange={(event) => { setStatus(event.target.value); setPage(1) }}>
                  <option value="">Mọi trạng thái</option>
                  {Object.entries(statusLabels).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
              <label>
                <span className="visually-hidden">Lọc theo mức ưu tiên</span>
                <select value={priority} onChange={(event) => { setPriority(event.target.value); setPage(1) }}>
                  <option value="">Mọi mức ưu tiên</option>
                  {Object.entries(priorityLabels).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
              <label>
                <span className="visually-hidden">Sắp xếp công việc</span>
                <select value={sort} onChange={(event) => { setSort(event.target.value as TaskSort); setPage(1) }}>
                  <option value="due">Hạn hoàn thành</option>
                  <option value="priority">Mức ưu tiên</option>
                  <option value="created">Mới tạo</option>
                </select>
              </label>
            </div>
            <span className="result-count">{visibleCount}</span>
          </div>

          {loadError ? (
            <div className="task-empty-state" role="alert">
              <h2>Không thể tải dữ liệu</h2>
              <p>{loadError}</p>
              <button type="button" className="button button--secondary" onClick={() => setReloadKey((value) => value + 1)}>Thử lại</button>
            </div>
          ) : loading ? (
            <div className="task-empty-state">
              <h2>Đang tải công việc…</h2>
            </div>
          ) : tasks.length === 0 ? (
            <div className="task-empty-state">
              <h2>
                {debouncedSearch || status || priority || view !== 'all'
                  ? 'Không tìm thấy công việc'
                  : 'Bắt đầu với công việc đầu tiên'}
              </h2>
              <p>
                {debouncedSearch || status || priority || view !== 'all'
                  ? 'Thử thay đổi từ khóa hoặc bộ lọc để xem thêm kết quả.'
                  : 'Ghi lại việc cần làm để sắp xếp ngày của bạn rõ ràng hơn.'}
              </p>
              {debouncedSearch || status || priority || view !== 'all' ? (
                <button className="button button--secondary" type="button" onClick={clearFilters}>Xóa bộ lọc</button>
              ) : (
                <button className="button button--primary" type="button" onClick={openCreateDialog}>
                  <Icon name="plus" size={17} /> Tạo công việc đầu tiên
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="task-list" role="list">
                {visibleTaskRows.map(({ task, depth }) => {
                  const temporal = getTemporalLabels(task)
                  const assignedGroupTask = Boolean(task.group_id && task.assignee_status)
                  const statusForAction: TaskStatus = assignedGroupTask
                    ? task.assignee_status === 'completed'
                      ? 'done'
                      : task.assignee_status === 'in_progress' || task.assignee_status === 'blocked'
                        ? 'in_progress'
                        : 'todo'
                    : task.status
                  return (
                    <article
                      className={`task-row${statusForAction === 'done' ? ' task-row--completed' : ''}${depth ? ' task-row--nested' : ''}`}
                      style={depth ? { marginLeft: `${Math.min(depth * 24, 96)}px` } : undefined}
                      role="listitem"
                      key={task.id}
                    >
                      {showArchived ? (
                        <button
                          type="button"
                          className="task-status-action"
                          onClick={() => void restoreTask(task)}
                        >
                          Khôi phục
                        </button>
                      ) : task.group_id && task.status === 'cancelled' ? (
                        <span className="task-status-action task-status-action--derived">Đã hủy</span>
                      ) : task.child_count && !assignedGroupTask ? (
                        <span className="task-status-action task-status-action--derived">Tự động</span>
                      ) : (
                        <button
                          type="button"
                          className="task-status-action"
                          disabled={updatingTaskIds.includes(task.id)}
                          onClick={() => {
                          const nextStatus =
                            statusForAction === 'todo'
                              ? 'in_progress'
                              : statusForAction === 'in_progress'
                                ? 'done'
                                : 'todo'
                          const message =
                            statusForAction === 'todo'
                              ? 'Đã bắt đầu công việc.'
                              : statusForAction === 'in_progress'
                                ? 'Đã hoàn thành công việc.'
                                : 'Đã mở lại công việc.'
                          void changeTaskStatus(task, nextStatus, message)
                          }}
                        >
                          {updatingTaskIds.includes(task.id)
                          ? 'Đang cập nhật…'
                          : statusForAction === 'todo'
                            ? 'Bắt đầu'
                            : statusForAction === 'in_progress'
                              ? 'Hoàn thành'
                              : 'Mở lại'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="task-title-button"
                        disabled={showArchived}
                        onClick={() => { setEditingTask(task); setDialogOpen(true) }}
                      >
                        <strong>{task.title}</strong>
                        {task.project_name && <span>Dự án: {task.project_name}</span>}
                        {task.parent_title && <span>Công việc cha: {task.parent_title}</span>}
                        {task.child_count ? (
                          <span className="task-child-count">{task.child_count} công việc con</span>
                        ) : null}
                        {task.description && <span>{task.description}</span>}
                        {(task.start_date || task.started_at) && (
                          <span className="task-timing">
                            {task.start_date && (
                              <span>Dự kiến bắt đầu: {formatStartDate(task.start_date)}</span>
                            )}
                            {task.started_at && (
                              <span>
                                Bắt đầu thực tế: {formatDueDate(task.started_at)}
                              </span>
                            )}
                          </span>
                        )}
                        {task.labels.length > 0 && (
                          <span className="task-labels">
                            {task.labels.map((label) => (
                              <span className="task-label" key={label.id}>
                                <i style={label.color ? { backgroundColor: label.color } : undefined} />
                                {label.name}
                              </span>
                            ))}
                          </span>
                        )}
                      </button>
                      <span className="task-state-cell">
                        <span className={`status-badge status-badge--${task.status}`}>
                          <i />{statusLabels[task.status]}
                        </span>
                        <span className="task-temporal-badges">
                          {temporal.upcoming && (
                            <span className="temporal-badge temporal-badge--upcoming">Sắp tới</span>
                          )}
                          {temporal.overdue && (
                            <span className="temporal-badge temporal-badge--overdue">Quá hạn</span>
                          )}
                          {temporal.onTime && (
                            <span className="temporal-badge temporal-badge--on-time">Đúng hạn</span>
                          )}
                        </span>
                      </span>
                      <span className={`priority-badge priority-badge--${task.priority}`}>
                        <i aria-hidden="true">{task.priority === 'urgent' ? '↑↑' : task.priority === 'high' ? '↑' : task.priority === 'low' ? '↓' : '—'}</i>
                        {priorityLabels[task.priority]}
                      </span>
                      <span className={`task-due${temporal.overdue ? ' task-due--overdue' : ''}`}>
                        {task.due_at ? (
                          <><Icon name="calendar" size={15} />{formatDueDate(task.due_at)}</>
                        ) : <span className="no-due">Chưa đặt hạn</span>}
                      </span>
                      {!task.group_id && (
                        <div className="task-menu-wrap">
                          <details className="task-menu">
                            <summary aria-label={`Thao tác với ${task.title}`}><Icon name="more" /></summary>
                            <div className="task-menu-items">
                              {!showArchived && (
                                <>
                                  <button type="button" onClick={() => { setEditingTask(task); setParentTaskToCreate(null); setDialogOpen(true) }}>Chỉnh sửa</button>
                                  {!task.project_id && (
                                    <button type="button" onClick={() => {
                                      setEditingTask(null)
                                      setParentTaskToCreate(task)
                                      setDialogOpen(true)
                                    }}>Thêm công việc con</button>
                                  )}
                                  <button type="button" className="task-menu-danger" onClick={() => setArchivingTask(task)}>Lưu trữ</button>
                                </>
                              )}
                              {showArchived && (
                                <button type="button" onClick={() => void restoreTask(task)}>Khôi phục</button>
                              )}
                            </div>
                          </details>
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
              {pageCount > 1 && (
                <div className="pagination">
                  <span>Trang {page} / {pageCount}</span>
                  <div>
                    <button type="button" className="button button--secondary" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Trước</button>
                    <button type="button" className="button button--secondary" disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}>Tiếp</button>
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {dialogOpen && (
        <TaskDialog
          task={editingTask}
          busy={saving}
          onClose={() => {
            setDialogOpen(false)
            setEditingTask(null)
            setParentTaskToCreate(null)
          }}
          onSave={saveTask}
        />
      )}

      {archivingTask && (
        <ArchiveConfirmation
          task={archivingTask}
          busy={archiveBusy}
          onCancel={() => setArchivingTask(null)}
          onConfirm={() => void archiveTask()}
        />
      )}

      {toast && <div className="task-toast" role="status" aria-live="polite">{toast}</div>}
    </main>
  )

  return (
    <div className={`tasks-app${sidebarCollapsed ? ' tasks-app--sidebar-collapsed' : ''}${selectedNav === 'dashboard' ? ' tasks-app--dashboard' : ['tasks', 'projects', 'groups', 'notifications', 'settings'].includes(selectedNav) ? ' tasks-app--workspace' : ''}${christmasThemeEnabled ? ' tasks-app--christmas' : ''}`}>
      {christmasThemeEnabled && <ChristmasEffects />}
      {mobileNavOpen && (
        <button
          className="mobile-nav-backdrop"
          aria-label="Đóng menu điều hướng"
          onClick={() => setMobileNavOpen(false)}
        />
      )}
      <aside className={`tasks-sidebar${sidebarCollapsed ? ' tasks-sidebar--collapsed' : ''}${mobileNavOpen ? ' tasks-sidebar--open' : ''}`}>
        <a className="tasks-brand" href="/" aria-label="TaskFlow">
          <img className="tasks-brand-logo" src={taskflowLogo} alt="" />
          <span>TaskFlow</span>
        </a>
        <p className="sidebar-caption">KHÔNG GIAN CỦA BẠN</p>
        <button
          type="button"
          className="sidebar-collapse-toggle"
          aria-label={sidebarCollapsed ? 'Mở rộng menu' : 'Thu gọn menu'}
          aria-expanded={!sidebarCollapsed}
          title={sidebarCollapsed ? 'Mở rộng menu' : 'Thu gọn menu'}
          onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
        >
          <Icon name={sidebarCollapsed ? 'chevron-right' : 'chevron-left'} size={17} />
          <span>{sidebarCollapsed ? 'Mở rộng menu' : 'Thu gọn menu'}</span>
        </button>
        <nav className="sidebar-nav" aria-label="Điều hướng chính">
          {navItems.map((item) => (
            <button
              key={item.key}
              className={`sidebar-link${item.active ? ' sidebar-link--active' : ''}`}
              type="button"
              aria-label={
                sidebarCollapsed
                  ? item.key === 'notifications' && unreadNotificationCount > 0
                    ? `${item.label}, ${unreadNotificationCount} thông báo chưa đọc`
                    : item.label
                  : undefined
              }
              title={sidebarCollapsed ? item.label : undefined}
              aria-current={item.active ? 'page' : undefined}
              onClick={() => {
                if (item.key === 'dashboard') {
                  setSelectedNav('dashboard')
                  setMobileNavOpen(false)
                } else if (item.key === 'tasks' || item.key === 'projects' || item.key === 'groups' || item.key === 'notifications') {
                  setSelectedNav(item.key)
                  if (item.key === 'projects') {
                    setGroupToOpen(null)
                    setProjectToOpen(null)
                    setGroupNavigationKey((key) => key + 1)
                    window.history.pushState({}, '', '/projects')
                  }
                  if (item.key === 'groups') {
                    setGroupToOpen(null)
                    setProjectToOpen(null)
                    setGroupNavigationKey((key) => key + 1)
                    window.history.pushState({}, '', '/groups')
                  }
                  setMobileNavOpen(false)
                } else if (item.key === 'settings') {
                  setSelectedNav('settings')
                  window.history.pushState({}, '', '/settings')
                  setMobileNavOpen(false)
                }
              }}
            >
              <Icon name={item.icon} size={19} />
              <span>{item.label}</span>
              {item.key === 'notifications' && unreadNotificationCount > 0 && (
                <span className="invitation-count" aria-label={`${unreadNotificationCount} thông báo chưa đọc`}>{unreadNotificationCount}</span>
              )}
              {!item.active && !['dashboard', 'tasks', 'projects', 'groups', 'notifications', 'settings'].includes(item.key) && <span className="coming-soon">Sắp có</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-user">
          <div className="user-avatar" aria-hidden="true">
            {user.displayName.trim().slice(0, 1).toLocaleUpperCase('vi-VN')}
          </div>
          <div className="sidebar-user-info">
            <strong>{user.displayName}</strong>
            <span>{user.email}</span>
          </div>
          <button
            type="button"
            className="logout-button"
            onClick={onLogout}
            disabled={logoutBusy}
            aria-label="Đăng xuất"
            title="Đăng xuất"
          >
            <span aria-hidden="true">↗</span>
          </button>
        </div>
      </aside>

      {selectedNav === 'settings' ? (
        <SettingsPage
          user={user}
          theme={theme}
          onThemeChange={setTheme}
          onUserUpdate={onUserUpdate}
          christmasThemeEnabled={christmasThemeEnabled}
          onChristmasThemeChange={handleChristmasThemeChange}
          searchText={search}
          onSearchTextChange={setSearch}
          unreadNotificationCount={unreadNotificationCount}
          onOpenNotifications={() => setSelectedNav('notifications')}
          onSearchTasks={handleTaskSearch}
          onOpenNavigation={() => setMobileNavOpen(true)}
        />
      ) : selectedNav === 'dashboard' ? (
        <Dashboard
          user={user}
          unreadNotificationCount={unreadNotificationCount}
          christmasThemeEnabled={christmasThemeEnabled}
          onOpenTasks={() => setSelectedNav('tasks')}
          onSearchTasks={handleTaskSearch}
          onOpenProjects={() => {
            setGroupToOpen(null)
            setProjectToOpen(null)
            setGroupNavigationKey((key) => key + 1)
            setSelectedNav('projects')
            window.history.pushState({}, '', '/projects')
          }}
          onOpenNotifications={() => setSelectedNav('notifications')}
          onOpenGroup={(groupId, projectId) => {
            setGroupToOpen(groupId)
            setProjectToOpen(projectId)
            setGroupNavigationKey((key) => key + 1)
            setSelectedNav('groups')
            window.history.pushState(
              {},
              '',
              projectId
                ? `/groups/${encodeURIComponent(groupId)}/projects/${encodeURIComponent(projectId)}`
                : `/groups/${encodeURIComponent(groupId)}`,
            )
          }}
          onOpenNavigation={() => setMobileNavOpen(true)}
        />
      ) : selectedNav === 'groups' ? (
        <GroupManagement
          key={groupNavigationKey}
          user={user}
          searchText={search}
          onSearchTextChange={setSearch}
          unreadNotificationCount={unreadNotificationCount}
          onOpenNavigation={() => setMobileNavOpen(true)}
          onOpenNotifications={() => setSelectedNav('notifications')}
          onSearchTasks={handleTaskSearch}
          initialGroupId={groupToOpen}
          initialProjectId={projectToOpen}
          onBackToProjects={() => {
            window.history.pushState({}, '', '/projects')
            setSelectedNav('projects')
          }}
        />
      ) : selectedNav === 'notifications' ? (
        <NotificationCenter
          user={user}
          searchText={search}
          onSearchTextChange={setSearch}
          unreadNotificationCount={unreadNotificationCount}
          onUnreadCountChange={updateUnreadNotificationCount}
          onOpenGroup={openInvitedGroup}
          onOpenNavigation={() => setMobileNavOpen(true)}
          onOpenNotifications={() => setSelectedNav('notifications')}
          onSearchTasks={handleTaskSearch}
          onOpenProjects={() => {
            setSelectedNav('projects')
            window.history.pushState({}, '', '/projects')
          }}
        />
      ) : selectedNav === 'projects' ? (
        <PersonalProjects
          user={user}
          searchText={search}
          onSearchTextChange={setSearch}
          unreadNotificationCount={unreadNotificationCount}
          onOpenNotifications={() => setSelectedNav('notifications')}
          onSearchTasks={handleTaskSearch}
          onOpenNavigation={() => setMobileNavOpen(true)}
          onOpenCollaborativeProject={(project) => {
            if (!project.group_id) return
            setGroupToOpen(project.group_id)
            setProjectToOpen(project.id)
            setGroupNavigationKey((key) => key + 1)
            setSelectedNav('groups')
            window.history.pushState(
              {},
              '',
              `/groups/${encodeURIComponent(project.group_id)}/projects/${encodeURIComponent(project.id)}`,
            )
          }}
        />
      ) : (
        renderTasksPage()
      )}
    </div>
  )
}
