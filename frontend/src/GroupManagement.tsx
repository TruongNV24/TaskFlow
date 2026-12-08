import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ProjectTeams from './ProjectTeams.js'
import TaskTeamAssignments, { type ProjectTeamSummary } from './TaskTeamAssignments.js'
import { localDateTimeToTimestamp, taskScheduleValidationError } from './task-time.js'
import WorkspaceTopbar from './WorkspaceTopbar.js'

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
  inviter_name: string
  created_at: string
  expires_at: string
  accepted_at: string | null
  revoked_at: string | null
  declined_at: string | null
}

interface ProjectTeamInvitation {
  id: string
  project_id: string
  team_id: string
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'
  expires_at: string
  created_at: string
  project_name: string
}

interface GroupProject {
  id: string
  name: string
  description: string | null
  created_by_user_id: string
  created_at: string
  updated_at: string
  archived_at: string | null
  start_date: string | null
  due_at: string | null
  status: 'active' | 'completed'
  completed_at: string | null
  task_total: number
  task_completed: number
  progress: number | null
  is_project_manager?: boolean
  role?: 'admin' | 'member'
}

interface GroupTask {
  id: string
  title: string
  description: string | null
  status: 'todo' | 'in_progress' | 'done' | 'cancelled'
  priority: 'low' | 'medium' | 'high' | 'urgent'
  start_date: string | null
  started_at: string | null
  due_at: string | null
  created_at: string
  created_by_user_id: string
  creator_name: string
  project_id: string | null
  parent_task_id: string | null
  child_count: number
  assignees: Array<{
    id: string
    email: string
    display_name: string
    status: 'assigned' | 'in_progress' | 'completed' | 'blocked'
    assigned_at: string | null
    team_id: string | null
    assignment_kind: 'direct' | 'team'
  }>
  team_assignments?: Array<{
    id: string
    task_id: string
    team_id: string
    status: 'PENDING' | 'ACCEPTED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED'
    assigned_at: string
    accepted_at: string | null
    completed_at: string | null
    cancelled_at: string | null
    released_at: string | null
  }>
}

interface ProjectMember {
  id: string
  email: string
  display_name: string
  role: 'admin' | 'member'
  joined_at: string
  left_at?: string | null
  is_project_manager?: boolean
  is_active_project_team_member?: boolean
}

interface ProjectTeamMember {
  user_id: string
  display_name: string
  email: string
  left_at: string | null
}

interface ProjectAccessInvitation {
  id: string
  invitee_user_id: string
  email: string
  display_name: string
  role: 'admin' | 'member'
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'CANCELLED'
  expires_at: string
}

interface GroupActivity {
  id: string
  event_type: string
  target_type: string
  target_id: string | null
  metadata: Record<string, unknown>
  created_at: string
  actor_name: string | null
}

interface TaskComment {
  id: string
  body: string
  created_at: string
  author_id: string
  author_name: string
  author_email: string
}

interface TaskForm {
  title: string
  description: string
  priority: GroupTask['priority']
  startDate: string
  dueAt: string
  assigneeUserIds: string[]
  assignmentKind: 'none' | 'direct' | 'team'
  teamId: string
}

const emptyTaskForm: TaskForm = {
  title: '',
  description: '',
  priority: 'medium',
  startDate: '',
  dueAt: '',
  assigneeUserIds: [],
  assignmentKind: 'none',
  teamId: '',
}

function updateAssigneeSelection(
  current: string[],
  userId: string,
  selected: boolean,
): string[] {
  const next = new Set(current)
  if (selected) next.add(userId)
  else next.delete(userId)
  return [...next]
}

function nearestActiveTeamAssignment(
  task: GroupTask,
  tasksById: Map<string, GroupTask>,
) {
  let current: GroupTask | undefined = task
  while (current) {
    const assignment = current.team_assignments?.find((item) =>
      item.task_id === current?.id &&
      item.released_at === null &&
      ['ACCEPTED', 'IN_PROGRESS'].includes(item.status),
    )
    if (assignment) return assignment
    current = current.parent_task_id
      ? tasksById.get(current.parent_task_id)
      : undefined
  }
  return undefined
}

function taskTeamAssignmentsLeader(
  task: GroupTask,
  projectTeams: ProjectTeamSummary[],
  userId: string,
  tasksById: Map<string, GroupTask>,
): boolean {
  const assignment = nearestActiveTeamAssignment(task, tasksById)
  if (!assignment) return false
  const team = projectTeams.find((item) =>
    item.team_id === assignment.team_id &&
    item.project_team_leader_user_id === userId,
  )
  const responsibility = tasksById.get(assignment.task_id)?.assignees.some((assignee) =>
    assignee.id === userId &&
    assignee.team_id === assignment.team_id &&
    assignee.assignment_kind === 'team' &&
    ['assigned', 'in_progress'].includes(assignee.status),
  )
  return Boolean(team && responsibility)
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
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const [year, month, day] = value.slice(0, 10).split('-').map(Number)
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(dateOnly ? new Date(year, month - 1, day) : new Date(value))
}

function dateInputValue(value: string | null) {
  return value ? value.slice(0, 10) : ''
}

function dateTimeInputValue(value: string | null) {
  if (!value) return ''
  const date = new Date(value)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
}

function localDateTimeMinimum() {
  const date = new Date()
  date.setSeconds(0, 0)
  date.setMinutes(date.getMinutes() + 1)
  return dateTimeInputValue(date.toISOString())
}

function utcDateKey() {
  return new Date().toISOString().slice(0, 10)
}

const taskStatusLabels: Record<GroupTask['status'], string> = {
  todo: 'Chưa bắt đầu',
  in_progress: 'Đang thực hiện',
  done: 'Hoàn thành',
  cancelled: 'Đã hủy',
}

const taskPriorityLabels: Record<GroupTask['priority'], string> = {
  low: 'Thấp',
  medium: 'Bình thường',
  high: 'Cao',
  urgent: 'Khẩn cấp',
}

const assignmentStatusLabels: Record<GroupTask['assignees'][number]['status'], string> = {
  assigned: 'Chưa bắt đầu',
  in_progress: 'Đang làm',
  completed: 'Hoàn thành',
  blocked: 'Bị chặn',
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

function getGroupRoute(pathname: string): { groupId: string; projectId?: string } | null {
  const projectMatch = pathname.match(/^\/groups\/([^/]+)\/projects\/([^/]+)\/?$/)
  if (projectMatch?.[1] && projectMatch[2]) {
    return {
      groupId: decodeURIComponent(projectMatch[1]),
      projectId: decodeURIComponent(projectMatch[2]),
    }
  }

  const groupMatch = pathname.match(/^\/groups\/([^/]+)\/?$/)
  return groupMatch?.[1]
    ? { groupId: decodeURIComponent(groupMatch[1]) }
    : null
}

function TaskActionMenu({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ left: 0, top: 0, maxHeight: 0, ready: false })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open) return

    function updatePosition() {
      const trigger = triggerRef.current
      const menu = menuRef.current
      if (!trigger || !menu) return

      const anchor = trigger.getBoundingClientRect()
      if (anchor.bottom <= 0 || anchor.top >= window.innerHeight) {
        setOpen(false)
        return
      }

      const gap = 4
      const margin = 8
      const above = Math.max(0, anchor.top - gap - margin)
      const below = Math.max(0, window.innerHeight - anchor.bottom - gap - margin)
      const openAbove = below < menu.scrollHeight && above > below
      const availableHeight = openAbove ? above : below
      const menuHeight = Math.min(menu.scrollHeight, availableHeight)
      const left = Math.max(
        margin,
        Math.min(anchor.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - margin),
      )
      const top = openAbove
        ? anchor.top - gap - menuHeight
        : anchor.bottom + gap

      setPosition({ left, top, maxHeight: availableHeight, ready: true })
    }

    function closeFromOutside(event: PointerEvent) {
      const target = event.target
      if (
        target instanceof Node &&
        !triggerRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false)
      }
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
    }

    updatePosition()
    menuRef.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    document.addEventListener('pointerdown', closeFromOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
      document.removeEventListener('pointerdown', closeFromOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="task-action-trigger"
        aria-label={`Thao tác cho ${label}`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => {
          if (!open) setPosition((current) => ({ ...current, ready: false }))
          setOpen((current) => !current)
        }}
      >
        ⋯
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          className="task-action-menu"
          role="group"
          aria-label={`Thao tác cho ${label}`}
          style={{
            left: position.left,
            top: position.top,
            maxHeight: position.maxHeight,
            visibility: position.ready ? 'visible' : 'hidden',
          }}
          onClick={(event) => {
            if (event.target instanceof HTMLButtonElement) setOpen(false)
          }}
        >
          <div className="task-action-menu__items">{children}</div>
        </div>,
        document.body,
      )}
    </>
  )
}

