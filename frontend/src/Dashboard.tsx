import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  ArrowRight,
  Bell,
  CalendarDays,
  ChartNoAxesCombined,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  Clock3,
  FolderKanban,
  ListChecks,
  Plus,
  Search,
  Sparkles,
  TrendingUp,
  Zap,
} from 'lucide-react'
import dashboardBanner from '../../banner.png'
import cityBanner from '../../citybanner.png'
import aiMascot from '../../IconAI.png'
import './Dashboard.css'

type TaskStatus = 'todo' | 'in_progress' | 'done'
type TaskPriority = 'low' | 'medium' | 'high' | 'urgent'

interface DashboardTask {
  id: string
  title: string
  status: TaskStatus
  priority: TaskPriority
  due_at: string | null
  project_id: string | null
  group_id: string | null
  project_name: string | null
  group_name: string | null
  task_type: 'personal' | 'personal_project' | 'group' | 'group_project'
}

interface DashboardProject {
  id: string
  name: string
  status: 'active' | 'completed'
  start_date: string | null
  due_at: string | null
  group_id: string | null
  group_name: string | null
  project_type: 'personal' | 'group'
  active_task_count: number
  progress: number | null
}

interface DashboardActivity {
  id: string
  event_type: string
  created_at: string
  actor_name: string | null
  group_name: string
}

interface DashboardOverview {
  generatedAt: number
  user: { id: string; displayName: string }
  taskStats: {
    total: number
    todo: number
    in_progress: number
    done: number
    overdue: number
  }
  importantTasks: DashboardTask[]
  monthlyActivity: Array<{ month: string; created: number; completed: number }>
  projects: DashboardProject[]
  projectTotal: number
  projectPage: number
  projectPageSize: number
  recentActivities: DashboardActivity[]
}

interface User {
  id: string
  email: string
  displayName: string
}

interface DashboardProps {
  user: User
  unreadNotificationCount: number
  onOpenTasks: () => void
  onOpenProjects: () => void
  onOpenNotifications: () => void
  onOpenGroup: (groupId: string, projectId: string | null) => void
  onOpenNavigation: () => void
  onSearchTasks: (query: string) => void
}

const statusLabels: Record<TaskStatus, string> = {
  todo: 'Chưa bắt đầu',
  in_progress: 'Đang thực hiện',
  done: 'Hoàn thành',
}

const priorityLabels: Record<TaskPriority, string> = {
  low: 'Thấp',
  medium: 'Bình thường',
  high: 'Cao',
  urgent: 'Khẩn cấp',
}

const activityLabels: Record<string, string> = {
  group_invitation_created: 'Đã gửi lời mời tham gia nhóm',
  group_invitation_accepted: 'Đã chấp nhận lời mời vào nhóm',
  group_invitation_declined: 'Đã từ chối lời mời vào nhóm',
  group_invitation_revoked: 'Đã thu hồi lời mời vào nhóm',
  task_created: 'Đã tạo công việc',
  task_assignees_changed: 'Đã cập nhật người được giao',
  task_commented: 'Đã bình luận trong công việc',
  task_assignment_ended: 'Đã kết thúc lượt giao việc',
  group_member_left: 'Đã rời khỏi nhóm',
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

function formatDue(value: string | null) {
  if (!value) return 'Không có hạn'
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function formatActivityTime(value: string) {
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function formatProjectDate(value: string) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value)
  return new Intl.DateTimeFormat('vi-VN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date)
}

function formatMonth(value: string) {
  const [year, month] = value.split('-').map(Number)
  return new Intl.DateTimeFormat('vi-VN', { month: 'short' }).format(
    new Date(year, month - 1, 1),
  )
}

function getGreeting(hour: number) {
  if (hour < 12) return 'Chào buổi sáng'
  if (hour < 18) return 'Chào buổi chiều'
  return 'Chào buổi tối'
}

function getTaskTypeLabel(task: DashboardTask) {
  if (task.task_type === 'personal_project') return `Dự án cá nhân · ${task.project_name}`
  if (task.task_type === 'group_project') return `${task.group_name} · ${task.project_name}`
  if (task.task_type === 'group') return `Nhóm · ${task.group_name}`
  return 'Cá nhân'
}

export default function Dashboard({
  user,
  unreadNotificationCount,
  onOpenTasks,
  onOpenProjects,
  onOpenNotifications,
  onOpenGroup,
  onOpenNavigation,
  onSearchTasks,
}: DashboardProps) {
  const [overview, setOverview] = useState<DashboardOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [loadingMoreProjects, setLoadingMoreProjects] = useState(false)
  const [projectLoadError, setProjectLoadError] = useState('')
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [searchText, setSearchText] = useState('')

  const loadOverview = useCallback(async (signal: AbortSignal) => {
    setError('')
    try {
      const response = await fetch('/api/dashboard/overview', {
        credentials: 'include',
        cache: 'no-store',
        signal,
      })
      if (!response.ok) {
        throw new Error(await getApiError(response, 'Không thể tải Dashboard.'))
      }
      const result: DashboardOverview = await response.json()
      if (!signal.aborted) setOverview(result)
    } catch (loadError) {
      if (!signal.aborted) {
        setError(
          loadError instanceof Error
            ? loadError.message
            : 'Không thể kết nối máy chủ.',
        )
      }
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void Promise.resolve().then(() => loadOverview(controller.signal))
    return () => controller.abort()
  }, [loadOverview, reloadKey])

  async function loadMoreProjects() {
    if (
      !overview ||
      loadingMoreProjects ||
      overview.projects.length >= overview.projectTotal
    ) {
      return
    }

    setLoadingMoreProjects(true)
    setProjectLoadError('')
    try {
      const nextPage = overview.projectPage + 1
      const response = await fetch(
        `/api/dashboard/overview?projectPage=${nextPage}`,
        { credentials: 'include', cache: 'no-store' },
      )
      if (!response.ok) {
        throw new Error(await getApiError(response, 'Không thể tải thêm dự án.'))
      }
      const result: DashboardOverview = await response.json()
      setOverview((current) =>
        current
          ? {
              ...current,
              projects: [...current.projects, ...result.projects],
              projectTotal: result.projectTotal,
              projectPage: result.projectPage,
            }
          : result,
      )
    } catch (loadError) {
      setProjectLoadError(
        loadError instanceof Error
          ? loadError.message
          : 'Không thể tải thêm dự án.',
      )
    } finally {
      setLoadingMoreProjects(false)
    }
  }

  const stats = overview?.taskStats
  const currentTime = overview?.generatedAt ?? 0
  const chartTotal = stats ? stats.todo + stats.in_progress + stats.done : 0
  const chartBackground = stats && chartTotal > 0
    ? `conic-gradient(#6f8cff 0% ${stats.todo / chartTotal * 100}%, #a879ff ${stats.todo / chartTotal * 100}% ${(stats.todo + stats.in_progress) / chartTotal * 100}%, #35c99a ${(stats.todo + stats.in_progress) / chartTotal * 100}% 100%)`
    : undefined
  const maximumMonthlyCount = Math.max(
    1,
    ...(overview?.monthlyActivity.map((item) =>
      Math.max(item.created, item.completed),
    ) ?? []),
  )
  const projectsToShow = showAllProjects
    ? overview?.projects ?? []
    : overview?.projects.slice(0, 6) ?? []
  const statCards = stats
    ? [
        { label: 'Tổng công việc', value: stats.total, tone: 'blue', icon: <ListChecks /> },
        { label: 'Chưa bắt đầu', value: stats.todo, tone: 'purple', icon: <CircleDashed /> },
        { label: 'Đang thực hiện', value: stats.in_progress, tone: 'green', icon: <TrendingUp /> },
        { label: 'Đã hoàn thành', value: stats.done, tone: 'orange', icon: <CircleCheck /> },
      ]
    : []

  return (
    <main className="tasks-main dashboard-main">
      <header className="tasks-topbar">
        <button
          className="icon-button mobile-menu-button"
          type="button"
          aria-label="Mở menu điều hướng"
          onClick={onOpenNavigation}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <form
          className="dashboard-search"
          role="search"
          onSubmit={(event) => {
            event.preventDefault()
            onSearchTasks(searchText.trim())
          }}
        >
          <Search size={18} aria-hidden="true" />
          <input
            type="search"
            aria-label="Tìm công việc"
            placeholder="Tìm công việc của bạn..."
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
          <button type="submit" aria-label="Tìm công việc">
            <ArrowRight size={17} />
          </button>
        </form>
        <div className="dashboard-header-actions">
          <button
            className="dashboard-header-icon"
            type="button"
            aria-label={
              unreadNotificationCount
                ? `Mở thông báo, ${unreadNotificationCount} thông báo chưa đọc`
                : 'Mở thông báo'
            }
            onClick={onOpenNotifications}
          >
            <Bell size={19} />
            {unreadNotificationCount > 0 && (
              <span className="dashboard-notification-count">{unreadNotificationCount}</span>
            )}
          </button>
          <div className="dashboard-profile">
            <div className="dashboard-profile-avatar" aria-hidden="true">
              {user.displayName.trim().slice(0, 1).toLocaleUpperCase('vi-VN')}
            </div>
            <div>
              <strong>{user.displayName}</strong>
              <span>Không gian cá nhân</span>
            </div>
          </div>
        </div>
      </header>

      <div className="tasks-content dashboard-content">
        <section className="dashboard-welcome">
          <img className="dashboard-hero-image" src={dashboardBanner} alt="" />
          <div className="dashboard-welcome-copy">
            <span className="dashboard-greeting-pill">
              <i />{overview ? getGreeting(new Date(currentTime).getHours()) : 'Chào mừng đến với TaskFlow'}
            </span>
            <h1>Công việc của tôi <span aria-hidden="true">👋</span></h1>
            <p>Cùng TaskFlow biến kế hoạch thành hiện thực, từng bước một.</p>
            <div className="dashboard-welcome-actions">
              <button className="button button--primary" type="button" onClick={onOpenTasks}>
                <ListChecks size={17} /> Xem công việc <ArrowRight size={16} />
              </button>
              {stats && stats.overdue > 0 && (
                <span className="dashboard-overdue-note">
                  <CircleAlert size={15} /> {stats.overdue} công việc quá hạn
                </span>
              )}
            </div>
            <span className="dashboard-hero-date">
              <CalendarDays size={15} />
              {overview
                ? new Intl.DateTimeFormat('vi-VN', {
                    weekday: 'long',
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  }).format(currentTime)
                : 'Đang cập nhật ngày hiện tại…'}
            </span>
          </div>
          <div className="dashboard-hero-decoration" aria-hidden="true">
            <span className="dashboard-orbit dashboard-orbit--one" />
            <span className="dashboard-orbit dashboard-orbit--two" />
            <span className="dashboard-hero-dot" />
          </div>
        </section>

        {error ? (
          <section className="dashboard-error" role="alert">
            <div>
              <h2>Không thể tải dữ liệu Dashboard</h2>
              <p>{error}</p>
            </div>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                setLoading(true)
                setReloadKey((key) => key + 1)
              }}
            >
              Thử tải lại
            </button>
          </section>
        ) : (
          <>
            <section className="dashboard-stat-grid" aria-label="Thống kê công việc">
              {loading || !stats ? (
                Array.from({ length: 4 }, (_, index) => (
                  <div className="dashboard-stat-card dashboard-skeleton" key={index} />
                ))
              ) : (
                statCards.map((item) => (
                  <button
                    className={`dashboard-stat-card dashboard-stat-card--${item.tone}`}
                    key={item.label}
                    type="button"
                    onClick={onOpenTasks}
                  >
                    <span className="dashboard-stat-icon" aria-hidden="true">{item.icon}</span>
                    <span className="dashboard-stat-label">{item.label}</span>
                    <strong>{item.value.toLocaleString('vi-VN')}</strong>
                    <span className="dashboard-stat-caption">Trong tất cả không gian</span>
                  </button>
                ))
              )}
            </section>

            <div className="dashboard-primary-grid">
              <section className="dashboard-panel dashboard-tasks-panel">
                <div className="dashboard-panel-heading">
                  <div>
                    <p className="section-eyebrow">CẦN CHÚ Ý</p>
                    <h2><ListChecks size={19} /> Công việc cần chú ý</h2>
                  </div>
                  <button type="button" className="dashboard-text-button" onClick={onOpenTasks}>
                    Xem tất cả <ArrowRight size={14} />
                  </button>
                </div>
                {loading ? (
                  <div className="dashboard-task-skeletons" aria-label="Đang tải công việc">
                    {Array.from({ length: 4 }, (_, index) => (
                      <div className="dashboard-task-skeleton" key={index} />
                    ))}
                  </div>
                ) : overview?.importantTasks.length ? (
                  <div className="dashboard-task-list">
                    {overview.importantTasks.map((task) => {
                      const overdue = Boolean(
                        task.due_at && Date.parse(task.due_at) < currentTime,
                      )
                      const upcoming = Boolean(
                        task.due_at &&
                        !overdue &&
                        new Date(task.due_at).getTime() <
                          currentTime + 7 * 24 * 60 * 60 * 1000,
                      )
                      return (
                        <article className="dashboard-task-row" key={task.id}>
                          <div className={`dashboard-task-marker dashboard-task-marker--${task.status}`} />
                          <div className="dashboard-task-info">
                            <strong>{task.title}</strong>
                            <span>{getTaskTypeLabel(task)}</span>
                          </div>
                          <div className="dashboard-task-meta">
                            <span className={`dashboard-status dashboard-status--${task.status}`}>
                              {statusLabels[task.status]}
                            </span>
                            <span className={`dashboard-priority dashboard-priority--${task.priority}`}>
                              {priorityLabels[task.priority]}
                            </span>
                            <span className={overdue ? 'dashboard-due dashboard-due--overdue' : 'dashboard-due'}>
                              {overdue ? 'Quá hạn · ' : upcoming ? 'Sắp đến hạn · ' : ''}
                              {formatDue(task.due_at)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="dashboard-row-action"
                            onClick={() =>
                              task.group_id
                                ? onOpenGroup(task.group_id, task.project_id)
                                : onOpenTasks()
                            }
                          >
                            Mở
                          </button>
                        </article>
                      )
                    })}
                  </div>
                ) : (
                  <div className="dashboard-empty">
                    <strong>Không có công việc cần chú ý</strong>
                    <p>Các công việc đang hoạt động sẽ xuất hiện tại đây.</p>
                    <button type="button" className="button button--secondary" onClick={onOpenTasks}>
                      Mở danh sách công việc
                    </button>
                  </div>
                )}
              </section>

              <section className="dashboard-panel dashboard-status-panel">
                <div className="dashboard-panel-heading">
                  <div>
                    <p className="section-eyebrow">PHÂN BỐ</p>
                    <h2><CircleDashed size={19} /> Trạng thái công việc</h2>
                  </div>
                </div>
                {loading ? (
                  <div className="dashboard-chart-skeleton" />
                ) : chartTotal > 0 && stats ? (
                  <div className="dashboard-status-chart">
                    <div className="dashboard-donut" style={{ background: chartBackground }}>
                      <strong>{chartTotal}</strong>
                      <span>công việc</span>
                    </div>
                    <ul className="dashboard-legend">
                      <li><span className="dashboard-legend-dot dashboard-legend-dot--todo" />Chưa bắt đầu <strong>{stats.todo}</strong></li>
                      <li><span className="dashboard-legend-dot dashboard-legend-dot--progress" />Đang thực hiện <strong>{stats.in_progress}</strong></li>
                      <li><span className="dashboard-legend-dot dashboard-legend-dot--done" />Hoàn thành <strong>{stats.done}</strong></li>
                    </ul>
                  </div>
                ) : (
                  <div className="dashboard-chart-empty">
                    <span aria-hidden="true">◌</span>
                    <p>Chưa có dữ liệu công việc để thống kê.</p>
                  </div>
                )}
              </section>
            </div>

            <div className="dashboard-secondary-grid">
              <section className="dashboard-panel dashboard-monthly-panel">
                <div className="dashboard-panel-heading">
                  <div>
                    <p className="section-eyebrow">6 THÁNG GẦN ĐÂY</p>
                    <h2><ChartNoAxesCombined size={19} /> Công việc phát sinh và hoàn thành</h2>
                  </div>
                </div>
                {loading ? (
                  <div className="dashboard-monthly-skeleton" />
                ) : overview?.monthlyActivity.some((item) => item.created || item.completed) ? (
                  <>
                    <div className="dashboard-bar-legend">
                      <span><i className="dashboard-bar-dot dashboard-bar-dot--created" />Phát sinh</span>
                      <span><i className="dashboard-bar-dot dashboard-bar-dot--completed" />Hoàn thành</span>
                    </div>
                    <div className="dashboard-monthly-chart" role="img" aria-label="Số công việc phát sinh và hoàn thành trong sáu tháng gần đây">
                      {overview.monthlyActivity.map((month) => (
                        <div className="dashboard-month-column" key={month.month}>
                          <div className="dashboard-bars">
                            <div
                              className="dashboard-bar dashboard-bar--created"
                              style={{ height: `${month.created ? Math.max(3, month.created / maximumMonthlyCount * 100) : 0}%` }}
                              title={`Phát sinh: ${month.created}`}
                            />
                            <div
                              className="dashboard-bar dashboard-bar--completed"
                              style={{ height: `${month.completed ? Math.max(3, month.completed / maximumMonthlyCount * 100) : 0}%` }}
                              title={`Hoàn thành: ${month.completed}`}
                            />
                          </div>
                          <span>{formatMonth(month.month)}</span>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <div className="dashboard-chart-empty dashboard-monthly-empty">
                    <p>Chưa có đủ dữ liệu hoạt động trong sáu tháng gần đây.</p>
                  </div>
                )}
              </section>

              <section className="dashboard-panel dashboard-activity-panel">
                <div className="dashboard-panel-heading">
                  <div>
                    <p className="section-eyebrow">CẬP NHẬT MỚI</p>
                    <h2><Activity size={19} /> Hoạt động gần đây</h2>
                  </div>
                </div>
                {loading ? (
                  <div className="dashboard-task-skeletons" aria-label="Đang tải hoạt động">
                    {Array.from({ length: 3 }, (_, index) => (
                      <div className="dashboard-task-skeleton" key={index} />
                    ))}
                  </div>
                ) : overview?.recentActivities.length ? (
                  <ul className="dashboard-activity-list">
                    {overview.recentActivities.map((activity) => (
                      <li key={activity.id}>
                        <span className="dashboard-activity-dot" />
                        <div>
                          <strong>{activity.actor_name ?? 'Thành viên'}</strong>
                          <p>{activityLabels[activity.event_type] ?? 'Đã cập nhật hoạt động trong nhóm'}</p>
                          <span className="dashboard-activity-time">
                            <Clock3 size={12} />
                            {activity.group_name} · {formatActivityTime(activity.created_at)}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="dashboard-empty dashboard-empty--compact">
                    <strong>Chưa có hoạt động gần đây</strong>
                    <p>Hoạt động nhóm sẽ được ghi nhận tại đây.</p>
                  </div>
                )}
              </section>
            </div>

            <div className="dashboard-projects-ai-grid">
            <section className="dashboard-panel dashboard-project-panel">
              <div className="dashboard-panel-heading">
                <div>
                  <p className="section-eyebrow">THEO DÕI TIẾN ĐỘ</p>
                  <h2><FolderKanban size={19} /> Dự án của tôi</h2>
                </div>
                {overview && overview.projectTotal > 6 && (
                  <button
                    type="button"
                    className="dashboard-text-button"
                    onClick={() => {
                      if (showAllProjects) {
                        setShowAllProjects(false)
                      } else {
                        setShowAllProjects(true)
                        void loadMoreProjects()
                      }
                    }}
                    aria-expanded={showAllProjects}
                  >
                    {showAllProjects ? 'Thu gọn' : `Xem tất cả (${overview.projectTotal})`}
                  </button>
                )}
              </div>
              {loading ? (
                <div className="dashboard-project-grid">
                  {Array.from({ length: 3 }, (_, index) => (
                    <div className="dashboard-project-skeleton" key={index} />
                  ))}
                </div>
              ) : overview?.projects.length ? (
                <div className="dashboard-project-grid">
                  {projectsToShow.map((project) => (
                    <article className="dashboard-project-card" key={project.id}>
                      <div className="dashboard-project-card-heading">
                        <span className={`dashboard-project-kind dashboard-project-kind--${project.project_type}`}>
                          {project.project_type === 'personal' ? 'Cá nhân' : 'Nhóm'}
                        </span>
                        <span className={`dashboard-project-state dashboard-project-state--${project.status}`}>
                          {project.status === 'completed' ? 'Hoàn thành' : 'Đang hoạt động'}
                        </span>
                      </div>
                      <h3>{project.name}</h3>
                      {project.group_name && <p className="dashboard-project-group">{project.group_name}</p>}
                      <div className="dashboard-project-progress">
                        <div className="dashboard-project-progress-label">
                          <span>Tiến độ</span>
                          <strong>{project.progress === null ? 'Chưa có dữ liệu' : `${project.progress}%`}</strong>
                        </div>
                        {project.progress !== null && (
                          <div
                            className="dashboard-progress-track"
                            role="progressbar"
                            aria-label={`Tiến độ ${project.name}`}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={project.progress}
                          >
                            <span style={{ width: `${project.progress}%` }} />
                          </div>
                        )}
                      </div>
                      <div className="dashboard-project-footer">
                        <span>{project.active_task_count} công việc hoạt động</span>
                        <span>
                          {project.start_date ? formatProjectDate(project.start_date) : 'Chưa bắt đầu'}
                          {' · '}
                          {project.due_at ? formatProjectDate(project.due_at) : 'Không có hạn'}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="dashboard-project-open"
                        onClick={() =>
                          project.group_id
                            ? onOpenGroup(project.group_id, project.id)
                            : onOpenProjects()
                        }
                      >
                        Mở dự án <ArrowRight size={15} />
                      </button>
                    </article>
                  ))}
                  <button
                    className="dashboard-project-create"
                    type="button"
                    onClick={onOpenProjects}
                  >
                    <span className="dashboard-project-create-icon"><Plus size={19} /></span>
                    <strong>Tạo dự án mới</strong>
                    <span>Bắt đầu dự án tiếp theo của bạn</span>
                    <ArrowRight className="dashboard-project-create-arrow" size={16} />
                  </button>
                </div>
              ) : (
                <div className="dashboard-empty">
                  <strong>Chưa có dự án nào</strong>
                  <p>Dự án bạn sở hữu hoặc được cấp quyền sẽ xuất hiện tại đây.</p>
                  <button type="button" className="button button--secondary" onClick={onOpenProjects}>
                    Mở danh sách dự án
                  </button>
                </div>
              )}
              {showAllProjects && overview && overview.projects.length < overview.projectTotal && (
                <div className="dashboard-project-pagination">
                  <span>
                    Hiển thị {overview.projects.length} / {overview.projectTotal} dự án
                  </span>
                  <button
                    type="button"
                    className="button button--secondary"
                    disabled={loadingMoreProjects}
                    onClick={() => void loadMoreProjects()}
                  >
                    {loadingMoreProjects ? 'Đang tải…' : `Xem thêm ${overview.projectPageSize} dự án`}
                  </button>
                </div>
              )}
              {projectLoadError && (
                <div className="dashboard-project-load-error" role="alert">
                  <span>{projectLoadError}</span>
                  <button
                    type="button"
                    className="dashboard-text-button"
                    onClick={() => void loadMoreProjects()}
                  >
                    Thử lại
                  </button>
                </div>
              )}
            </section>
            <aside className="dashboard-ai-card">
              <img className="dashboard-ai-city" src={cityBanner} alt="" />
              <div className="dashboard-ai-card-copy">
                <span className="dashboard-ai-kicker"><Sparkles size={15} /> TASKFLOW AI</span>
                <h2>Trợ lý AI TaskFlow</h2>
                <p>Gợi ý kế hoạch, phân tích công việc và giúp bạn tập trung vào điều quan trọng.</p>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('taskflow-open-ai'))}
                >
                  Trò chuyện ngay <ArrowRight size={15} />
                </button>
              </div>
              <img className="dashboard-ai-mascot" src={aiMascot} alt="" />
              <span className="dashboard-ai-glow" aria-hidden="true"><Zap size={17} /></span>
            </aside>
            </div>
          </>
        )}
      </div>
    </main>
  )
}