export default function GroupManagement({
  user,
  searchText,
  onSearchTextChange,
  unreadNotificationCount,
  onOpenNavigation,
  onOpenNotifications,
  onSearchTasks,
  initialGroupId,
  initialProjectId,
  onBackToProjects,
}: {
  user: User
  searchText: string
  onSearchTextChange: (value: string) => void
  unreadNotificationCount: number
  onOpenNavigation: () => void
  onOpenNotifications: () => void
  onSearchTasks: (query: string) => void
  initialGroupId?: string | null
  initialProjectId?: string | null
  onBackToProjects: () => void
}) {
  const [groups, setGroups] = useState<GroupSummary[]>([])
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(initialGroupId ?? null)
  const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null)
  const [members, setMembers] = useState<GroupMember[]>([])
  const [projects, setProjects] = useState<GroupProject[]>([])
  const [invitations, setInvitations] = useState<GroupInvitation[]>([])
  const [projectTeamInvitations, setProjectTeamInvitations] = useState<ProjectTeamInvitation[]>([])
  const [projectTeamInvitationMemberIds, setProjectTeamInvitationMemberIds] = useState<Record<string, string[]>>({})
  const [groupTasks, setGroupTasks] = useState<GroupTask[]>([])
  const [selectedProject, setSelectedProject] = useState<GroupProject | null>(null)
  const [projectMembers, setProjectMembers] = useState<ProjectMember[]>([])
  const [projectTeamMembers, setProjectTeamMembers] = useState<Record<string, ProjectTeamMember[]>>({})
  const [projectAccessInvitations, setProjectAccessInvitations] = useState<ProjectAccessInvitation[]>([])
  const [projectInviteEmail, setProjectInviteEmail] = useState('')
  const [projectInviteRole, setProjectInviteRole] = useState<'admin' | 'member'>('member')
  const [projectInviteBusy, setProjectInviteBusy] = useState(false)
  const [projectTeams, setProjectTeams] = useState<ProjectTeamSummary[]>([])
  const [newProjectMemberRole, setNewProjectMemberRole] = useState<'admin' | 'member'>('member')
  const [projectTasks, setProjectTasks] = useState<GroupTask[]>([])
  const [activities, setActivities] = useState<GroupActivity[]>([])
  const [projectTab, setProjectTab] = useState<'overview' | 'tasks' | 'teams' | 'members' | 'activity'>('overview')
  const [showArchivedTasks, setShowArchivedTasks] = useState(false)
  const [showArchivedProjects, setShowArchivedProjects] = useState(false)
  const [projectTaskSearch, setProjectTaskSearch] = useState('')
  const [projectTaskStatus, setProjectTaskStatus] = useState('')
  const [projectForm, setProjectForm] = useState({ name: '', description: '', startDate: '', dueAt: '' })
  const [showProjectForm, setShowProjectForm] = useState(false)
  const [savingProject, setSavingProject] = useState(false)
  const [taskForm, setTaskForm] = useState<TaskForm>(emptyTaskForm)
  const [taskEditorMode, setTaskEditorMode] = useState<'create' | 'edit' | 'assign' | null>(null)
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null)
  const [parentTaskId, setParentTaskId] = useState<string | null>(null)
  const taskEditorRef = useRef<HTMLElement>(null)
  const savingTaskRef = useRef(false)
  const [collapsedTaskIds, setCollapsedTaskIds] = useState<string[]>([])
  const [savingTask, setSavingTask] = useState(false)
  const [loadingTeamMembers, setLoadingTeamMembers] = useState(false)
  const [updatingAssignmentIds, setUpdatingAssignmentIds] = useState<string[]>([])
  const [commentTask, setCommentTask] = useState<GroupTask | null>(null)
  const [taskComments, setTaskComments] = useState<TaskComment[]>([])
  const [commentBody, setCommentBody] = useState('')
  const [commentError, setCommentError] = useState('')
  const [commentLoading, setCommentLoading] = useState(false)
  const [commentSubmitting, setCommentSubmitting] = useState(false)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [detailLoading, setDetailLoading] = useState(Boolean(initialGroupId))
  const [detailError, setDetailError] = useState('')
  const [tab, setTab] = useState<'overview' | 'tasks' | 'projects' | 'members' | 'activity'>('overview')
  const [groupForm, setGroupForm] = useState({ name: '', description: '' })
  const [inviteForm, setInviteForm] = useState({ email: '', role: 'member' as GroupSummary['role'] })
  const [creatingGroup, setCreatingGroup] = useState(false)
  const [savingGroup, setSavingGroup] = useState(false)
  const [sendingInvite, setSendingInvite] = useState(false)
  const [inviteUrl, setInviteUrl] = useState('')
  const [toast, setToast] = useState('')
  const [renderTime] = useState(() => Date.now())

  const closeTaskEditor = useCallback(() => {
    if (savingTaskRef.current) return
    setTaskEditorMode(null)
    setEditingTaskId(null)
    setParentTaskId(null)
    setDetailError('')
  }, [])

  useEffect(() => {
    if (!taskEditorMode) return

    const previousBodyOverflow = document.body.style.overflow
    const previousDocumentOverflow = document.documentElement.style.overflow
    const previousScrollX = window.scrollX
    const previousScrollY = window.scrollY
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    const modal = taskEditorRef.current

    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    const initialFocus = modal?.querySelector<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])',
    )
    ;(initialFocus ?? modal)?.focus({ preventScroll: true })

    function handleTaskEditorKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!savingTaskRef.current) closeTaskEditor()
        return
      }
      if (event.key !== 'Tab' || !modal) return

      const focusable = modal.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])',
      )
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!first || !last) {
        event.preventDefault()
        modal.focus({ preventScroll: true })
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', handleTaskEditorKeyDown)
    return () => {
      document.removeEventListener('keydown', handleTaskEditorKeyDown)
      document.body.style.overflow = previousBodyOverflow
      document.documentElement.style.overflow = previousDocumentOverflow
      window.scrollTo(previousScrollX, previousScrollY)
      previousFocus?.focus({ preventScroll: true })
    }
  }, [closeTaskEditor, taskEditorMode])

  const currentRole = groupDetail?.role ?? 'member'
  const canManageGroup = currentRole === 'owner' || currentRole === 'admin'
  const canTransferOwner = currentRole === 'owner'
  const projectCanManage =
    selectedProject?.is_project_manager === true ||
    canManageGroup ||
    selectedProject?.role === 'admin'
  const independentProjectMembers = projectMembers.filter((member) =>
    member.left_at == null && member.is_active_project_team_member !== true,
  )
  const availableProjectTeams = projectTeams.filter((team) =>
    team.project_id === selectedProject?.id &&
    team.left_at === null &&
    team.project_team_leader_user_id !== null,
  )

  async function loadGroups() {
    try {
      const loadedGroups = await fetchGroups()
      setListError('')
      setGroups(loadedGroups)
    } catch (error) {
      setListError(error instanceof Error ? error.message : 'Không thể kết nối máy chủ.')
    }
  }

  const loadGroupDetail = useCallback(async (groupId: string, showLoading = true) => {
    if (showLoading) {
      setDetailLoading(true)
      setDetailError('')
    }
    try {
      const [groupResponse, membersResponse, projectsResponse, invitationsResponse, teamInvitationsResponse, tasksResponse, activityResponse] = await Promise.all([
        fetch(`/api/groups/${groupId}`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/members`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/projects?archived=${showArchivedProjects}`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/invitations`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/project-team-invitations`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/tasks?archived=${showArchivedTasks}`, { credentials: 'include' }),
        fetch(`/api/groups/${groupId}/activity`, { credentials: 'include' }),
      ])

      const groupResult: { group: GroupDetail } | null = groupResponse.ok ? await groupResponse.json() : null
      const membersResult: { members: GroupMember[] } | null = membersResponse.ok ? await membersResponse.json() : null
      const projectsResult: { projects: GroupProject[] } | null = projectsResponse.ok ? await projectsResponse.json() : null
      const invitationsResult: { invitations: GroupInvitation[] } | null = invitationsResponse.ok ? await invitationsResponse.json() : null
      const teamInvitationsResult: { invitations: ProjectTeamInvitation[] } | null =
        teamInvitationsResponse.ok ? await teamInvitationsResponse.json() : null
      const tasksResult: { tasks: GroupTask[] } | null = tasksResponse.ok ? await tasksResponse.json() : null
      const activityResult: { activities: GroupActivity[] } | null = activityResponse.ok ? await activityResponse.json() : null

      if (!groupResponse.ok) {
        throw new Error(await readApiError(groupResponse, 'Không thể tải thông tin nhóm.'))
      }
      if (!membersResponse.ok || !projectsResponse.ok || !teamInvitationsResponse.ok ||
        !tasksResponse.ok || !activityResponse.ok) {
        const failed = [membersResponse, projectsResponse, teamInvitationsResponse, tasksResponse, activityResponse].find((item) => !item.ok)
        throw new Error(failed ? await readApiError(failed, 'Không thể tải đầy đủ dữ liệu nhóm.') : 'Không thể tải đầy đủ dữ liệu nhóm.')
      }

      setGroupDetail(groupResult?.group ?? null)
      setMembers(membersResult?.members ?? [])
      setProjects(projectsResult?.projects ?? [])
      setInvitations(invitationsResult?.invitations ?? [])
      setProjectTeamInvitations(teamInvitationsResult?.invitations ?? [])
      setGroupTasks(tasksResult?.tasks ?? [])
      setActivities(activityResult?.activities ?? [])
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tải dữ liệu nhóm.')
    } finally {
      setDetailLoading(false)
    }
  }, [showArchivedProjects, showArchivedTasks])

  const loadProject = useCallback(async (projectId: string, groupId = selectedGroupId) => {
    setDetailLoading(true)
    setDetailError('')
    try {
      const projectResponse = await fetch(`/api/projects/${projectId}`, { credentials: 'include' })
      if (!projectResponse.ok) {
        throw new Error(await readApiError(projectResponse, 'Không thể tải project.'))
      }
      const projectResult: { project: GroupProject & { group_id: string | null } } =
        await projectResponse.json()
      const projectGroupId = projectResult.project.group_id ?? groupId
      if (!projectGroupId) {
        throw new Error('Không xác định được nhóm chứa project.')
      }
      setSelectedGroupId(projectGroupId)
      setSelectedProject(projectResult.project)
      window.history.replaceState(
        {},
        '',
        `/groups/${encodeURIComponent(projectGroupId)}/projects/${encodeURIComponent(projectId)}`,
      )
      const [membersResponse, tasksResponse, activityResponse, teamsResponse] = await Promise.all([
        fetch(`/api/projects/${projectId}/members`, { credentials: 'include' }),
        fetch(`/api/groups/${projectGroupId}/tasks?projectId=${encodeURIComponent(projectId)}&archived=${showArchivedTasks}`, { credentials: 'include' }),
        fetch(`/api/groups/${projectGroupId}/activity?projectId=${encodeURIComponent(projectId)}`, { credentials: 'include' }),
        fetch(`/api/groups/${projectGroupId}/projects/${projectId}/teams`, { credentials: 'include' }),
      ])
      for (const response of [membersResponse, tasksResponse, activityResponse, teamsResponse]) {
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tải đầy đủ dữ liệu project.'))
        }
      }
      const memberResult: { members: ProjectMember[] } = await membersResponse.json()
      const taskResult: { tasks: GroupTask[] } = await tasksResponse.json()
      const activityResult: { activities: GroupActivity[] } = await activityResponse.json()
      const teamsResult: { teams: ProjectTeamSummary[] } = await teamsResponse.json()
      setProjectMembers(memberResult.members.filter((member) => member.left_at == null))
      if (projectResult.project.is_project_manager) {
        const invitationsResponse = await fetch(`/api/projects/${projectId}/invitations`, { credentials: 'include' })
        if (!invitationsResponse.ok) {
          throw new Error(await readApiError(invitationsResponse, 'Không thể tải lời mời Project.'))
        }
        const invitationResult: { invitations: ProjectAccessInvitation[] } = await invitationsResponse.json()
        setProjectAccessInvitations(invitationResult.invitations)
      } else {
        setProjectAccessInvitations([])
      }
      setProjectTeams(teamsResult.teams)
      setProjectTasks(taskResult.tasks)
      setActivities(activityResult.activities)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tải project.')
    } finally {
      setDetailLoading(false)
    }
  }, [selectedGroupId, showArchivedTasks])

  useEffect(() => {
    let active = true
    void (async () => {
      try {
        const loadedGroups = await fetchGroups()
        if (active) {
          setListError('')
          setGroups(loadedGroups)
          if (initialGroupId) {
            if (initialProjectId) {
              setTab('projects')
              await loadProject(initialProjectId, initialGroupId)
            } else {
              await loadGroupDetail(initialGroupId, false)
            }
          }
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
  }, [initialGroupId, initialProjectId, loadGroupDetail, loadProject])

  useEffect(() => {
    function handlePopState() {
      if (window.location.pathname === '/groups') {
        setSelectedGroupId(null)
        setSelectedProject(null)
        setTab('overview')
        return
      }

      const route = getGroupRoute(window.location.pathname)
      if (!route) return

      setSelectedGroupId(route.groupId)
      setSelectedProject(null)
      if (route.projectId) {
        setTab('projects')
        setProjectTab('overview')
        void (async () => {
          await loadGroupDetail(route.groupId)
          await loadProject(route.projectId!, route.groupId)
        })()
      } else {
        setTab('overview')
        void loadGroupDetail(route.groupId)
      }
    }

    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [loadGroupDetail, loadProject])

  function openProject(project: GroupProject) {
    setSelectedProject(project)
    setProjectTab('overview')
    setProjectTaskSearch('')
    setProjectTaskStatus('')
    if (selectedGroupId) {
      window.history.pushState(
        {},
        '',
        `/groups/${encodeURIComponent(selectedGroupId)}/projects/${encodeURIComponent(project.id)}`,
      )
    }
    void loadProject(project.id)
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
      setInviteUrl('')
      setSelectedGroupId(result.group.id)
      window.history.pushState({}, '', `/groups/${encodeURIComponent(result.group.id)}`)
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

  function openProjectEditor(project?: GroupProject) {
    setProjectForm({
      name: project?.name ?? '',
      description: project?.description ?? '',
      startDate: dateInputValue(project?.start_date ?? null),
      dueAt: dateTimeInputValue(project?.due_at ?? null),
    })
    setShowProjectForm(true)
  }

  async function handleSaveProject(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedGroupId || !projectForm.name.trim()) return
    const today = utcDateKey()
    const originalStartDate = selectedProject?.start_date?.slice(0, 10) ?? ''
    const originalDueAt = dateTimeInputValue(selectedProject?.due_at ?? null)
    if (
      projectForm.startDate &&
      projectForm.startDate < today &&
      projectForm.startDate !== originalStartDate
    ) {
      setDetailError('Ngày bắt đầu dự án không được nằm trong quá khứ.')
      return
    }
    if (
      projectForm.startDate &&
      projectForm.dueAt &&
      projectForm.dueAt.slice(0, 10) < projectForm.startDate &&
      (projectForm.startDate !== originalStartDate || projectForm.dueAt !== originalDueAt)
    ) {
      setDetailError('Ngày kết thúc dự án không được trước ngày bắt đầu.')
      return
    }
    setSavingProject(true)
    setDetailError('')
    try {
      const editing = selectedProject !== null
      const response = await fetch(
        editing
          ? `/api/groups/${selectedGroupId}/projects/${selectedProject.id}`
          : `/api/groups/${selectedGroupId}/projects`,
        {
          method: editing ? 'PATCH' : 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: projectForm.name.trim(),
            description: projectForm.description.trim() || null,
            startDate: projectForm.startDate || null,
            dueAt: projectForm.dueAt ? localDateTimeToTimestamp(projectForm.dueAt) : null,
          }),
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể lưu project.'))
      }
      const result: { project: GroupProject } = await response.json()
      setShowProjectForm(false)
      setToast(editing ? 'Đã cập nhật project.' : 'Đã tạo project.')
      await loadGroupDetail(selectedGroupId)
      if (editing) {
        await loadProject(result.project.id)
      } else {
        openProject(result.project)
      }
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể lưu project.')
    } finally {
      setSavingProject(false)
    }
  }

  async function archiveProject(project: GroupProject) {
    if (!selectedGroupId || !window.confirm(`Lưu trữ project "${project.name}"?`)) return
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/projects/${project.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể lưu trữ project.'))
      setSelectedProject(null)
      setTab('projects')
      if (selectedGroupId) {
        window.history.pushState({}, '', `/groups/${encodeURIComponent(selectedGroupId)}`)
      }
      setToast('Đã lưu trữ project.')
      await loadGroupDetail(selectedGroupId)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể lưu trữ project.')
    }
  }

  async function restoreProject(project: GroupProject) {
    if (!selectedGroupId) return
    try {
      const response = await fetch(
        `/api/groups/${selectedGroupId}/projects/${project.id}/restore`,
        { method: 'POST', credentials: 'include' },
      )
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể khôi phục project.'))
      setToast('Đã khôi phục project.')
      await loadGroupDetail(selectedGroupId)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể khôi phục project.')
    }
  }

  async function restoreTask(task: GroupTask) {
    if (!selectedGroupId) return
    try {
      const response = await fetch(
        `/api/groups/${selectedGroupId}/tasks/${task.id}/restore`,
        { method: 'POST', credentials: 'include' },
      )
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể khôi phục công việc.'))
      setToast('Đã khôi phục công việc.')
      await refreshTaskList()
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể khôi phục công việc.')
    }
  }

  async function toggleArchivedTasks() {
    if (!selectedGroupId) return
    const archived = !showArchivedTasks
    setShowArchivedTasks(archived)
    const query = selectedProject
      ? `?projectId=${encodeURIComponent(selectedProject.id)}&archived=${archived}`
      : `?archived=${archived}`
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/tasks${query}`, {
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải công việc.'))
      const result: { tasks: GroupTask[] } = await response.json()
      if (selectedProject) setProjectTasks(result.tasks)
      else setGroupTasks(result.tasks)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tải công việc.')
    }
  }

  async function toggleArchivedProjects() {
    if (!selectedGroupId) return
    const archived = !showArchivedProjects
    setShowArchivedProjects(archived)
    try {
      const response = await fetch(
        `/api/groups/${selectedGroupId}/projects?archived=${archived}`,
        { credentials: 'include' },
      )
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải project.'))
      const result: { projects: GroupProject[] } = await response.json()
      setProjects(result.projects)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tải project.')
    }
  }

  async function confirmProjectCompletion(status: 'active' | 'completed') {
    if (!selectedGroupId || !selectedProject) return
    const action = status === 'completed' ? 'xác nhận hoàn thành' : 'mở lại'
    if (!window.confirm(`Bạn có chắc muốn ${action} project này?`)) return
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/projects/${selectedProject.id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể cập nhật trạng thái project.'))
      const result: { project: GroupProject } = await response.json()
      setSelectedProject((current) => current ? { ...current, ...result.project } : current)
      setProjects((current) => current.map((item) => item.id === result.project.id ? { ...item, ...result.project } : item))
      setToast(status === 'completed' ? 'Đã xác nhận hoàn thành project.' : 'Project đã được mở lại.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật trạng thái project.')
    }
  }

  async function addProjectMember(memberUserId: string, role: 'admin' | 'member') {
    if (!selectedGroupId || !selectedProject || !memberUserId) return
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/projects/${selectedProject.id}/members`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: memberUserId, role }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể thêm thành viên vào project.'))
      await loadProject(selectedProject.id)
      setToast('Đã thêm thành viên vào project.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể thêm thành viên vào project.')
    }
  }

  async function removeProjectMember(member: ProjectMember) {
    if (!selectedProject || !window.confirm(`Gỡ ${member.display_name} khỏi project?`)) return
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/members/${member.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể gỡ thành viên khỏi project.'))
      await loadProject(selectedProject.id)
      setToast('Đã gỡ thành viên khỏi project.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể gỡ thành viên khỏi project.')
    }
  }

  async function updateProjectMemberRole(member: ProjectMember, role: 'admin' | 'member') {
    if (!selectedProject || member.role === role) return
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/members/${member.id}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể cập nhật vai trò thành viên.'))
      setProjectMembers((current) => current.map((item) => item.id === member.id ? { ...item, role } : item))
      setToast('Đã cập nhật vai trò Project Member.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật vai trò thành viên.')
    }
  }

  async function sendProjectAccessInvitation(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedProject || !projectInviteEmail.trim() || projectInviteBusy) return
    setProjectInviteBusy(true)
    setDetailError('')
    try {
      const response = await fetch(`/api/projects/${selectedProject.id}/invitations`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: projectInviteEmail.trim(), role: projectInviteRole }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể mời cá nhân vào Project.'))
      const result: {
        invitation: Pick<ProjectAccessInvitation, 'id' | 'role' | 'status' | 'expires_at' | 'invitee_user_id'>
      } = await response.json()
      setProjectAccessInvitations((current) => [{
        ...result.invitation,
        email: projectInviteEmail.trim(),
        display_name: '',
      }, ...current])
      setProjectInviteEmail('')
      setToast('Đã gửi lời mời tham gia Project.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể mời cá nhân vào Project.')
    } finally {
      setProjectInviteBusy(false)
    }
  }

  async function cancelProjectAccessInvitation(invitation: ProjectAccessInvitation) {
    if (!selectedProject || !window.confirm(`Hủy lời mời gửi đến ${invitation.email}?`)) return
    setProjectInviteBusy(true)
    setDetailError('')
    try {
      const response = await fetch(
        `/api/projects/${selectedProject.id}/invitations/${invitation.id}/cancel`,
        { method: 'POST', credentials: 'include' },
      )
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể hủy lời mời Project.'))
      setProjectAccessInvitations((current) => current.map((item) =>
        item.id === invitation.id ? { ...item, status: 'CANCELLED' } : item,
      ))
      setToast('Đã hủy lời mời Project.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể hủy lời mời Project.')
    } finally {
      setProjectInviteBusy(false)
    }
  }

  async function respondToProjectTeamInvitation(
    invitation: ProjectTeamInvitation,
    action: 'accept' | 'reject',
  ) {
    if (invitation.status !== 'PENDING') return
    setDetailError('')
    try {
      const memberUserIds = action === 'accept'
        ? (projectTeamInvitationMemberIds[invitation.id] ?? [user.id])
        : undefined
      const response = await fetch(
        `/api/groups/${invitation.team_id}/projects/${invitation.project_id}/team-invitations/${invitation.id}/${action}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: action === 'accept' ? { 'Content-Type': 'application/json' } : undefined,
          body: action === 'accept' ? JSON.stringify({ memberUserIds }) : undefined,
        },
      )
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể cập nhật lời mời Project Team.'))
      }
      const result: { invitation: { status: ProjectTeamInvitation['status'] } } =
        await response.json()
      setProjectTeamInvitations((current) => current.map((item) =>
        item.id === invitation.id ? { ...item, status: result.invitation.status } : item,
      ))
      setToast(action === 'accept'
        ? 'Đã chấp nhận lời mời tham gia Project.'
        : 'Đã từ chối lời mời tham gia Project.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật lời mời Project Team.')
    }
  }

  async function openTaskEditor(
    mode: 'create' | 'edit' | 'assign',
    task?: GroupTask,
    parent?: GroupTask,
  ) {
    setDetailError('')
    const hierarchyTasks = [...groupTasks, ...projectTasks]
    const tasksById = new Map(hierarchyTasks.map((item) => [item.id, item]))
    setEditingTaskId(task?.id ?? null)
    setParentTaskId(mode === 'create' ? parent?.id ?? null : null)
    const inheritedTeamId = parent
      ? nearestActiveTeamAssignment(parent, tasksById)?.team_id ?? ''
      : ''
    const taskTeamAssignment = task
      ? nearestActiveTeamAssignment(task, tasksById)
      : undefined
    const initialAssigneeUserIds = task
      ? [...new Set(task.assignees
        .filter((item) => taskTeamAssignment
          ? item.assignment_kind === 'team' && item.team_id === taskTeamAssignment.team_id
          : item.assignment_kind !== 'team')
        .map((item) => item.id))]
      : []
    if (
      task &&
      mode === 'assign' &&
      taskTeamAssignment?.task_id === task.id
    ) {
      const leaderId = projectTeams.find((team) =>
        team.team_id === taskTeamAssignment.team_id,
      )?.project_team_leader_user_id
      if (leaderId && !initialAssigneeUserIds.includes(leaderId)) {
        initialAssigneeUserIds.push(leaderId)
      }
    }
    setTaskForm(task ? {
      title: task.title,
      description: task.description ?? '',
      priority: task.priority,
      startDate: dateInputValue(task.start_date),
      dueAt: dateTimeInputValue(task.due_at),
      assigneeUserIds: initialAssigneeUserIds,
      assignmentKind: mode === 'assign' && taskTeamAssignment
        ? 'team'
        : task.assignees.some((item) => item.assignment_kind !== 'team')
        ? 'direct'
        : 'none',
      teamId: taskTeamAssignment?.team_id ?? '',
    } : inheritedTeamId ? {
      ...emptyTaskForm,
      assignmentKind: 'team',
      teamId: inheritedTeamId,
    } : emptyTaskForm)
    setTaskEditorMode(mode)
    setLoadingTeamMembers(false)
    const formTeamId = taskTeamAssignment?.team_id ?? inheritedTeamId
    if (selectedProject && selectedGroupId && formTeamId) {
      setLoadingTeamMembers(true)
      try {
        const response = await fetch(
          `/api/groups/${selectedGroupId}/projects/${selectedProject.id}/teams/${formTeamId}/members`,
          { credentials: 'include' },
        )
        if (!response.ok) {
          throw new Error(await readApiError(response, 'Không thể tải thành viên Project Team.'))
        }
        const result = await response.json() as { members: ProjectTeamMember[] }
        setProjectTeamMembers((current) => ({
          ...current,
          [formTeamId]: result.members.filter((member) => member.left_at === null),
        }))
      } catch (error) {
        setDetailError(error instanceof Error ? error.message : 'Không thể tải thành viên Project Team.')
      } finally {
        setLoadingTeamMembers(false)
      }
    }
  }

  async function refreshTaskList() {
    if (!selectedGroupId) return
    await loadGroupDetail(selectedGroupId)
    if (selectedProject) await loadProject(selectedProject.id)
  }

  async function handleSaveTask(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedGroupId || !taskForm.title.trim()) return
    const mode = taskEditorMode
    if (!mode) return
    const selectedAssigneeUserIds = [...new Set(taskForm.assigneeUserIds)]
    if (mode === 'assign' && selectedAssigneeUserIds.length === 0) {
      setDetailError('Chọn ít nhất một người được giao trước khi lưu.')
      return
    }
    const tasksById = new Map(
      [...groupTasks, ...projectTasks].map((task) => [task.id, task]),
    )
    const parentTask = parentTaskId ? tasksById.get(parentTaskId) : undefined
    const inheritsTeamAssignment = Boolean(
      parentTask && nearestActiveTeamAssignment(parentTask, tasksById),
    )
    const projectAssignmentKind = selectedProject
      ? mode === 'create' && taskForm.assignmentKind === 'team'
        ? 'team'
        : mode === 'create' && taskForm.assignmentKind === 'none'
          ? 'none'
        : 'direct'
      : 'legacy'
    if (
      selectedProject &&
      mode === 'create' &&
      taskForm.assignmentKind === 'team' &&
      !inheritsTeamAssignment
    ) {
      if (
        selectedProject.is_project_manager !== true ||
        !availableProjectTeams.some((team) => team.team_id === taskForm.teamId)
      ) {
        setDetailError('Chọn một Project Team đã tham gia và đang hoạt động.')
        return
      }
    }
    if (
      selectedProject &&
      mode === 'create' &&
      taskForm.assignmentKind === 'direct' &&
      selectedAssigneeUserIds.length === 0
    ) {
      setDetailError('Chọn ít nhất một Project Member độc lập hoặc tạo Task chung của Project.')
      return
    }
    if (
      selectedProject &&
      mode === 'create' &&
      projectAssignmentKind === 'direct' &&
      selectedAssigneeUserIds.some((id) =>
        !independentProjectMembers.some((member) => member.id === id),
      )
    ) {
      setDetailError('Direct Assignee phải là Project Member độc lập.')
      return
    }
    const existingTask = editingTaskId
      ? [...groupTasks, ...projectTasks].find((task) => task.id === editingTaskId)
      : undefined
    if (mode !== 'assign') {
      const previousStartDate = existingTask?.start_date?.slice(0, 10) ?? ''
      if (
        taskForm.startDate &&
        taskForm.startDate !== previousStartDate &&
        taskForm.startDate < utcDateKey()
      ) {
        setDetailError('Ngày bắt đầu dự kiến không được nằm trong quá khứ.')
        return
      }
      const previousDueAt = dateTimeInputValue(existingTask?.due_at ?? null)
      if (
        taskForm.dueAt &&
        taskForm.dueAt !== previousDueAt &&
        new Date(taskForm.dueAt).getTime() < Date.now()
      ) {
        setDetailError('Hạn hoàn thành không được nằm trong quá khứ.')
        return
      }
      const scheduleError = taskScheduleValidationError(
        taskForm.startDate,
        taskForm.dueAt,
      )
      if (scheduleError) {
        setDetailError(scheduleError)
        return
      }
    }
    savingTaskRef.current = true
    setSavingTask(true)
    setDetailError('')
    try {
      if (mode !== 'assign') {
        const editing = mode === 'edit' && editingTaskId !== null
        const response = await fetch(
          editing
            ? `/api/groups/${selectedGroupId}/tasks/${editingTaskId}`
            : `/api/groups/${selectedGroupId}/tasks`,
          {
            method: editing ? 'PATCH' : 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: taskForm.title.trim(),
              description: taskForm.description.trim() || null,
              priority: taskForm.priority,
              startDate: taskForm.startDate || null,
              dueAt: taskForm.dueAt ? localDateTimeToTimestamp(taskForm.dueAt) : null,
              projectId: selectedProject?.id ?? null,
              ...(mode === 'create' && selectedProject
                ? { parentTaskId }
                : {}),
              ...(!editing
                ? {
                    assigneeUserIds: projectAssignmentKind === 'team'
                      ? inheritsTeamAssignment ? selectedAssigneeUserIds : []
                      : selectedAssigneeUserIds,
                    ...(selectedProject ? {
                      assignmentKind: projectAssignmentKind,
                      ...(projectAssignmentKind === 'team'
                        ? { teamId: taskForm.teamId }
                        : {}),
                    } : {}),
                  }
                : {}),
            }),
          },
        )
        if (!response.ok) throw new Error(await readApiError(response, 'Không thể lưu công việc.'))
      }

      if (mode === 'assign') {
        const teamAssignment = existingTask
          ? nearestActiveTeamAssignment(existingTask, tasksById)
          : undefined
        const teamId = teamAssignment?.team_id ?? taskForm.teamId
        const switchingTeamTaskToDirect = Boolean(
          selectedProject &&
          existingTask &&
          teamAssignment?.task_id === existingTask.id &&
          taskForm.assignmentKind === 'direct',
        )
        const response = teamId &&
          selectedProject &&
          taskForm.assignmentKind === 'team'
          ? await fetch(
              `/api/groups/${teamId}/projects/${selectedProject.id}/tasks/${editingTaskId}/team-assignees`,
              {
                method: 'PUT',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ assigneeUserIds: selectedAssigneeUserIds }),
              },
            )
          : await fetch(`/api/groups/${selectedGroupId}/tasks/${editingTaskId}/assignees`, {
              method: 'PUT',
              credentials: 'include',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                assigneeUserIds: selectedAssigneeUserIds,
                assignmentKind: selectedProject ? 'direct' : 'legacy',
                ...(switchingTeamTaskToDirect
                  ? { assignmentModeTransition: 'team-to-direct' }
                  : {}),
              }),
            })
        if (!response.ok) {
          const message = await readApiError(response, 'Không thể cập nhật người được giao.')
          throw new Error(message)
        }
      }

      setTaskEditorMode(null)
      setEditingTaskId(null)
      setToast(mode === 'create' ? 'Đã tạo công việc.' : mode === 'assign' ? 'Đã cập nhật người được giao.' : 'Đã cập nhật công việc.')
      await refreshTaskList()
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể lưu công việc.')
    } finally {
      savingTaskRef.current = false
      setSavingTask(false)
    }
  }

  async function changeAssignmentStatus(
    task: GroupTask,
    assigneeId: string,
    status: 'in_progress' | 'completed',
  ) {
    if (!selectedGroupId) return
    const updateKey = `${task.id}:${assigneeId}`
    if (updatingAssignmentIds.includes(updateKey)) return
    setUpdatingAssignmentIds((current) => [...current, updateKey])
    setDetailError('')
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/tasks/${task.id}/assignees/${assigneeId}`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể cập nhật trạng thái phân công.'))
      await refreshTaskList()
      setToast('Đã cập nhật trạng thái phần việc.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể cập nhật trạng thái phân công.')
    } finally {
      setUpdatingAssignmentIds((current) => current.filter((id) => id !== updateKey))
    }
  }

  async function archiveTask(task: GroupTask) {
    if (!selectedGroupId || !window.confirm(`Lưu trữ công việc "${task.title}"?`)) return
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/tasks/${task.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể lưu trữ công việc.'))
      setToast('Đã lưu trữ công việc.')
      await refreshTaskList()
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể lưu trữ công việc.')
    }
  }

  async function openComments(task: GroupTask) {
    if (!selectedGroupId) return
    setCommentTask(task)
    setCommentLoading(true)
    setTaskComments([])
    setCommentBody('')
    setCommentError('')
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/tasks/${task.id}/comments`, { credentials: 'include' })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể tải bình luận.'))
      const result: { comments: TaskComment[] } = await response.json()
      setTaskComments(result.comments)
    } catch (error) {
      setCommentError(error instanceof Error ? error.message : 'Không thể tải bình luận.')
    } finally {
      setCommentLoading(false)
    }
  }

  async function submitComment(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedGroupId || !commentTask || !commentBody.trim() || commentSubmitting) return
    setCommentSubmitting(true)
    setCommentError('')
    try {
      const response = await fetch(`/api/groups/${selectedGroupId}/tasks/${commentTask.id}/comments`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: commentBody.trim() }),
      })
      if (!response.ok) throw new Error(await readApiError(response, 'Không thể gửi bình luận.'))
      setCommentLoading(true)
      const commentsResponse = await fetch(
        `/api/groups/${selectedGroupId}/tasks/${commentTask.id}/comments`,
        { credentials: 'include' },
      )
      if (!commentsResponse.ok) {
        throw new Error(await readApiError(commentsResponse, 'Đã gửi bình luận nhưng không thể tải lại danh sách.'))
      }
      const result: { comments: TaskComment[] } = await commentsResponse.json()
      setTaskComments(result.comments)
      setCommentBody('')
      setToast('Đã thêm bình luận.')
    } catch (error) {
      setCommentError(error instanceof Error ? error.message : 'Không thể gửi bình luận.')
    } finally {
      setCommentLoading(false)
      setCommentSubmitting(false)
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

      const result: {
        invitation: GroupInvitation
        inviteUrl: string
        emailStatus: 'sent' | 'not_configured' | 'failed'
      } = await response.json()
      setInviteForm({ email: '', role: 'member' })
      setInvitations((current) => [result.invitation, ...current])
      setInviteUrl(result.inviteUrl)
      setToast(
        result.emailStatus === 'sent'
          ? 'Đã tạo lời mời và gửi email.'
          : result.emailStatus === 'failed'
            ? 'Đã tạo lời mời nhưng gửi email thất bại. Hãy sao chép và gửi liên kết cho người được mời.'
            : 'Đã tạo lời mời. SMTP chưa được cấu hình; hãy sao chép liên kết cho người được mời.',
      )
      await loadGroupDetail(groupDetail.id)
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể tạo lời mời.')
    } finally {
      setSendingInvite(false)
    }
  }

  async function revokeInvitation(invitation: GroupInvitation) {
    if (!groupDetail || !window.confirm(`Thu hồi lời mời gửi đến ${invitation.email}?`)) return
    try {
      const response = await fetch(`/api/groups/${groupDetail.id}/invitations/${invitation.id}`, {
        method: 'DELETE',
        credentials: 'include',
      })
      if (!response.ok) {
        throw new Error(await readApiError(response, 'Không thể thu hồi lời mời.'))
      }
      setInvitations((current) => current.filter((item) => item.id !== invitation.id))
      setToast('Đã thu hồi lời mời.')
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : 'Không thể thu hồi lời mời.')
    }
  }

  async function copyInvitationLink() {
    try {
      await navigator.clipboard.writeText(inviteUrl)
      setToast('Đã sao chép liên kết lời mời.')
    } catch {
      setDetailError('Không thể sao chép tự động. Hãy chọn và sao chép liên kết bên dưới.')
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
        setInviteUrl('')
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
    setSelectedProject(null)
    setInviteUrl('')
    setSelectedGroupId(groupId)
    window.history.pushState({}, '', `/groups/${encodeURIComponent(groupId)}`)
    void loadGroupDetail(groupId)
  }

  function returnToProjects() {
    setSelectedProject(null)
    setTab('projects')
    setShowProjectForm(false)
    if (selectedGroupId) {
      window.history.pushState({}, '', `/groups/${encodeURIComponent(selectedGroupId)}`)
    }
  }

  function returnToGroupList() {
    setSelectedGroupId(null)
    setSelectedProject(null)
    window.history.pushState({}, '', '/groups')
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

  function renderTaskForm() {
    if (!taskEditorMode) return null
    const tasksById = new Map(
      [...groupTasks, ...projectTasks].map((task) => [task.id, task]),
    )
    const parentTask = parentTaskId
      ? tasksById.get(parentTaskId) ?? null
      : null
    const inheritedTeamAssignment = parentTask
      ? nearestActiveTeamAssignment(parentTask, tasksById)
      : undefined
    const creatingInheritedTeamTask =
      taskEditorMode === 'create' && Boolean(inheritedTeamAssignment)
    const assigningTeamMembers = selectedProject && (
      (taskEditorMode === 'assign' && taskForm.assignmentKind === 'team') ||
      creatingInheritedTeamTask
    )
      ? (projectTeamMembers[taskForm.teamId] ?? []).map((member) => ({
          id: member.user_id,
          email: member.email,
          display_name: member.display_name,
        }))
      : null
    const availableMembers = assigningTeamMembers ??
      (selectedProject ? independentProjectMembers : members)
    const inheritsTeamAssignment = Boolean(inheritedTeamAssignment)
    const canEditFields = taskEditorMode !== 'assign'
    const editingTask = taskEditorMode === 'edit' && editingTaskId
      ? [...groupTasks, ...projectTasks].find((task) => task.id === editingTaskId)
      : undefined
    const assigningTask = taskEditorMode === 'assign' && editingTaskId
      ? [...groupTasks, ...projectTasks].find((task) => task.id === editingTaskId)
      : undefined
    const assignmentForTask = assigningTask
      ? nearestActiveTeamAssignment(assigningTask, tasksById)
      : undefined
    const canTransitionRootTeamToDirect = Boolean(
      selectedProject?.is_project_manager === true &&
      taskEditorMode === 'assign' &&
      assigningTask &&
      assigningTask.parent_task_id === null &&
      assignmentForTask?.task_id === assigningTask.id,
    )
    const selectingProjectAssignment = Boolean(
      selectedProject && (
        (taskEditorMode === 'create' && !inheritsTeamAssignment) ||
        canTransitionRootTeamToDirect
      ),
    )
    const showDirectAssignees =
      taskEditorMode !== 'edit' &&
      (!selectedProject ||
        creatingInheritedTeamTask ||
        (canTransitionRootTeamToDirect && taskForm.assignmentKind === 'direct') ||
        (!inheritsTeamAssignment &&
          (!selectingProjectAssignment || taskForm.assignmentKind === 'direct')))
    const showTeamSelector = Boolean(
      selectedProject &&
      taskEditorMode === 'create' &&
      selectingProjectAssignment &&
      taskForm.assignmentKind === 'team',
    )
    const requiredTeamLeaderId =
      assigningTask &&
      assignmentForTask?.task_id === assigningTask.id &&
      taskForm.assignmentKind === 'team'
        ? projectTeams.find((team) => team.team_id === assignmentForTask.team_id)
          ?.project_team_leader_user_id ?? null
        : null
    const minimumStartDate = utcDateKey()
    const minimumDueAt = localDateTimeMinimum()
    const originalStartDate = editingTask?.start_date?.slice(0, 10) ?? ''
    const originalDueAt = dateTimeInputValue(editingTask?.due_at ?? null)
    return createPortal(
      <div
        className="task-editor-backdrop"
        role="presentation"
        onClick={(event) => {
          if (event.target === event.currentTarget) closeTaskEditor()
        }}
      >
        <section
          className="task-editor task-editor--modal content-card"
          ref={taskEditorRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby="task-editor-title"
          tabIndex={-1}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="task-editor-modal-header">
            <h2 id="task-editor-title">
              {taskEditorMode === 'create'
                ? parentTask
                  ? `Thêm công việc con cho: ${parentTask.title}`
                  : selectedProject ? 'Tạo công việc trong project' : 'Tạo công việc chung'
                : taskEditorMode === 'assign' ? 'Cập nhật người được giao' : 'Chỉnh sửa công việc'}
            </h2>
            <button
              type="button"
              className="button button--secondary button--small"
              onClick={closeTaskEditor}
              disabled={savingTask}
            >
              Đóng
            </button>
          </div>
          {parentTask && <p className="page-description">Công việc mới sẽ thuộc cùng project và nằm bên dưới công việc cha này.</p>}
          <form className="group-form" onSubmit={(event) => void handleSaveTask(event)}>
          {canEditFields && (
            <>
              <label htmlFor="task-title">Tiêu đề</label>
              <input
                id="task-title"
                required
                maxLength={200}
                value={taskForm.title}
                onChange={(event) => setTaskForm((current) => ({ ...current, title: event.target.value }))}
              />
              <label htmlFor="task-description">Mô tả</label>
              <textarea
                id="task-description"
                rows={3}
                maxLength={5000}
                value={taskForm.description}
                onChange={(event) => setTaskForm((current) => ({ ...current, description: event.target.value }))}
              />
              <label htmlFor="task-priority">Mức ưu tiên</label>
              <select
                id="task-priority"
                value={taskForm.priority}
                onChange={(event) => setTaskForm((current) => ({ ...current, priority: event.target.value as GroupTask['priority'] }))}
              >
                {Object.entries(taskPriorityLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <label htmlFor="task-start-date">Ngày bắt đầu dự kiến</label>
              <input
                id="task-start-date"
                type="date"
                min={originalStartDate && originalStartDate < minimumStartDate ? originalStartDate : minimumStartDate}
                value={taskForm.startDate}
                onChange={(event) => setTaskForm((current) => ({ ...current, startDate: event.target.value }))}
              />
              <label htmlFor="task-due-date">Hạn hoàn thành</label>
              <input
                id="task-due-date"
                type="datetime-local"
                min={originalDueAt && originalDueAt < minimumDueAt ? originalDueAt : minimumDueAt}
                value={taskForm.dueAt}
                onChange={(event) => setTaskForm((current) => ({ ...current, dueAt: event.target.value }))}
              />
            </>
          )}
          {selectingProjectAssignment && (
            <>
              <label htmlFor="task-assignment-kind">Hình thức giao việc</label>
              <select
                id="task-assignment-kind"
                value={taskForm.assignmentKind}
                onChange={(event) => {
                  const assignmentKind = event.target.value as TaskForm['assignmentKind']
                  setTaskForm((current) => ({
                    ...current,
                    assignmentKind,
                    assigneeUserIds: assignmentKind === 'direct'
                      ? current.assignmentKind === 'team'
                        ? []
                        : current.assigneeUserIds
                      : [],
                    teamId: assignmentKind === 'team' ? current.teamId : '',
                  }))
                }}
              >
                {!canTransitionRootTeamToDirect && (
                  <option value="none">Công việc chung của Project</option>
                )}
                <option value="direct">Giao trực tiếp cho cá nhân</option>
                {selectedProject?.is_project_manager === true && (
                  <option value="team">Giao cho Project Team</option>
                )}
              </select>
            </>
          )}
          {showTeamSelector && (
            <>
              <label htmlFor="task-team-id">Project Team</label>
              {availableProjectTeams.length === 0 ? (
                <p className="empty-state-copy">Không có Project Team đã tham gia và đang hoạt động.</p>
              ) : (
                <select
                  id="task-team-id"
                  required
                  value={taskForm.teamId}
                  onChange={(event) => setTaskForm((current) => ({
                    ...current,
                    teamId: event.target.value,
                  }))}
                >
                  <option value="">Chọn Project Team</option>
                  {availableProjectTeams.map((team) => (
                    <option key={team.team_id} value={team.team_id}>{team.team_name}</option>
                  ))}
                </select>
              )}
            </>
          )}
          {showDirectAssignees && (
            <>
              {requiredTeamLeaderId && (
                <p className="empty-state-copy">
                  Team Leader phải tiếp tục chịu trách nhiệm với Task gốc. Hãy tạo công việc con để giao riêng phần việc cho thành viên Team.
                </p>
              )}
              <strong className="form-section-label">
                {assigningTeamMembers
                  ? 'Project Team Member được giao'
                  : selectedProject ? 'Project Member độc lập được giao' : 'Người được giao'}
              </strong>
              {loadingTeamMembers ? (
                <p className="info-message">Đang tải thành viên Project Team…</p>
              ) : availableMembers.length === 0 ? (
                <p className="empty-state-copy">
                  {assigningTeamMembers
                    ? 'Không có Project Team Member đang hoạt động để phân công.'
                    : selectedProject
                      ? 'Không có Project Member độc lập khả dụng.'
                    : 'Nhóm chưa có thành viên khả dụng.'}
                </p>
              ) : (
                <div className="assignee-picker">
                  {availableMembers.map((member) => (
                    <label key={member.id}>
                      <input
                        type="checkbox"
                        checked={
                          taskForm.assigneeUserIds.includes(member.id) ||
                          member.id === requiredTeamLeaderId
                        }
                        disabled={member.id === requiredTeamLeaderId}
                        onChange={(event) => setTaskForm((current) => ({
                          ...current,
                          assigneeUserIds: updateAssigneeSelection(
                            current.assigneeUserIds,
                            member.id,
                            event.target.checked,
                          ),
                        }))}
                      />
                      <span>{member.display_name || member.email}<small>{member.email}</small></span>
                    </label>
                  ))}
                </div>
              )}
            </>
          )}
            {detailError && <p className="field-error" role="alert">{detailError}</p>}
            <div className="dialog-actions">
              <button
                type="button"
                className="button button--secondary"
                onClick={closeTaskEditor}
                disabled={savingTask}
              >
                Hủy
              </button>
              <button
                className="button button--primary"
                type="submit"
                disabled={
                  savingTask ||
                  (taskEditorMode === 'assign' && taskForm.assigneeUserIds.length === 0) ||
                  (showTeamSelector && !availableProjectTeams.some((team) => team.team_id === taskForm.teamId))
                }
              >
                {savingTask ? 'Đang lưu…' : taskEditorMode === 'assign' ? 'Lưu phân công' : 'Lưu công việc'}
              </button>
            </div>
          </form>
        </section>
      </div>,
      document.body,
    )
  }

  function renderActivityList(items: GroupActivity[]) {
    if (items.length === 0) return <p className="empty-state-copy">Chưa có hoạt động nào được ghi nhận.</p>
    return (
      <ul className="group-list">
        {items.map((activity) => (
          <li key={activity.id} className="group-list-item">
            <div>
              <strong>{activity.event_type.replaceAll('_', ' ')}</strong>
              <small>{activity.actor_name || 'Thành viên'} · {formatDateTime(activity.created_at)}</small>
            </div>
            <span className="pill">{activity.target_type}</span>
          </li>
        ))}
      </ul>
    )
  }

  function renderCommentsPanel() {
    if (!commentTask) return null
    return (
      <div className="task-comments-backdrop" role="presentation" onClick={() => setCommentTask(null)}>
        <section className="task-comments-panel" role="dialog" aria-modal="true" aria-label={`Bình luận: ${commentTask.title}`} onClick={(event) => event.stopPropagation()}>
          <div className="group-task-heading">
            <div><p className="section-eyebrow">BÌNH LUẬN</p><h2>{commentTask.title}</h2></div>
            <button type="button" className="button button--secondary button--small" onClick={() => setCommentTask(null)}>Đóng</button>
          </div>
          {commentError && <p className="field-error" role="alert">{commentError}</p>}
          <div className="comment-list">
            {commentLoading ? <p className="info-message">Đang tải bình luận…</p> : taskComments.length === 0 ? (
              <p className="empty-state-copy">Chưa có bình luận nào.</p>
            ) : taskComments.map((comment) => (
              <article className="task-comment" key={comment.id}>
                <strong>{comment.author_name || comment.author_email}</strong>
                <small>{formatDateTime(comment.created_at)}</small>
                <p>{comment.body}</p>
              </article>
            ))}
          </div>
          <form className="comment-form" onSubmit={(event) => void submitComment(event)}>
            <textarea required rows={3} maxLength={5000} value={commentBody} onChange={(event) => setCommentBody(event.target.value)} placeholder="Viết bình luận…" />
            <button type="submit" className="button button--primary" disabled={!commentBody.trim() || commentSubmitting}>
              {commentSubmitting ? 'Đang gửi…' : 'Gửi bình luận'}
            </button>
          </form>
        </section>
      </div>
    )
  }

  function renderTaskList(tasks: GroupTask[], hierarchyTasks: GroupTask[] = tasks) {
    if (tasks.length === 0) {
      return <p className="empty-state-copy">Không có công việc trong mục này.</p>
    }

    const tasksById = new Map(hierarchyTasks.map((task) => [task.id, task]))
    const childrenByParent = new Map<string, GroupTask[]>()
    for (const task of hierarchyTasks) {
      if (task.parent_task_id && tasksById.has(task.parent_task_id)) {
        const children = childrenByParent.get(task.parent_task_id) ?? []
        children.push(task)
        childrenByParent.set(task.parent_task_id, children)
      }
    }

    function getDescendants(taskId: string, visited = new Set<string>()): GroupTask[] {
      return (childrenByParent.get(taskId) ?? []).flatMap((child) => {
        if (visited.has(child.id)) return []
        visited.add(child.id)
        return [child, ...getDescendants(child.id, visited)]
      })
    }

    function getTaskDisplayStatus(task: GroupTask): GroupTask['status'] {
      if (task.status === 'cancelled') return task.status
      const assignment = task.team_assignments?.find((item) =>
        item.task_id === task.id && item.released_at === null,
      )
      if (assignment?.status === 'IN_PROGRESS') return 'in_progress'
      if (assignment?.status === 'COMPLETED') return 'done'
      return task.status
    }

    function renderTaskCard(task: GroupTask, depth: number): React.ReactNode {
      const children = childrenByParent.get(task.id) ?? []
      const hasChildren = children.length > 0
      const collapsed = collapsedTaskIds.includes(task.id)
      const descendants = getDescendants(task.id)
      const displayStatus = getTaskDisplayStatus(task)
      const completedDescendants = descendants.filter((descendant) =>
        getTaskDisplayStatus(descendant) === 'done',
      ).length
      const hasIncompleteDescendants = descendants.some((descendant) =>
        descendant.status !== 'done' && descendant.status !== 'cancelled',
      )
      const taskTeamLeader = selectedProject
        ? taskTeamAssignmentsLeader(task, projectTeams, user.id, tasksById)
        : false
      const hasIndependentAssignees = task.assignees.some((assignee) =>
        assignee.assignment_kind !== 'team',
      )
      const canManageTask = selectedProject
        ? projectCanManage || (taskTeamLeader && !hasIndependentAssignees)
        : canManageGroup
      const canReassignTask = canManageTask && (
        !selectedProject ||
        projectCanManage ||
        task.parent_task_id !== null ||
        !taskTeamLeader
      )
      const inheritedTeamAssignment = task.parent_task_id
        ? nearestActiveTeamAssignment(task, tasksById)
        : undefined
      const directAssignees = task.assignees.filter((assignee) =>
        assignee.assignment_kind !== 'team' ||
        Boolean(
          task.parent_task_id &&
          inheritedTeamAssignment &&
          assignee.team_id === inheritedTeamAssignment.team_id,
        ),
      )
      const teamAssignees = task.assignees.filter((assignee) =>
        assignee.assignment_kind === 'team' &&
        !(
          task.parent_task_id &&
          inheritedTeamAssignment &&
          assignee.team_id === inheritedTeamAssignment.team_id
        ),
      )
      const teamAssigneeName = teamAssignees[0]?.team_id
        ? projectTeams.find((team) => team.team_id === teamAssignees[0]?.team_id)?.team_name
        : undefined
      const hasRootTeamAssignment = task.team_assignments?.some((assignment) =>
        assignment.task_id === task.id,
      ) ?? false
      return (
        <article
          className={`group-task-card${displayStatus === 'done' ? ' group-task-card--completed' : ''}`}
          key={task.id}
        >
          <div className="group-task-heading">
            <div className="group-task-title">
              {hasChildren ? (
                <button
                  type="button"
                  className="task-tree-toggle"
                  aria-label={`${collapsed ? 'Mở rộng' : 'Thu gọn'} công việc con của ${task.title}`}
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedTaskIds((current) =>
                    collapsed
                      ? current.filter((id) => id !== task.id)
                      : [...current, task.id],
                  )}
                >
                  {collapsed ? '▶' : '▼'}
                </button>
              ) : (
                <span className="task-tree-spacer" aria-hidden="true">•</span>
              )}
              <div>
                <h3>{task.title}</h3>
                {task.description && <p>{task.description}</p>}
              </div>
            </div>
            <span className={`pill pill--status task-status--${displayStatus}`}>{taskStatusLabels[displayStatus]}</span>
          </div>
          <div className="group-task-meta">
            <span>Người tạo: {task.creator_name}</span>
            <span>Ưu tiên: {taskPriorityLabels[task.priority]}</span>
            <span>Bắt đầu dự kiến: {formatDate(task.start_date)}</span>
            <span>Bắt đầu thực tế: {formatDateTime(task.started_at)}</span>
            <span>Hạn: {formatDateTime(task.due_at)}</span>
            {descendants.length > 0 && (
              <span>Tiến độ công việc con: {completedDescendants}/{descendants.length}</span>
            )}
          </div>
          <div className="task-assignees">
            <strong>Direct Assignee ({directAssignees.length})</strong>
            {directAssignees.length === 0 ? (
              <p className="empty-state-copy">Chưa có phân công cá nhân.</p>
            ) : directAssignees.map((assignee) => (
              <div className="task-assignee-row" key={assignee.id}>
                <span>{assignee.display_name || assignee.email}<small>{assignee.email}</small></span>
                {projectCanManage || canManageGroup || assignee.id === user.id ? (
                  <div className="task-assignee-actions">
                    <span className="pill">
                      {assignee.id === user.id ? 'Phần việc của bạn: ' : ''}
                      {assignmentStatusLabels[assignee.status]}
                    </span>
                    {!showArchivedTasks && (
                      <button
                        type="button"
                        className="task-status-action"
                        disabled={
                          updatingAssignmentIds.includes(`${task.id}:${assignee.id}`) ||
                          (assignee.status === 'in_progress' && hasIncompleteDescendants)
                        }
                        aria-label={`${assignee.status === 'completed' ? 'Mở lại' : assignee.status === 'in_progress' ? 'Hoàn thành' : 'Bắt đầu'} phần việc của ${assignee.display_name || assignee.email}`}
                        onClick={() => void changeAssignmentStatus(
                          task,
                          assignee.id,
                          assignee.status === 'completed'
                            ? 'in_progress'
                            : assignee.status === 'in_progress'
                              ? 'completed'
                              : 'in_progress',
                        )}
                      >
                        {updatingAssignmentIds.includes(`${task.id}:${assignee.id}`)
                          ? 'Đang cập nhật…'
                          : assignee.status === 'completed'
                            ? 'Mở lại'
                            : assignee.status === 'in_progress'
                              ? 'Hoàn thành'
                              : 'Bắt đầu'}
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="pill">{assignmentStatusLabels[assignee.status]}</span>
                )}
              </div>
            ))}
          </div>
          {task.parent_task_id && teamAssignees.length > 0 && (
            <div className="task-assignees">
              <strong>
                Team Assignee ({teamAssignees.length})
                {teamAssigneeName ? ` · ${teamAssigneeName}` : ''}
              </strong>
              {teamAssignees.map((assignee) => {
                const canUpdateAssignment =
                  projectCanManage ||
                  canManageGroup ||
                  assignee.id === user.id
                return (
                  <div className="task-assignee-row" key={`team:${assignee.id}`}>
                    <span>{assignee.display_name || assignee.email}<small>{assignee.email}</small></span>
                    {canUpdateAssignment ? (
                      <div className="task-assignee-actions">
                        <span className="pill">
                          {assignee.id === user.id ? 'Phần việc của bạn: ' : ''}
                          {assignmentStatusLabels[assignee.status]}
                        </span>
                        {!showArchivedTasks && (
                          <button
                            type="button"
                            className="task-status-action"
                            disabled={
                              updatingAssignmentIds.includes(`${task.id}:${assignee.id}`) ||
                              (assignee.status === 'in_progress' && hasIncompleteDescendants)
                            }
                            aria-label={`${assignee.status === 'completed' ? 'Mở lại' : assignee.status === 'in_progress' ? 'Hoàn thành' : 'Bắt đầu'} phần việc của ${assignee.display_name || assignee.email}`}
                            onClick={() => void changeAssignmentStatus(
                              task,
                              assignee.id,
                              assignee.status === 'completed'
                                ? 'in_progress'
                                : assignee.status === 'in_progress'
                                  ? 'completed'
                                  : 'in_progress',
                            )}
                          >
                            {updatingAssignmentIds.includes(`${task.id}:${assignee.id}`)
                              ? 'Đang cập nhật…'
                              : assignee.status === 'completed'
                                ? 'Mở lại'
                                : assignee.status === 'in_progress'
                                  ? 'Hoàn thành'
                                  : 'Bắt đầu'}
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="pill">{assignmentStatusLabels[assignee.status]}</span>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {selectedProject &&
            selectedGroupId &&
            !task.parent_task_id &&
            !showArchivedTasks &&
            (projectCanManage || taskTeamLeader || hasRootTeamAssignment) && (
            <TaskTeamAssignments
              groupId={selectedGroupId}
              projectId={selectedProject.id}
              taskId={task.id}
              initialAssignments={task.team_assignments ?? []}
              taskAssignees={task.assignees}
              descendantTasks={descendants.map((descendant) => ({
                id: descendant.id,
                title: descendant.title,
                status: descendant.status,
                team_id: nearestActiveTeamAssignment(descendant, tasksById)?.team_id ?? null,
                assignees: descendant.assignees,
              }))}
              projectTeams={projectTeams}
              userId={user.id}
              isProjectManager={selectedProject.is_project_manager === true}
              onRefreshTask={() => loadProject(selectedProject.id)}
            />
          )}
          <div className="group-action-list">
            {showArchivedTasks ? (
              canManageTask && (
                <button type="button" className="button button--secondary button--small" onClick={() => void restoreTask(task)}>
                  Khôi phục
                </button>
              )
            ) : (
              <TaskActionMenu label={task.title}>
                  <button type="button" onClick={() => void openComments(task)}>Bình luận</button>
                  {canManageTask && (
                    <>
                      {selectedProject && <button type="button" onClick={() => openTaskEditor('create', undefined, task)}>Tạo công việc con</button>}
                      {canReassignTask && <button type="button" onClick={() => openTaskEditor('assign', task)}>Giao lại</button>}
                      <button type="button" onClick={() => openTaskEditor('edit', task)}>Chỉnh sửa</button>
                      <button type="button" onClick={() => void archiveTask(task)}>Lưu trữ</button>
                    </>
                  )}
              </TaskActionMenu>
            )}
          </div>
          {selectedProject &&
            !task.parent_task_id &&
            hasRootTeamAssignment &&
            taskTeamLeader &&
            !projectCanManage && (
            <p className="empty-state-copy">
              Chỉ Project Manager mới được thay đổi phân công của Task gốc; Team Leader có thể quản lý và phân công các công việc con.
            </p>
          )}
          {hasChildren && !collapsed && (
            <div className="group-task-children" style={{ paddingLeft: `${Math.min((depth + 1) * 12, 72)}px` }}>
              {[...children]
                .sort((first, second) => Number(first.status === 'done') - Number(second.status === 'done'))
                .map((child) => renderTaskCard(child, depth + 1))}
            </div>
          )}
        </article>
      )
    }

    return (
      <div className="group-task-list">
        {tasks
          .filter((task) => !task.parent_task_id || !tasksById.has(task.parent_task_id))
          .map((task) => renderTaskCard(task, 0))}
      </div>
    )
  }

  function renderTaskSections(tasks: GroupTask[]) {
    if (tasks.length === 0) {
      return (
        <div className="group-empty-state">
          <h2>{selectedProject ? 'Project chưa có công việc' : 'Chưa có công việc chung'}</h2>
          <p>{selectedProject ? 'Tạo công việc đầu tiên trong project này.' : 'Tạo công việc chung trực tiếp trong nhóm, không cần project.'}</p>
        </div>
      )
    }

    const tasksById = new Map(tasks.map((task) => [task.id, task]))
    const childrenByParent = new Map<string, GroupTask[]>()
    for (const task of tasks) {
      if (task.parent_task_id && tasksById.has(task.parent_task_id)) {
        const children = childrenByParent.get(task.parent_task_id) ?? []
        children.push(task)
        childrenByParent.set(task.parent_task_id, children)
      }
    }
    function treeHasCurrentAssignee(task: GroupTask): boolean {
      return task.assignees.some((assignee) => assignee.id === user.id) ||
        (childrenByParent.get(task.id) ?? []).some(treeHasCurrentAssignee)
    }
    const roots = tasks.filter((task) =>
      !task.parent_task_id || !tasksById.has(task.parent_task_id),
    )
    const assignedToMe = roots
      .filter(treeHasCurrentAssignee)
      .sort((first, second) => Number(first.status === 'done') - Number(second.status === 'done'))
    const assignedToOthers = roots
      .filter((task) => !treeHasCurrentAssignee(task))
      .sort((first, second) => {
        const firstHasActiveTeamAssignment = first.team_assignments?.some((assignment) =>
          assignment.released_at === null &&
          ['PENDING', 'ACCEPTED', 'IN_PROGRESS'].includes(assignment.status),
        ) ?? false
        const secondHasActiveTeamAssignment = second.team_assignments?.some((assignment) =>
          assignment.released_at === null &&
          ['PENDING', 'ACCEPTED', 'IN_PROGRESS'].includes(assignment.status),
        ) ?? false
        return Number(!firstHasActiveTeamAssignment) - Number(!secondHasActiveTeamAssignment) ||
          Number(first.status === 'done') - Number(second.status === 'done')
      })
    return (
      <div className="group-task-sections">
        <section className="group-task-section">
          <h2>Công việc được giao cho tôi</h2>
          {renderTaskList(assignedToMe, tasks)}
        </section>
        <section className="group-task-section">
          <h2>Các công việc khác trong {selectedProject ? 'project' : 'nhóm'}</h2>
          {renderTaskList(assignedToOthers, tasks)}
        </section>
      </div>
    )
  }

  function renderProjectDetail() {
    if (!selectedProject || !selectedGroupId) return null
    const remainingGroupMembers = members.filter(
      (member) => !projectMembers.some((projectMember) => projectMember.id === member.id),
    )
    const matchingTasks = projectTasks.filter((task) => {
      const matchesSearch = `${task.title} ${task.description ?? ''}`
        .toLocaleLowerCase('vi-VN')
        .includes(projectTaskSearch.trim().toLocaleLowerCase('vi-VN'))
      return matchesSearch && (!projectTaskStatus || task.status === projectTaskStatus)
    })
    const projectTasksById = new Map(projectTasks.map((task) => [task.id, task]))
    const matchingTaskIds = new Set<string>()
    const matchingRootIds = new Set<string>()
    for (const task of matchingTasks) {
      let currentId = task.id
      let parentId = task.parent_task_id
      while (parentId && projectTasksById.has(parentId)) {
        currentId = parentId
        parentId = projectTasksById.get(parentId)?.parent_task_id ?? null
      }
      matchingRootIds.add(currentId)
    }
    function includeTaskTree(taskId: string) {
      if (matchingTaskIds.has(taskId)) return
      matchingTaskIds.add(taskId)
      for (const task of projectTasks) {
        if (task.parent_task_id === taskId) includeTaskTree(task.id)
      }
    }
    matchingRootIds.forEach(includeTaskTree)
    const filteredProjectTasks = projectTasks.filter((task) => matchingTaskIds.has(task.id))
    const projectTaskStats = {
      todo: projectTasks.filter((task) => task.status === 'todo').length,
      inProgress: projectTasks.filter((task) => task.status === 'in_progress').length,
      completed: projectTasks.filter((task) => task.status === 'done').length,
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
          trailingAction={
            <button type="button" className="button button--secondary" onClick={returnToProjects}>
              Quay lại dự án
            </button>
          }
        />
        <div className="tasks-content">
          <div className="page-heading project-workspace-header workspace-hero-heading workspace-hero-heading--projects">
            <div className="workspace-hero-copy">
              <span className="workspace-hero-icon" aria-hidden="true">🚀</span>
              <div>
              <p className="section-eyebrow">PROJECT · {selectedProject.status === 'completed' ? 'HOÀN THÀNH' : 'ĐANG THỰC HIỆN'}</p>
              <h1>{selectedProject.name}</h1>
              <p className="page-description">{selectedProject.description || 'Chưa có mô tả project.'}</p>
              <div className="group-card-meta">
                <span>Bắt đầu {formatDate(selectedProject.start_date)}</span>
                <span>Hạn {formatDateTime(selectedProject.due_at)}</span>
              </div>
              </div>
            </div>
            <div className="group-action-list">
              {projectCanManage && (
                <button type="button" className="button button--secondary" onClick={() => openProjectEditor(selectedProject)}>Chỉnh sửa</button>
              )}
              {projectCanManage && (
                <button type="button" className="button button--secondary" onClick={() => void archiveProject(selectedProject)}>Lưu trữ</button>
              )}
            </div>
          </div>

          {detailError && <p className="field-error" role="alert">{detailError}</p>}
          {detailLoading && <p className="info-message">Đang tải project…</p>}
          {showProjectForm && (
            <div className="content-card project-editor">
              <form className="group-form" onSubmit={(event) => void handleSaveProject(event)}>
                <label htmlFor="project-name">Tên project</label>
                <input id="project-name" required maxLength={100} value={projectForm.name} onChange={(event) => setProjectForm((current) => ({ ...current, name: event.target.value }))} />
                <label htmlFor="project-description">Mô tả</label>
                <textarea id="project-description" rows={3} maxLength={2000} value={projectForm.description} onChange={(event) => setProjectForm((current) => ({ ...current, description: event.target.value }))} />
                <label htmlFor="project-start-date">Ngày bắt đầu</label>
                <input id="project-start-date" type="date" min={selectedProject?.start_date && selectedProject.start_date.slice(0, 10) < utcDateKey() ? selectedProject.start_date.slice(0, 10) : utcDateKey()} value={projectForm.startDate} onChange={(event) => setProjectForm((current) => ({ ...current, startDate: event.target.value }))} />
                <label htmlFor="project-due-date">Hạn hoàn thành</label>
                <input id="project-due-date" type="datetime-local" min={projectForm.startDate ? `${projectForm.startDate}T00:00` : undefined} value={projectForm.dueAt} onChange={(event) => setProjectForm((current) => ({ ...current, dueAt: event.target.value }))} />
                <div className="dialog-actions">
                  <button type="button" className="button button--secondary" onClick={() => setShowProjectForm(false)}>Hủy</button>
                  <button type="submit" className="button button--primary" disabled={savingProject}>{savingProject ? 'Đang lưu…' : 'Lưu project'}</button>
                </div>
              </form>
            </div>
          )}

          <div className="group-dashboard-grid">
            <div className="group-stat-card">
              <span>Tiến độ công việc</span>
              <strong>{selectedProject.progress === null ? 'Chưa có dữ liệu tiến độ' : `${selectedProject.progress}%`}</strong>
              {selectedProject.progress !== null && <div className="progress-track"><span style={{ width: `${selectedProject.progress}%` }} /></div>}
            </div>
            <div className="group-stat-card"><span>Tổng công việc</span><strong>{selectedProject.task_total}</strong></div>
            <div className="group-stat-card"><span>Chưa bắt đầu</span><strong>{projectTaskStats.todo}</strong></div>
            <div className="group-stat-card"><span>Đang thực hiện</span><strong>{projectTaskStats.inProgress}</strong></div>
            <div className="group-stat-card"><span>Đã hoàn thành</span><strong>{projectTaskStats.completed}</strong></div>
          </div>

          <div className="group-tabs">
            {(['overview', 'tasks', 'teams', 'members', 'activity'] as const).map((value) => (
              <button key={value} type="button" className={`group-tab${projectTab === value ? ' group-tab--active' : ''}`} onClick={() => setProjectTab(value)}>
                {{ overview: 'Tổng quan', tasks: 'Công việc', teams: 'Project Team', members: 'Thành viên', activity: 'Hoạt động' }[value]}
              </button>
            ))}
          </div>

          {projectTab === 'overview' && (
            <div className="content-card project-overview">
              <div><span>Ngày bắt đầu</span><strong>{formatDate(selectedProject.start_date)}</strong></div>
              <div><span>Hạn hoàn thành</span><strong>{formatDateTime(selectedProject.due_at)}</strong></div>
              <div><span>Trạng thái project</span><strong>{selectedProject.status === 'completed' ? 'Hoàn thành' : 'Đang thực hiện'}</strong></div>
              {projectCanManage && (
                <div className="group-action-list">
                  {selectedProject.status !== 'completed' ? (
                    <button type="button" className="button button--primary" onClick={() => void confirmProjectCompletion('completed')}>Xác nhận hoàn thành</button>
                  ) : (
                    <button type="button" className="button button--secondary" onClick={() => void confirmProjectCompletion('active')}>Mở lại project</button>
                  )}
                </div>
              )}
            </div>
          )}

          {projectTab === 'tasks' && (
            <>
              <div className="project-toolbar project-task-toolbar">
                <p className="page-description">{showArchivedTasks ? 'Các công việc đã lưu trữ thuộc riêng project này.' : 'Các công việc chưa lưu trữ thuộc riêng project này.'}</p>
                <div className="group-action-list">
                  <button type="button" className="button button--secondary" aria-pressed={showArchivedTasks} onClick={() => void toggleArchivedTasks()}>
                    {showArchivedTasks ? 'Đang xem lưu trữ' : 'Công việc đã lưu trữ'}
                  </button>
                  {!showArchivedTasks && projectCanManage && <button type="button" className="button button--primary" onClick={() => openTaskEditor('create')}>+ Tạo công việc</button>}
                </div>
              </div>
              <div className="project-task-filters">
                <input
                  type="search"
                  aria-label="Tìm công việc trong project"
                  placeholder="Tìm công việc..."
                  value={projectTaskSearch}
                  onChange={(event) => setProjectTaskSearch(event.target.value)}
                />
                <select
                  aria-label="Lọc trạng thái công việc"
                  value={projectTaskStatus}
                  onChange={(event) => setProjectTaskStatus(event.target.value)}
                >
                  <option value="">Mọi trạng thái</option>
                  {Object.entries(taskStatusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </div>
              {!showArchivedTasks && renderTaskForm()}
              {renderTaskSections(filteredProjectTasks)}
            </>
          )}

          {projectTab === 'members' && (
            <div className="content-card">
              {projectCanManage && (
                <section className="project-access-invitations">
                  {selectedProject.is_project_manager && (
                    <>
                      <h3>Mời cá nhân trực tiếp vào Project</h3>
                      <form className="project-member-add" onSubmit={(event) => void sendProjectAccessInvitation(event)}>
                    <input
                      type="email"
                      required
                      aria-label="Email người cần mời vào Project"
                      placeholder="email@example.com"
                      value={projectInviteEmail}
                      onChange={(event) => setProjectInviteEmail(event.target.value)}
                    />
                    <select
                      aria-label="Vai trò người được mời"
                      value={projectInviteRole}
                      onChange={(event) => setProjectInviteRole(event.target.value as 'admin' | 'member')}
                    >
                      <option value="member">Project Member</option>
                      <option value="admin">Project Admin</option>
                    </select>
                    <button className="button button--primary" type="submit" disabled={projectInviteBusy}>
                      {projectInviteBusy ? 'Đang gửi…' : 'Mời cá nhân'}
                    </button>
                      </form>
                    </>
                  )}
                  {selectedProject.is_project_manager && projectAccessInvitations.length > 0 && (
                    <ul className="group-list compact-list">
                      {projectAccessInvitations.map((invitation) => (
                        <li key={invitation.id} className="group-list-item">
                          <div>
                            <strong>{invitation.display_name || invitation.email}</strong>
                            <small>{invitation.email} · {invitation.status}</small>
                          </div>
                          {invitation.status === 'PENDING' && (
                            <button type="button" className="button button--secondary button--small" disabled={projectInviteBusy} onClick={() => void cancelProjectAccessInvitation(invitation)}>
                              Hủy lời mời
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {projectCanManage && remainingGroupMembers.length > 0 && (
                    <div className="project-member-add project-member-add--existing">
                      <select
                        aria-label="Vai trò thành viên nhóm được thêm"
                        value={newProjectMemberRole}
                        onChange={(event) => setNewProjectMemberRole(event.target.value as 'admin' | 'member')}
                      >
                        <option value="member">Project Member</option>
                        <option value="admin">Project Admin</option>
                      </select>
                      <select aria-label="Thêm thành viên nhóm hiện có vào project" defaultValue="" onChange={(event) => { if (event.target.value) void addProjectMember(event.target.value, newProjectMemberRole); event.target.value = '' }}>
                        <option value="">Thêm người đã thuộc Nhóm</option>
                        {remainingGroupMembers.map((member) => <option key={member.id} value={member.id}>{member.display_name || member.email} · {member.email}</option>)}
                      </select>
                    </div>
                  )}
                </section>
              )}
              {projectMembers.length === 0 ? <p className="empty-state-copy">Project chưa có thành viên.</p> : (
                <ul className="group-list">
                  {projectMembers.map((member) => (
                    <li key={member.id} className="group-list-item">
                      <div><strong>{member.display_name || member.email}</strong><small>{member.email} · {member.is_project_manager ? 'Project Manager' : member.role === 'admin' ? 'Project Admin' : 'Project Member'}</small></div>
                      {selectedProject.is_project_manager && !member.is_project_manager && (
                        <div className="group-action-list">
                          <select aria-label={`Vai trò của ${member.display_name || member.email}`} value={member.role} onChange={(event) => void updateProjectMemberRole(member, event.target.value as 'admin' | 'member')}>
                            <option value="member">Project Member</option>
                            <option value="admin">Project Admin</option>
                          </select>
                          <button type="button" className="button button--secondary button--small" onClick={() => void removeProjectMember(member)}>Gỡ</button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {projectTab === 'teams' && (
            <ProjectTeams
              groupId={selectedGroupId}
              projectId={selectedProject.id}
              userId={user.id}
              teams={groups.map(({ id, name, role }) => ({ id, name, role }))}
              projectMembers={projectMembers.map(({ id, email, display_name }) => ({
                id,
                email,
                display_name,
              }))}
              projectTasks={projectTasks.map(({ id, title, parent_task_id, assignees }) => ({
                id,
                title,
                parent_task_id,
                assignees,
              }))}
              canManageProject={selectedProject.is_project_manager === true}
              onRefreshTasks={() => loadProject(selectedProject.id)}
            />
          )}

          {projectTab === 'activity' && (
            <div className="content-card">{renderActivityList(activities)}</div>
          )}
        </div>
        {commentTask && renderCommentsPanel()}
        {toast && <div className="task-toast" role="status" aria-live="polite">{toast}</div>}
      </main>
    )
  }

  if (selectedProject) {
    return renderProjectDetail()
  }

  if (!selectedGroupId || !groupDetail) {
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
          trailingAction={
            <button className="button button--secondary" type="button" onClick={onBackToProjects}>
              Quay lại Dự án
            </button>
          }
        />

        <div className="tasks-content">
          <div className="page-heading group-workspace-heading workspace-hero-heading workspace-hero-heading--groups">
            <div className="workspace-hero-copy">
              <span className="workspace-hero-icon" aria-hidden="true">👥</span>
              <div>
              <p className="section-eyebrow">QUẢN LÝ NHÓM</p>
              <h1>Nhóm của bạn</h1>
              <p className="page-description">Theo dõi nhóm, quyền truy cập và lời mời từ một nơi.</p>
              </div>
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
                    <span className="group-badge" aria-hidden="true">👥</span>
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
      <WorkspaceTopbar
        user={user}
        searchText={searchText}
        onSearchTextChange={onSearchTextChange}
        unreadNotificationCount={unreadNotificationCount}
        onOpenNavigation={onOpenNavigation}
        onOpenNotifications={onOpenNotifications}
        onSearchTasks={onSearchTasks}
        trailingAction={
          <button className="button button--secondary" type="button" onClick={returnToGroupList}>
            Quay lại danh sách
          </button>
        }
      />

      <div className="tasks-content">
        <div className="page-heading group-workspace-heading workspace-hero-heading workspace-hero-heading--groups">
          <div className="workspace-hero-copy">
            <span className="workspace-hero-icon" aria-hidden="true">🤝</span>
            <div>
            <p className="section-eyebrow">NHÓM</p>
            <h1>{groupDetail.name}</h1>
            <p className="page-description">{groupDetail.description || 'Chưa có mô tả cho nhóm.'}</p>
            </div>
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
          <>
            <div className="project-toolbar">
              <p className="page-description">Công việc chung thuộc nhóm, độc lập với các project.</p>
              <div className="group-action-list">
                <button type="button" className="button button--secondary" aria-pressed={showArchivedTasks} onClick={() => void toggleArchivedTasks()}>
                  {showArchivedTasks ? 'Đang xem lưu trữ' : 'Công việc đã lưu trữ'}
                </button>
                {!showArchivedTasks && canManageGroup && <button type="button" className="button button--primary" onClick={() => openTaskEditor('create')}>+ Tạo công việc</button>}
              </div>
            </div>
            {!showArchivedTasks && renderTaskForm()}
            {renderTaskSections(groupTasks)}
          </>
        )}

        {tab === 'projects' && (
          <>
            <div className="project-toolbar">
              <p className="page-description">Mỗi project có danh sách thành viên và quyền truy cập riêng.</p>
              <div className="group-action-list">
                <button type="button" className="button button--secondary" aria-pressed={showArchivedProjects} onClick={() => void toggleArchivedProjects()}>
                  {showArchivedProjects ? 'Đang xem project lưu trữ' : 'Project đã lưu trữ'}
                </button>
                {!showArchivedProjects && canManageGroup && <button type="button" className="button button--primary" onClick={() => openProjectEditor()}>+ Tạo project</button>}
              </div>
            </div>
            {showProjectForm && (
              <div className="content-card project-editor">
                <form className="group-form" onSubmit={(event) => void handleSaveProject(event)}>
                  <label htmlFor="project-name">Tên project</label>
                  <input id="project-name" required maxLength={100} value={projectForm.name} onChange={(event) => setProjectForm((current) => ({ ...current, name: event.target.value }))} />
                  <label htmlFor="project-description">Mô tả</label>
                  <textarea id="project-description" rows={3} maxLength={2000} value={projectForm.description} onChange={(event) => setProjectForm((current) => ({ ...current, description: event.target.value }))} />
                  <label htmlFor="project-start-date">Ngày bắt đầu</label>
                  <input id="project-start-date" type="date" min={utcDateKey()} value={projectForm.startDate} onChange={(event) => setProjectForm((current) => ({ ...current, startDate: event.target.value }))} />
                  <label htmlFor="project-due-date">Hạn hoàn thành</label>
                  <input id="project-due-date" type="datetime-local" min={projectForm.startDate ? `${projectForm.startDate}T00:00` : undefined} value={projectForm.dueAt} onChange={(event) => setProjectForm((current) => ({ ...current, dueAt: event.target.value }))} />
                  {detailError && <p className="field-error" role="alert">{detailError}</p>}
                  <div className="dialog-actions">
                    <button type="button" className="button button--secondary" onClick={() => setShowProjectForm(false)}>Hủy</button>
                    <button type="submit" className="button button--primary" disabled={savingProject}>{savingProject ? 'Đang lưu…' : 'Tạo project'}</button>
                  </div>
                </form>
              </div>
            )}
            {projects.length === 0 ? (
              <div className="group-empty-state"><h2>Chưa có project nào</h2><p>Owner/Admin có thể tạo project để tổ chức công việc và cấp quyền riêng.</p></div>
            ) : (
              <div className="project-grid">
                {projects.map((project) => (
                  <article className="project-card" key={project.id}>
                    <button type="button" className="project-card-open" disabled={showArchivedProjects} onClick={() => openProject(project)}>
                      <div className="group-card-header">
                        <span className="group-badge">{project.name.slice(0, 1).toUpperCase()}</span>
                        <span className={`pill ${project.status === 'completed' ? 'pill--role' : ''}`}>{project.status === 'completed' ? 'Hoàn thành' : 'Đang thực hiện'}</span>
                      </div>
                      <h2>{project.name}</h2>
                      <p>{project.description || 'Không có mô tả project.'}</p>
                      <div className="project-progress">
                        <span>{project.progress === null ? 'Chưa có dữ liệu tiến độ' : `${project.task_completed}/${project.task_total} công việc · ${project.progress}%`}</span>
                        {project.progress !== null && <div className="progress-track"><span style={{ width: `${project.progress}%` }} /></div>}
                      </div>
                      <div className="group-card-meta">Bắt đầu {formatDate(project.start_date)} · Hạn {formatDate(project.due_at)}</div>
                    </button>
                    {showArchivedProjects ? (
                      (canManageGroup || project.role === 'admin') && (
                        <button type="button" className="button button--secondary button--small project-archive-button" onClick={() => void restoreProject(project)}>Khôi phục</button>
                      )
                    ) : (canManageGroup || project.role === 'admin') && <button type="button" className="button button--secondary button--small project-archive-button" onClick={() => void archiveProject(project)}>Lưu trữ</button>}
                  </article>
                ))}
              </div>
            )}
            <div className="content-card project-team-section">
              <h3>Lời mời Team tham gia Project</h3>
              {projectTeamInvitations.length === 0 ? (
                <p className="empty-state-copy">Team chưa nhận được lời mời tham gia Project nào.</p>
              ) : (
                <ul className="group-list compact-list">
                  {projectTeamInvitations.map((invitation) => (
                    <li key={invitation.id} className="group-list-item">
                      <div>
                        <strong>{invitation.project_name}</strong>
                        <small>
                          Gửi {formatDateTime(invitation.created_at)} · Hạn {formatDateTime(invitation.expires_at)}
                        </small>
                      </div>
                      <div className="group-action-list">
                        <span className="pill">{invitation.status}</span>
                        {invitation.status === 'PENDING' && currentRole === 'owner' && (
                          <>
                            <fieldset className="project-team-member-picker">
                              <legend>Chọn thành viên tham gia Project</legend>
                              {(() => {
                                const selectedIds =
                                  projectTeamInvitationMemberIds[invitation.id] ?? [user.id]
                                const selectableIds = members
                                  .filter((member) => member.id !== user.id)
                                  .map((member) => member.id)
                                const allSelected = selectableIds.every((id) => selectedIds.includes(id))
                                return (
                                  <>
                                    <div className="project-team-member-picker-header">
                                      <span>{selectedIds.length}/{members.length} thành viên được chọn</span>
                                      {selectableIds.length > 0 && (
                                        <button
                                          type="button"
                                          className="project-team-member-select-all"
                                          onClick={() => {
                                            setProjectTeamInvitationMemberIds((current) => ({
                                              ...current,
                                              [invitation.id]: allSelected
                                                ? [user.id]
                                                : [...new Set([user.id, ...selectableIds])],
                                            }))
                                          }}
                                        >
                                          {allSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}
                                        </button>
                                      )}
                                    </div>
                                    <div className="project-team-member-list">
                                      {members.map((member) => {
                                        const isLeader = member.id === user.id
                                        const isSelected = selectedIds.includes(member.id)
                                        const displayName = member.display_name || member.email
                                        return (
                                          <label
                                            key={member.id}
                                            className={`project-team-member-option${isSelected ? ' project-team-member-option--selected' : ''}`}
                                          >
                                            <input
                                              type="checkbox"
                                              checked={isSelected}
                                              disabled={isLeader}
                                              onChange={(event) => {
                                                setProjectTeamInvitationMemberIds((current) => {
                                                  const previous =
                                                    current[invitation.id] ?? [user.id]
                                                  const next = event.target.checked
                                                    ? [...new Set([...previous, member.id])]
                                                    : previous.filter((id) => id !== member.id)
                                                  return { ...current, [invitation.id]: next }
                                                })
                                              }}
                                            />
                                            <span className="project-team-member-avatar" aria-hidden="true">
                                              {displayName.trim().slice(0, 1).toLocaleUpperCase('vi-VN')}
                                            </span>
                                            <span className="project-team-member-info">
                                              <strong>{displayName}</strong>
                                              <small>{member.email}</small>
                                            </span>
                                            {isLeader ? (
                                              <span className="project-team-member-badge">Team Leader</span>
                                            ) : (
                                              <span className="project-team-member-check" aria-hidden="true">
                                                {isSelected ? '✓' : ''}
                                              </span>
                                            )}
                                          </label>
                                        )
                                      })}
                                    </div>
                                  </>
                                )
                              })()}
                            </fieldset>
                            <button
                              type="button"
                              className="button button--primary button--small"
                              onClick={() => void respondToProjectTeamInvitation(invitation, 'accept')}
                            >
                              Chấp nhận
                            </button>
                            <button
                              type="button"
                              className="button button--secondary button--small"
                              onClick={() => void respondToProjectTeamInvitation(invitation, 'reject')}
                            >
                              Từ chối
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {currentRole !== 'owner' && projectTeamInvitations.some((item) => item.status === 'PENDING') && (
                <p className="empty-state-copy">Chỉ Team Leader mới có thể phản hồi lời mời thay mặt Team.</p>
              )}
            </div>
          </>
        )}

        {tab === 'members' && (
          <>
            <div className="content-card">
              <h3>Thành viên hiện tại</h3>
              {renderMemberTable()}
            </div>
            {canManageGroup && (
              <div className="group-section-grid group-section-grid--members">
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
                  {inviteUrl && (
                    <div className="invitation-link">
                      <label htmlFor="group-invitation-link">Liên kết mời (có hiệu lực 7 ngày)</label>
                      <div>
                        <input id="group-invitation-link" readOnly value={inviteUrl} onFocus={(event) => event.currentTarget.select()} />
                        <button type="button" className="button button--secondary button--small" onClick={() => void copyInvitationLink()}>Sao chép</button>
                      </div>
                    </div>
                  )}
                  {invitations.length === 0 ? (
                    <p className="empty-state-copy">Chưa có lời mời nào đang chờ.</p>
                  ) : (
                    <ul className="group-list compact-list">
                      {invitations.map((invitation) => (
                        <li key={invitation.id} className="group-list-item">
                          <div>
                            <strong>{invitation.email}</strong>
                            <small>
                              {roleLabel(invitation.role)} · Người gửi {invitation.inviter_name} · Gửi {formatDateTime(invitation.created_at)} · Hết hạn {formatDateTime(invitation.expires_at)}
                            </small>
                          </div>
                          <div className="group-action-list">
                            <span className="pill">{new Date(invitation.expires_at).getTime() <= renderTime ? 'Đã hết hạn' : 'Đang chờ'}</span>
                            <button type="button" className="button button--secondary button--small" onClick={() => void revokeInvitation(invitation)}>Thu hồi</button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {tab === 'activity' && (
          <div className="content-card">
            {renderActivityList(activities)}
          </div>
        )}

        {canManageGroup && (
          <div className="group-section-grid">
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

      {commentTask && renderCommentsPanel()}
      {toast && <div className="task-toast" role="status" aria-live="polite">{toast}</div>}
    </main>
  )
}
