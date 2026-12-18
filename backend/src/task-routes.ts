import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'
import {
  isValidDateOnly,
  isValidTimestamp,
  projectScheduleValidationError,
  taskTimeValidationError,
} from './task-time.js'

const taskStatuses = ['todo', 'in_progress', 'done', 'cancelled'] as const
const taskPriorities = ['low', 'medium', 'high', 'urgent'] as const
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type TaskStatus = (typeof taskStatuses)[number]
type TaskPriority = (typeof taskPriorities)[number]
type TaskView = 'all' | 'today' | 'upcoming' | 'overdue' | 'completed'
type TaskSort = 'due' | 'priority' | 'created'

interface TaskRow {
  id: string
  title: string
  description: string | null
  status: TaskStatus
  priority: TaskPriority
  start_date: Date | string | null
  started_at: Date | string | null
  due_at: Date | string | null
  completed_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
  project_id?: string | null
  group_id?: string | null
  parent_task_id?: string | null
  parent_title?: string | null
  project_name?: string | null
  assignee_status?: 'assigned' | 'in_progress' | 'completed' | 'blocked' | null
  child_count?: number
  labels: Array<{ id: string; name: string; color: string | null }>
  total_count?: string
}

export interface TaskInput {
  title?: string
  description?: string | null
  status?: TaskStatus
  priority?: TaskPriority
  startDate?: string | null
  dueAt?: string | null
  projectId?: string
  parentTaskId?: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseTaskInput(
  body: unknown,
  partial: boolean,
): { input?: TaskInput; message?: string } {
  if (!isRecord(body)) {
    return { message: 'Dữ liệu công việc không hợp lệ.' }
  }

  const input: TaskInput = {}
  if ('title' in body) {
    if (
      typeof body.title !== 'string' ||
      body.title.trim().length === 0 ||
      body.title.trim().length > 200
    ) {
      return { message: 'Tên công việc phải có từ 1 đến 200 ký tự.' }
    }
    input.title = body.title.trim()
  } else if (!partial) {
    return { message: 'Tên công việc là bắt buộc.' }
  }

  if ('description' in body) {
    if (
      body.description !== null &&
      (typeof body.description !== 'string' || body.description.length > 5000)
    ) {
      return { message: 'Mô tả không được vượt quá 5.000 ký tự.' }
    }
    input.description =
      typeof body.description === 'string'
        ? body.description.trim() || null
        : null
  }

  if ('status' in body) {
    if (
      typeof body.status !== 'string' ||
      !taskStatuses.includes(body.status as TaskStatus)
    ) {
      return { message: 'Trạng thái công việc không hợp lệ.' }
    }
    input.status = body.status as TaskStatus
  }

  if ('priority' in body) {
    if (
      typeof body.priority !== 'string' ||
      !taskPriorities.includes(body.priority as TaskPriority)
    ) {
      return { message: 'Mức ưu tiên không hợp lệ.' }
    }
    input.priority = body.priority as TaskPriority
  }

  if ('startDate' in body) {
    if (body.startDate !== null && !isValidDateOnly(body.startDate)) {
      return { message: 'Ngày bắt đầu dự kiến không hợp lệ.' }
    }
    input.startDate =
      typeof body.startDate === 'string' ? body.startDate : null
  }

  if ('dueAt' in body) {
    if (
      body.dueAt !== null &&
      !isValidTimestamp(body.dueAt)
    ) {
      return { message: 'Thời hạn không hợp lệ.' }
    }
    input.dueAt =
      typeof body.dueAt === 'string'
        ? body.dueAt
        : null
  }

  if ('projectId' in body) {
    if (typeof body.projectId !== 'string' || !uuidPattern.test(body.projectId)) {
      return { message: 'Dự án không hợp lệ.' }
    }
    input.projectId = body.projectId
  }

  if ('parentTaskId' in body) {
    if (
      body.parentTaskId !== null &&
      (typeof body.parentTaskId !== 'string' || !uuidPattern.test(body.parentTaskId))
    ) {
      return { message: 'Công việc cha không hợp lệ.' }
    }
    input.parentTaskId =
      typeof body.parentTaskId === 'string' ? body.parentTaskId : null
  }

  return { input }
}

export async function createPersonalTask(
  pool: Pool,
  ownerId: string,
  input: TaskInput,
): Promise<{ task?: TaskRow; status: number; error: string; message: string }> {
  const timeError = taskTimeValidationError(input)
  if (timeError) {
    return { status: 400, error: 'invalid_task_time', message: timeError }
  }
  if (input.projectId !== undefined) {
    return {
      status: 400,
      error: 'invalid_task_project',
      message: 'Hãy tạo công việc thuộc dự án từ trang dự án.',
    }
  }

  if (input.parentTaskId) {
    const parent = await pool.query(
      `SELECT id FROM tasks
       WHERE id = $1 AND owner_user_id = $2
         AND group_id IS NULL AND project_id IS NULL
         AND archived_at IS NULL`,
      [input.parentTaskId, ownerId],
    )
    if (!parent.rows[0]) {
      return {
        status: 400,
        error: 'invalid_task_parent',
        message: 'Công việc cha phải là công việc cá nhân đang hoạt động.',
      }
    }
  }
  const result = await pool.query<TaskRow>(
    `INSERT INTO tasks (
       title, description, status, priority, start_date, due_at,
       started_at, completed_at,
       created_by_user_id, owner_user_id, parent_task_id
     )
     VALUES (
       $1, $2, $3, $4, $5::date, $6,
       CASE WHEN $3 = 'in_progress' THEN now() ELSE NULL END,
       CASE WHEN $3 = 'done' THEN now() ELSE NULL END,
       $7, $7, $8
     )
     RETURNING id, title, description, status, priority, start_date,
       started_at, due_at, completed_at, created_at, updated_at,
       project_id, parent_task_id,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id AND child.archived_at IS NULL) AS child_count,
       '[]'::json AS labels`,
    [
      input.title,
      input.description ?? null,
      input.status ?? 'todo',
      input.priority ?? 'medium',
      input.startDate ?? null,
      input.dueAt ?? null,
      ownerId,
      input.parentTaskId ?? null,
    ],
  )
  return {
    task: result.rows[0],
    status: 201,
    error: '',
    message: '',
  }
}

export interface PersonalTaskAgentRecord {
  id: string
  title: string
  description: string | null
  status: TaskStatus
  due_at: Date | string | null
  priority: TaskPriority
  updated_at: Date | string
  start_date?: Date | string | null
  child_count: number
}

export type PersonalTaskDeleteFilter =
  | 'overdue'
  | 'completed'
  | 'not_started'
  | 'priority_low'

function personalTaskDeleteFilterSql(filter: PersonalTaskDeleteFilter): string {
  switch (filter) {
    case 'overdue':
      return `task.status NOT IN ('done', 'cancelled')
        AND task.due_at < now()`
    case 'completed':
      return `task.status = 'done'`
    case 'not_started':
      return `task.status = 'todo'`
    case 'priority_low':
      return `task.priority = 'low'`
  }
}

export async function findPersonalTasksForAgentByFilter(
  pool: Pool,
  ownerId: string,
  filter: PersonalTaskDeleteFilter,
): Promise<PersonalTaskAgentRecord[]> {
  const result = await pool.query<PersonalTaskAgentRecord>(
    `SELECT task.id, task.title, task.description, task.status, task.due_at,
       task.priority, task.updated_at::text AS updated_at, task.start_date,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = task.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks task
     WHERE task.owner_user_id = $1
       AND task.project_id IS NULL AND task.group_id IS NULL
       AND task.archived_at IS NULL
       AND ${personalTaskDeleteFilterSql(filter)}
     ORDER BY task.created_at, task.id`,
    [ownerId],
  )
  return result.rows
}

export type PersonalTaskAgentChanges = Pick<
  TaskInput,
  'title' | 'description' | 'dueAt' | 'priority'
>

export async function findPersonalTasksForAgent(
  pool: Pool,
  ownerId: string,
  target: string,
): Promise<PersonalTaskAgentRecord[]> {
  if (uuidPattern.test(target)) {
    const result = await pool.query<PersonalTaskAgentRecord>(
      `SELECT id, title, description, status, due_at, priority,
         updated_at::text AS updated_at, start_date,
         (SELECT count(*)::integer FROM tasks child
          WHERE child.parent_task_id = tasks.id
            AND child.archived_at IS NULL) AS child_count
       FROM tasks
       WHERE id = $1 AND owner_user_id = $2
         AND project_id IS NULL AND group_id IS NULL
         AND archived_at IS NULL`,
      [target, ownerId],
    )
    return result.rows
  }
  const result = await pool.query<PersonalTaskAgentRecord>(
    `SELECT id, title, description, status, due_at, priority,
       updated_at::text AS updated_at, start_date,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks
     WHERE lower(title) = lower($1) AND owner_user_id = $2
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL
     ORDER BY created_at, id
     LIMIT 6`,
    [target, ownerId],
  )
  return result.rows
}

export async function findPersonalTaskForAgentById(
  pool: Pool,
  ownerId: string,
  taskId: string,
): Promise<PersonalTaskAgentRecord[]> {
  const result = await pool.query<PersonalTaskAgentRecord>(
    `SELECT id, title, description, status, due_at, priority,
       updated_at::text AS updated_at, start_date,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks
     WHERE id::text = $1 AND owner_user_id = $2
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL`,
    [taskId, ownerId],
  )
  return result.rows
}

export async function findMostRecentPersonalTaskForAgent(
  pool: Pool,
  ownerId: string,
): Promise<PersonalTaskAgentRecord[]> {
  const result = await pool.query<PersonalTaskAgentRecord>(
    `SELECT id, title, description, status, due_at, priority,
       updated_at::text AS updated_at, start_date,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks
     WHERE owner_user_id = $1
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [ownerId],
  )
  return result.rows
}

async function archiveTaskTree(
  pool: Pool,
  ownerId: string,
  taskId: string,
  options: {
    personalOnly?: boolean
    expectedUpdatedAt?: Date | string
    expectedChildCount?: number
  } = {},
): Promise<Array<{ id: string }>> {
  const values: unknown[] = [taskId, ownerId]
  const personalScope = options.personalOnly ? 'AND project_id IS NULL' : ''
  let versionGuard = ''
  if (options.expectedUpdatedAt !== undefined) {
    values.push(options.expectedUpdatedAt)
    versionGuard = `AND updated_at = $${values.length}::timestamptz`
  }
  let childCountGuard = ''
  if (options.expectedChildCount !== undefined) {
    values.push(options.expectedChildCount)
    childCountGuard = `AND (
      SELECT count(*)::integer FROM tasks child
      WHERE child.parent_task_id = tasks.id AND child.archived_at IS NULL
    ) = $${values.length}::integer`
  }
  const personalTreeGuard = options.personalOnly
    ? `AND NOT EXISTS (
        SELECT 1 FROM task_tree scoped_task
        WHERE scoped_task.owner_user_id <> $2
          OR scoped_task.project_id IS NOT NULL
          OR scoped_task.group_id IS NOT NULL
      )`
    : ''
  const result = await pool.query<{ id: string }>(
    `WITH RECURSIVE task_tree(id, owner_user_id, project_id, group_id) AS (
       SELECT id, owner_user_id, project_id, group_id FROM tasks
       WHERE id = $1 AND owner_user_id = $2
         AND group_id IS NULL ${personalScope}
         AND archived_at IS NULL ${versionGuard} ${childCountGuard}
       UNION ALL
       SELECT child.id, child.owner_user_id, child.project_id, child.group_id
       FROM tasks child
       JOIN task_tree parent ON child.parent_task_id = parent.id
       WHERE child.archived_at IS NULL
     )
     UPDATE tasks task
     SET archived_at = now(), updated_at = now()
     WHERE task.id IN (SELECT id FROM task_tree)
       ${personalTreeGuard}
     RETURNING task.id`,
    values,
  )
  return result.rows
}

export async function archivePersonalTaskForAgent(
  pool: Pool,
  ownerId: string,
  task: Pick<PersonalTaskAgentRecord, 'id' | 'updated_at' | 'child_count'>,
): Promise<{
  archivedTaskIds?: string[]
  status: number
  error?: 'task_not_found' | 'task_changed'
  message?: string
}> {
  const archivedTaskRows = await archiveTaskTree(pool, ownerId, task.id, {
    personalOnly: true,
    expectedUpdatedAt: task.updated_at,
    expectedChildCount: task.child_count,
  })
  if (archivedTaskRows.length > 0) {
    return {
      archivedTaskIds: archivedTaskRows.map(({ id }) => id),
      status: 200,
    }
  }

  const current = await pool.query<{
    updated_at: Date | string
    child_count: number
  }>(
    `SELECT updated_at::text AS updated_at,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks
     WHERE id = $1 AND owner_user_id = $2
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL`,
    [task.id, ownerId],
  )
  const currentTask = current.rows[0]
  if (!currentTask) {
    return {
      status: 404,
      error: 'task_not_found',
      message: 'Không tìm thấy công việc cá nhân đang hoạt động.',
    }
  }
  return {
    status: 409,
    error: 'task_changed',
    message:
      'Công việc đã được thay đổi sau khi xem trước. Hãy chuẩn bị bản xem trước mới.',
  }
}

export async function archivePersonalTasksForAgent(
  pool: Pool,
  ownerId: string,
  filter: PersonalTaskDeleteFilter,
  expectedMatches: PersonalTaskAgentRecord[],
  selectedTasks: PersonalTaskAgentRecord[],
): Promise<{
  archivedTaskIds?: string[]
  status: number
  error?: 'task_changed'
  message?: string
}> {
  if (
    expectedMatches.length === 0 ||
    selectedTasks.length === 0 ||
    new Set(selectedTasks.map(({ id }) => id)).size !== selectedTasks.length
  ) {
    return {
      status: 400,
      error: 'task_changed',
      message: 'Chọn ít nhất một công việc hợp lệ để xem trước thao tác xóa.',
    }
  }

  const expectedIds = expectedMatches.map(({ id }) => id)
  const expectedUpdatedAt = expectedMatches.map(({ updated_at }) => updated_at)
  const expectedStatuses = expectedMatches.map(({ status }) => status)
  const expectedDueAt = expectedMatches.map(({ due_at }) => due_at)
  const expectedPriorities = expectedMatches.map(({ priority }) => priority)
  const expectedChildCounts = expectedMatches.map(({ child_count }) => child_count)
  const selectedIds = selectedTasks.map(({ id }) => id)
  const selectedUpdatedAt = selectedTasks.map(({ updated_at }) => updated_at)
  const selectedChildCounts = selectedTasks.map(({ child_count }) => child_count)

  const result = await pool.query<{ id: string }>(
    `WITH RECURSIVE
     expected_matches(id, updated_at, status, due_at, priority, child_count) AS (
       SELECT * FROM unnest(
         $1::uuid[], $2::timestamptz[], $3::text[],
         $4::timestamptz[], $5::text[], $6::integer[]
       )
     ),
     current_matches AS (
       SELECT task.id, task.updated_at, task.status::text AS status, task.due_at,
         task.priority::text AS priority,
         (SELECT count(*)::integer FROM tasks child
          WHERE child.parent_task_id = task.id
            AND child.archived_at IS NULL) AS child_count
       FROM tasks task
       WHERE task.owner_user_id = $7
         AND task.project_id IS NULL AND task.group_id IS NULL
         AND task.archived_at IS NULL
         AND ${personalTaskDeleteFilterSql(filter)}
     ),
     selected_roots(id, updated_at, child_count) AS (
       SELECT * FROM unnest($8::uuid[], $9::timestamptz[], $10::integer[])
     ),
     root_rows AS (
       SELECT task.id, task.owner_user_id, task.project_id, task.group_id
       FROM tasks task
       JOIN selected_roots selected ON selected.id = task.id
       WHERE task.owner_user_id = $7
         AND task.project_id IS NULL AND task.group_id IS NULL
         AND task.archived_at IS NULL
         AND task.updated_at = selected.updated_at
         AND (SELECT count(*)::integer FROM tasks child
              WHERE child.parent_task_id = task.id
                AND child.archived_at IS NULL) = selected.child_count
     ),
     valid_snapshot AS (
       SELECT
         NOT EXISTS (
           SELECT id, updated_at, status, due_at, priority, child_count
           FROM expected_matches
           EXCEPT
           SELECT id, updated_at, status, due_at, priority, child_count
           FROM current_matches
         )
         AND NOT EXISTS (
           SELECT id, updated_at, status, due_at, priority, child_count
           FROM current_matches
           EXCEPT
           SELECT id, updated_at, status, due_at, priority, child_count
           FROM expected_matches
         )
         AND (SELECT count(*) FROM root_rows) = cardinality($8::uuid[])
         AS matches
     ),
     task_tree(id, owner_user_id, project_id, group_id) AS (
       SELECT id, owner_user_id, project_id, group_id FROM root_rows
       UNION
       SELECT child.id, child.owner_user_id, child.project_id, child.group_id
       FROM tasks child
       JOIN task_tree parent ON child.parent_task_id = parent.id
       WHERE child.archived_at IS NULL
     )
     UPDATE tasks task
     SET archived_at = now(), updated_at = now()
     WHERE task.id IN (SELECT id FROM task_tree)
       AND (SELECT matches FROM valid_snapshot)
       AND NOT EXISTS (
         SELECT 1 FROM task_tree scoped_task
         WHERE scoped_task.owner_user_id <> $7
           OR scoped_task.project_id IS NOT NULL
           OR scoped_task.group_id IS NOT NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM selected_roots selected
         WHERE selected.id = task.id
           AND task.updated_at IS DISTINCT FROM selected.updated_at
       )
     RETURNING task.id`,
    [
      expectedIds,
      expectedUpdatedAt,
      expectedStatuses,
      expectedDueAt,
      expectedPriorities,
      expectedChildCounts,
      ownerId,
      selectedIds,
      selectedUpdatedAt,
      selectedChildCounts,
    ],
  )
  if (result.rows.length === 0) {
    return {
      status: 409,
      error: 'task_changed',
      message:
        'Danh sách hoặc công việc đã thay đổi sau khi xem trước. Hãy tải lại kết quả và chọn lại.',
    }
  }
  return {
    archivedTaskIds: result.rows.map(({ id }) => id),
    status: 200,
  }
}

export async function updatePersonalTaskForAgent(
  pool: Pool,
  ownerId: string,
  taskId: string,
  expectedUpdatedAt: Date | string,
  changes: PersonalTaskAgentChanges,
): Promise<{
  task?: TaskRow
  status: number
  error?: 'invalid_task' | 'invalid_task_time' | 'task_not_found' | 'task_changed'
  message?: string
}> {
  const parsed = parseTaskInput(changes, true)
  if (!parsed.input || Object.keys(parsed.input).length === 0) {
    return {
      status: 400,
      error: 'invalid_task',
      message: parsed.message ?? 'Hãy nhập ít nhất một thông tin cần cập nhật.',
    }
  }
  const current = await pool.query<PersonalTaskAgentRecord>(
    `SELECT id, title, description, status, due_at, priority,
       updated_at::text AS updated_at, start_date,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id
          AND child.archived_at IS NULL) AS child_count
     FROM tasks
     WHERE id = $1 AND owner_user_id = $2
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL`,
    [taskId, ownerId],
  )
  const existing = current.rows[0]
  if (!existing) {
    return {
      status: 404,
      error: 'task_not_found',
      message: 'Không tìm thấy công việc cá nhân đang hoạt động.',
    }
  }
  if (
    new Date(existing.updated_at).getTime() !==
    new Date(expectedUpdatedAt).getTime()
  ) {
    return {
      status: 409,
      error: 'task_changed',
      message:
        'Công việc đã được thay đổi sau khi xem trước. Hãy chuẩn bị bản xem trước mới.',
    }
  }
  const timeError = taskTimeValidationError(parsed.input, existing)
  if (timeError) {
    return {
      status: 400,
      error: 'invalid_task_time',
      message: timeError,
    }
  }

  const values = [
    taskId,
    ownerId,
    expectedUpdatedAt,
    'title' in parsed.input,
    parsed.input.title ?? null,
    'description' in parsed.input,
    parsed.input.description ?? null,
    'dueAt' in parsed.input,
    parsed.input.dueAt ?? null,
    'priority' in parsed.input,
    parsed.input.priority ?? null,
  ]
  const result = await pool.query<TaskRow>(
    `UPDATE tasks
     SET title = CASE WHEN $4::boolean THEN $5::text ELSE title END,
         description = CASE WHEN $6::boolean THEN $7::text ELSE description END,
         due_at = CASE WHEN $8::boolean THEN $9::timestamptz ELSE due_at END,
         priority = CASE WHEN $10::boolean THEN $11::text ELSE priority END,
         updated_at = now()
     WHERE id = $1 AND owner_user_id = $2
       AND project_id IS NULL AND group_id IS NULL
       AND archived_at IS NULL AND updated_at = $3::timestamptz
     RETURNING id, title, description, status, priority, start_date,
       started_at, due_at, completed_at, created_at, updated_at,
       project_id, parent_task_id,
       (SELECT count(*)::integer FROM tasks child
        WHERE child.parent_task_id = tasks.id AND child.archived_at IS NULL) AS child_count,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', label.id, 'name', label.name, 'color', label.color
         ) ORDER BY label.name)
         FROM task_labels task_label
         JOIN labels label ON label.id = task_label.label_id
         WHERE task_label.task_id = tasks.id
           AND label.owner_user_id = tasks.owner_user_id
           AND label.archived_at IS NULL
       ), '[]'::json) AS labels`,
    values,
  )
  if (!result.rows[0]) {
    return {
      status: 409,
      error: 'task_changed',
      message:
        'Công việc đã được thay đổi sau khi xem trước. Hãy chuẩn bị bản xem trước mới.',
    }
  }
  return { task: result.rows[0], status: 200 }
}

function parseProjectInput(
  body: unknown,
  partial: boolean,
): {
  input?: {
    name?: string
    description?: string | null
    startDate?: string | null
    dueAt?: string | null
    status?: 'active' | 'completed'
  }
  message?: string
} {
  if (!isRecord(body)) {
    return { message: 'Dữ liệu dự án không hợp lệ.' }
  }
  const input: {
    name?: string
    description?: string | null
    startDate?: string | null
    dueAt?: string | null
    status?: 'active' | 'completed'
  } = {}
  if ('name' in body) {
    if (
      typeof body.name !== 'string' ||
      body.name.trim().length === 0 ||
      body.name.trim().length > 100
    ) {
      return { message: 'Tên dự án phải có từ 1 đến 100 ký tự.' }
    }
    input.name = body.name.trim()
  } else if (!partial) {
    return { message: 'Tên dự án là bắt buộc.' }
  }
  if ('description' in body) {
    if (
      body.description !== null &&
      (typeof body.description !== 'string' || body.description.length > 2000)
    ) {
      return { message: 'Mô tả không được vượt quá 2.000 ký tự.' }
    }
    input.description =
      typeof body.description === 'string' ? body.description.trim() || null : null
  }
  if ('startDate' in body) {
    if (body.startDate !== null && !isValidDateOnly(body.startDate)) {
      return { message: 'Ngày bắt đầu không hợp lệ.' }
    }
    input.startDate = typeof body.startDate === 'string' ? body.startDate : null
  }
  if ('dueAt' in body) {
    if (body.dueAt !== null && !isValidTimestamp(body.dueAt)) {
      return { message: 'Thời hạn không hợp lệ.' }
    }
    input.dueAt = typeof body.dueAt === 'string' ? body.dueAt : null
  }
  if ('status' in body) {
    if (body.status !== 'active' && body.status !== 'completed') {
      return { message: 'Trạng thái dự án không hợp lệ.' }
    }
    input.status = body.status
  }
  return { input }
}

function getSingleQueryValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function hasSingleQueryValue(value: unknown): boolean {
  return typeof value === 'string'
}

function isValidDateBoundary(value: string | undefined): value is string {
  return Boolean(
    value &&
      value.length <= 40 &&
      Number.isFinite(Date.parse(value)) &&
      value.includes('T'),
  )
}

function asyncRoute(
  action: (
    request: Request,
    response: Response,
  ) => Promise<void>,
) {
  return async (
    request: Request,
    response: Response,
    next: (error?: unknown) => void,
  ) => {
    try {
      await action(request, response)
    } catch (error) {
      next(error)
    }
  }
}

const taskSelect = (statusExpression = 'task.status') => `
  SELECT
    task.id,
    task.title,
    task.description,
    ${statusExpression} AS status,
    task.priority,
    task.start_date,
    task.started_at,
    task.due_at,
    task.completed_at,
    task.created_at,
    task.updated_at,
    task.project_id,
    task.group_id,
    task.parent_task_id,
    (SELECT parent.title FROM tasks parent WHERE parent.id = task.parent_task_id) AS parent_title,
    (SELECT project.name FROM projects project WHERE project.id = task.project_id) AS project_name,
    (SELECT count(*)::integer FROM tasks child
     WHERE child.parent_task_id = task.id AND child.archived_at IS NULL) AS child_count,
    COALESCE((
      SELECT json_agg(json_build_object(
        'id', label.id,
        'name', label.name,
        'color', label.color
      ) ORDER BY label.name)
      FROM task_labels task_label
      JOIN labels label ON label.id = task_label.label_id
      WHERE task_label.task_id = task.id
        AND label.owner_user_id = task.owner_user_id
        AND label.archived_at IS NULL
    ), '[]'::json) AS labels`

export function createTaskRouter(
  pool: Pool,
  authService: AuthService,
  cookieOptions: {
    httpOnly: boolean
    secure: boolean
    sameSite: 'lax'
    path: string
  },
) {
  const router = Router()
  router.use(createRequireAuth(authService, cookieOptions))

  router.get(
    '/projects',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }

      const archivedValue = getSingleQueryValue(request.query.archived)
      if (
        (request.query.archived !== undefined &&
          !hasSingleQueryValue(request.query.archived)) ||
        (archivedValue !== undefined &&
          archivedValue !== 'true' &&
          archivedValue !== 'false')
      ) {
        response.status(400).json({
          error: 'invalid_query',
          message: 'Bộ lọc dự án đã lưu trữ không hợp lệ.',
        })
        return
      }
      const archived = archivedValue === 'true'
      const result = await pool.query(
        `SELECT p.id, p.name, p.description, p.start_date, p.due_at,
           p.status, p.completed_at, p.created_at, p.updated_at,
           progress.task_total, progress.task_completed,
           CASE WHEN progress.task_total = 0 THEN NULL
             ELSE round(progress.task_completed::numeric * 100 / progress.task_total)::integer
           END AS progress
         FROM projects p
         CROSS JOIN LATERAL (
           SELECT count(*)::integer AS task_total,
             count(*) FILTER (WHERE task.status = 'done')::integer AS task_completed
           FROM tasks task
           WHERE task.project_id = p.id
             AND task.owner_user_id = $1
             AND task.group_id IS NULL
             AND task.archived_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM tasks child
               WHERE child.parent_task_id = task.id AND child.archived_at IS NULL
             )
         ) progress
         WHERE p.owner_user_id = $1
           AND p.group_id IS NULL
           AND (($2::boolean AND p.archived_at IS NOT NULL)
             OR (NOT $2::boolean AND p.archived_at IS NULL))
         ORDER BY p.updated_at DESC`,
        [ownerId, archived],
      )
      response.json({ projects: result.rows })
    }),
  )

  router.post(
    '/projects',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      const parsed = parseProjectInput(request.body, false)
      if (!parsed.input?.name) {
        response.status(400).json({
          error: 'invalid_project',
          message: parsed.message ?? 'Dữ liệu dự án không hợp lệ.',
        })
        return
      }
      const scheduleError = projectScheduleValidationError(
        parsed.input.startDate,
        parsed.input.dueAt,
      )
      if (scheduleError) {
        response.status(400).json({ error: 'invalid_project', message: scheduleError })
        return
      }
      const result = await pool.query(
        `INSERT INTO projects (
           name, description, start_date, due_at, created_by_user_id, owner_user_id,
           group_id, status, completed_at
         )
         VALUES ($1, $2, $3::date, $4::timestamptz, $5, $5, NULL,
           $6, CASE WHEN $6 = 'completed' THEN now() ELSE NULL END)
         RETURNING id, name, description, start_date, due_at, status, completed_at,
           created_at, updated_at`,
        [
          parsed.input.name,
          parsed.input.description ?? null,
          parsed.input.startDate ?? null,
          parsed.input.dueAt ?? null,
          ownerId,
          parsed.input.status ?? 'active',
        ],
      )
      response.status(201).json({ project: result.rows[0] })
    }),
  )

  router.get(
    '/projects/:projectId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const result = await pool.query(
        `SELECT id, name, description, start_date, due_at, status, completed_at,
           created_at, updated_at,
           progress.task_total, progress.task_completed,
           CASE WHEN progress.task_total = 0 THEN NULL
             ELSE round(progress.task_completed::numeric * 100 / progress.task_total)::integer
           END AS progress
         FROM projects
         CROSS JOIN LATERAL (
           SELECT count(*)::integer AS task_total,
             count(*) FILTER (WHERE task.status = 'done')::integer AS task_completed
           FROM tasks task
           WHERE task.project_id = projects.id
             AND task.owner_user_id = $2
             AND task.group_id IS NULL
             AND task.archived_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM tasks child
               WHERE child.parent_task_id = task.id AND child.archived_at IS NULL
             )
         ) progress
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NULL
         LIMIT 1`,
        [projectId, ownerId],
      )
      if (!result.rows[0]) {
        response.status(404).json({ error: 'project_not_found', message: 'Không tìm thấy dự án.' })
        return
      }
      response.json({ project: result.rows[0] })
    }),
  )

  router.patch(
    '/projects/:projectId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const parsed = parseProjectInput(request.body, true)
      if (!parsed.input || Object.keys(parsed.input).length === 0) {
        response.status(400).json({
          error: 'invalid_project',
          message: parsed.message ?? 'Hãy nhập ít nhất một thông tin cần cập nhật.',
        })
        return
      }
      const columns = {
        name: 'name',
        description: 'description',
        startDate: 'start_date',
        dueAt: 'due_at',
        status: 'status',
      } as const
      const values: Array<string | null> = [projectId, ownerId]
      const updates = Object.entries(parsed.input).map(([key, value]) => {
        values.push(value ?? null)
        const column = columns[key as keyof typeof columns]
        return column === 'start_date'
          ? `${column} = $${values.length}::date`
          : column === 'due_at'
            ? `${column} = $${values.length}::timestamptz`
            : `${column} = $${values.length}`
      })
      if (parsed.input.status !== undefined) {
        const statusIndex = values.length
        updates.push(
          `completed_at = CASE WHEN $${statusIndex} = 'completed' THEN COALESCE(completed_at, now()) ELSE NULL END`,
        )
      }
      const result = await pool.query(
        `UPDATE projects
         SET ${updates.join(', ')}, updated_at = now()
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NULL
         RETURNING id, name, description, start_date, due_at, status, completed_at,
           created_at, updated_at`,
        values,
      )
      if (!result.rows[0]) {
        response.status(404).json({ error: 'project_not_found', message: 'Không tìm thấy dự án.' })
        return
      }
      response.json({ project: result.rows[0] })
    }),
  )

  router.delete(
    '/projects/:projectId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const result = await pool.query(
        `UPDATE projects
         SET archived_at = now(), updated_at = now()
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NULL
         RETURNING id`,
        [projectId, ownerId],
      )
      if (!result.rows[0]) {
        response.status(404).json({ error: 'project_not_found', message: 'Không tìm thấy dự án.' })
        return
      }
      response.status(204).end()
    }),
  )

  router.post(
    '/projects/:projectId/restore',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const result = await pool.query(
        `UPDATE projects
         SET archived_at = NULL, updated_at = now()
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NOT NULL
         RETURNING id`,
        [projectId, ownerId],
      )
      if (!result.rows[0]) {
        response.status(404).json({
          error: 'project_not_found',
          message: 'Không tìm thấy dự án đã lưu trữ.',
        })
        return
      }
      response.status(204).end()
    }),
  )

  router.get(
    '/projects/:projectId/tasks',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const archivedValue = getSingleQueryValue(request.query.archived)
      if (
        (request.query.archived !== undefined &&
          !hasSingleQueryValue(request.query.archived)) ||
        (archivedValue !== undefined &&
          archivedValue !== 'true' &&
          archivedValue !== 'false')
      ) {
        response.status(400).json({
          error: 'invalid_query',
          message: 'Bộ lọc công việc đã lưu trữ không hợp lệ.',
        })
        return
      }
      const archived = archivedValue === 'true'
      const result = await pool.query(
        `SELECT task.id, task.title, task.description, task.status, task.priority,
           task.start_date, task.started_at, task.due_at, task.completed_at,
           task.created_at, task.updated_at, task.parent_task_id,
           (SELECT count(*)::integer FROM tasks child
            WHERE child.parent_task_id = task.id AND child.archived_at IS NULL) AS child_count,
           '[]'::json AS labels
         FROM tasks task
         JOIN projects project ON project.id = task.project_id
         WHERE task.project_id = $1
           AND task.owner_user_id = $2
           AND task.group_id IS NULL
           AND (($3::boolean AND task.archived_at IS NOT NULL)
             OR (NOT $3::boolean AND task.archived_at IS NULL))
           AND project.owner_user_id = $2
           AND project.group_id IS NULL
           AND project.archived_at IS NULL
         ORDER BY task.parent_task_id NULLS FIRST, task.created_at`,
        [projectId, ownerId, archived],
      )
      response.json({ tasks: result.rows })
    }),
  )

  router.post(
    '/projects/:projectId/tasks',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const projectId = request.params.projectId
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (typeof projectId !== 'string' || !uuidPattern.test(projectId)) {
        response.status(400).json({ error: 'invalid_project', message: 'Dự án không hợp lệ.' })
        return
      }
      const parsed = parseTaskInput(request.body, false)
      if (!parsed.input?.title) {
        response.status(400).json({
          error: 'invalid_task',
          message: parsed.message ?? 'Dữ liệu công việc không hợp lệ.',
        })
        return
      }
      const timeError = taskTimeValidationError(parsed.input)
      if (timeError) {
        response.status(400).json({ error: 'invalid_task_time', message: timeError })
        return
      }
      if (
        parsed.input.projectId !== undefined &&
        parsed.input.projectId !== projectId
      ) {
        response.status(400).json({
          error: 'invalid_task_project',
          message: 'Không thể tạo công việc trong một dự án khác.',
        })
        return
      }
      const project = await pool.query(
        `SELECT id FROM projects
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NULL`,
        [projectId, ownerId],
      )
      if (!project.rows[0]) {
        response.status(404).json({ error: 'project_not_found', message: 'Không tìm thấy dự án.' })
        return
      }
      if (parsed.input.parentTaskId) {
        const parent = await pool.query(
          `SELECT id FROM tasks
           WHERE id = $1 AND project_id = $2 AND owner_user_id = $3
             AND group_id IS NULL AND archived_at IS NULL`,
          [parsed.input.parentTaskId, projectId, ownerId],
        )
        if (!parent.rows[0]) {
          response.status(400).json({
            error: 'invalid_task_parent',
            message: 'Công việc cha phải đang hoạt động trong cùng dự án.',
          })
          return
        }
      }
      const input = parsed.input
      const result = await pool.query(
        `INSERT INTO tasks (
           title, description, status, priority, start_date, due_at,
           started_at, completed_at, created_by_user_id, owner_user_id,
           project_id, parent_task_id
         )
         VALUES (
           $1, $2, $3, $4, $5::date, $6::timestamptz,
           CASE WHEN $3 = 'in_progress' THEN now() ELSE NULL END,
           CASE WHEN $3 = 'done' THEN now() ELSE NULL END,
           $7, $7, $8, $9
         )
         RETURNING id, title, description, status, priority, start_date,
           started_at, due_at, completed_at, created_at, updated_at,
           project_id, parent_task_id`,
        [
          input.title,
          input.description ?? null,
          input.status ?? 'todo',
          input.priority ?? 'medium',
          input.startDate ?? null,
          input.dueAt ?? null,
          ownerId,
          projectId,
          input.parentTaskId ?? null,
        ],
      )
      response.status(201).json({ task: result.rows[0] })
    }),
  )

  router.get(
    '/',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }

      const queryEntries = [
        ['view', request.query.view],
        ['status', request.query.status],
        ['priority', request.query.priority],
        ['search', request.query.search],
        ['sort', request.query.sort],
        ['page', request.query.page],
        ['pageSize', request.query.pageSize],
        ['dayStart', request.query.dayStart],
        ['dayEnd', request.query.dayEnd],
        ['archived', request.query.archived],
      ] as const

      if (
        queryEntries.some(([, value]) => value !== undefined && !hasSingleQueryValue(value))
      ) {
        response.status(400).json({
          error: 'invalid_query',
          message: 'Bộ lọc hoặc phân trang không hợp lệ.',
        })
        return
      }

      const view = getSingleQueryValue(request.query.view) ?? 'all'
      const status = getSingleQueryValue(request.query.status)
      const priority = getSingleQueryValue(request.query.priority)
      const search = getSingleQueryValue(request.query.search)?.trim() ?? ''
      const sort = getSingleQueryValue(request.query.sort) ?? 'due'
      const pageValue = Number(getSingleQueryValue(request.query.page) ?? '1')
      const pageSizeValue = Number(
        getSingleQueryValue(request.query.pageSize) ?? '20',
      )
      const dayStart = getSingleQueryValue(request.query.dayStart)
      const dayEnd = getSingleQueryValue(request.query.dayEnd)
      const archivedValue = getSingleQueryValue(request.query.archived)
      const archived = archivedValue === 'true'
      const values: Array<string | number | null | boolean> = [
        ownerId,
        status ?? null,
        priority ?? null,
      ]
      const searchIndex = values.length + 1
      values.push(search ? `%${search.replace(/[\\%_]/g, '\\$&')}%` : null)

      if (
        !['all', 'today', 'upcoming', 'overdue', 'completed'].includes(view) ||
        (status && !taskStatuses.includes(status as TaskStatus)) ||
        (priority && !taskPriorities.includes(priority as TaskPriority)) ||
        search.length > 200 ||
        !['due', 'priority', 'created'].includes(sort) ||
        (archivedValue !== undefined &&
          archivedValue !== 'true' &&
          archivedValue !== 'false') ||
        !Number.isInteger(pageValue) ||
        pageValue < 1 ||
        !Number.isInteger(pageSizeValue) ||
        pageSizeValue < 1 ||
        pageSizeValue > 50 ||
        (view === 'today' &&
          (!isValidDateBoundary(dayStart) || !isValidDateBoundary(dayEnd)))
      ) {
        response.status(400).json({
          error: 'invalid_query',
          message: 'Bộ lọc hoặc phân trang không hợp lệ.',
        })
        return
      }

      const assigneeStatusExpression = `(
        SELECT CASE
          WHEN task.parent_task_id IS NULL
            AND assignment.assignment_kind = 'team'
            AND EXISTS (
              SELECT 1
              FROM task_team_assignments tta
              JOIN project_teams team
                ON team.project_id = tta.project_id
               AND team.team_id = tta.team_id
               AND team.left_at IS NULL
              WHERE tta.task_id = task.id
                AND tta.project_id = task.project_id
                AND tta.team_id = assignment.team_id
                AND tta.status IN ('ACCEPTED', 'IN_PROGRESS', 'COMPLETED')
                AND tta.released_at IS NULL
                AND team.project_team_leader_user_id = assignment.user_id
            )
          THEN CASE
            WHEN EXISTS (
              SELECT 1
              FROM task_team_assignments tta
              WHERE tta.task_id = task.id
                AND tta.project_id = task.project_id
                AND tta.team_id = assignment.team_id
                AND tta.status = 'IN_PROGRESS'
                AND tta.released_at IS NULL
            ) THEN 'in_progress'
            WHEN EXISTS (
              SELECT 1
              FROM task_team_assignments tta
              WHERE tta.task_id = task.id
                AND tta.project_id = task.project_id
                AND tta.team_id = assignment.team_id
                AND tta.status = 'COMPLETED'
                AND tta.released_at IS NULL
            ) THEN 'completed'
            ELSE assignment.status
          END
          ELSE assignment.status
        END
        FROM task_assignees assignment
        WHERE assignment.task_id = task.id
          AND assignment.user_id = $1
          AND assignment.unassigned_at IS NULL
        LIMIT 1
      )`
      const taskStatusExpression = `CASE
        WHEN task.group_id IS NULL THEN task.status
        WHEN task.status = 'cancelled' THEN task.status
        WHEN ${assigneeStatusExpression} = 'completed' THEN 'done'
        WHEN ${assigneeStatusExpression} IN ('in_progress', 'blocked') THEN 'in_progress'
        WHEN ${assigneeStatusExpression} = 'assigned' THEN 'todo'
        ELSE task.status
      END`
      const activeProjectAssignmentPredicate = `EXISTS (
        SELECT 1
        FROM task_assignees assignment
        JOIN project_access_memberships access
          ON access.project_id = task.project_id
         AND access.user_id = assignment.user_id
         AND access.left_at IS NULL
        WHERE assignment.task_id = task.id
          AND assignment.user_id = $1
          AND assignment.unassigned_at IS NULL
          AND (
            (assignment.assignment_kind IN ('legacy', 'direct')
              AND assignment.team_id IS NULL)
            OR (assignment.assignment_kind = 'team'
              AND EXISTS (
                SELECT 1
                FROM project_team_members member
                JOIN project_teams team
                  ON team.project_id = member.project_id
                 AND team.team_id = member.team_id
                 AND team.left_at IS NULL
                WHERE member.project_id = task.project_id
                  AND member.team_id = assignment.team_id
                  AND member.user_id = assignment.user_id
                  AND member.left_at IS NULL
                  AND (
                    task.parent_task_id IS NOT NULL
                    OR team.project_team_leader_user_id = assignment.user_id
                  )
              ))
          )
      )`
      const viewFilter = {
        today: `AND task.due_at >= $${searchIndex + 1}::timestamptz
               AND task.due_at < $${searchIndex + 2}::timestamptz`,
        upcoming: `AND ${taskStatusExpression} NOT IN ('done', 'cancelled')
                   AND task.due_at >= now()`,
        overdue: `AND ${taskStatusExpression} NOT IN ('done', 'cancelled')
                  AND task.due_at < now()`,
        completed: `AND ${taskStatusExpression} = 'done'`,
        all: '',
      }[view as TaskView]
      const orderBy = {
        due: `task.due_at ASC NULLS LAST, task.created_at DESC`,
        priority: `CASE task.priority
          WHEN 'urgent' THEN 1
          WHEN 'high' THEN 2
          WHEN 'medium' THEN 3
          ELSE 4 END,
          task.due_at ASC NULLS LAST`,
        created: `task.created_at DESC`,
      }[sort as TaskSort]
      if (view === 'today') {
        values.push(dayStart ?? null, dayEnd ?? null)
      }
      const archivedIndex = values.length + 1
      values.push(archived)
      const filterValues = [...values]
      const limitIndex = values.length + 1
      values.push(pageSizeValue, (pageValue - 1) * pageSizeValue)
      const whereClause = `
         (
           (
             task.owner_user_id = $1
             AND task.group_id IS NULL
             AND task.project_id IS NULL
             AND (($${archivedIndex}::boolean AND task.archived_at IS NOT NULL)
               OR (NOT $${archivedIndex}::boolean AND task.archived_at IS NULL))
           )
           OR (
             task.project_id IS NOT NULL
             AND task.group_id IS NOT NULL
             AND task.archived_at IS NULL
             AND ${activeProjectAssignmentPredicate}
           )
         )
         AND (${taskStatusExpression} = $2::text OR $2::text IS NULL)
         AND ($3::text IS NULL OR task.priority = $3)
         AND ($${searchIndex}::text IS NULL OR (
           task.title ILIKE $${searchIndex} ESCAPE '\\'
           OR COALESCE(task.description, '') ILIKE $${searchIndex} ESCAPE '\\'
         ))
         ${viewFilter}`

      const [listResult, countResult, statsResult] =
        await Promise.all([
          pool.query<TaskRow>(
            `${taskSelect(taskStatusExpression)},
             ${assigneeStatusExpression} AS assignee_status
             FROM tasks task
             WHERE ${whereClause}
             ORDER BY ${orderBy}
             LIMIT $${limitIndex}
             OFFSET $${limitIndex + 1}`,
            values,
          ),
          pool.query<{ total: string }>(
            `SELECT count(*)::text AS total
             FROM tasks task
             WHERE ${whereClause}`,
            filterValues,
          ),
          pool.query<{
            total: string
            todo: string
            in_progress: string
            done: string
          }>(
            `SELECT
               count(*) AS total,
               count(*) FILTER (WHERE ${taskStatusExpression} = 'todo') AS todo,
               count(*) FILTER (WHERE ${taskStatusExpression} = 'in_progress') AS in_progress,
               count(*) FILTER (WHERE ${taskStatusExpression} = 'done') AS done
             FROM tasks task
             WHERE (
               (task.owner_user_id = $1 AND task.group_id IS NULL
                 AND task.project_id IS NULL
                 AND (($2::boolean AND task.archived_at IS NOT NULL)
                   OR (NOT $2::boolean AND task.archived_at IS NULL)))
               OR (task.project_id IS NOT NULL AND task.group_id IS NOT NULL
                 AND task.archived_at IS NULL
                 AND ${activeProjectAssignmentPredicate})
             )`,
            [ownerId, archived],
          ),
        ])

      response.json({
        tasks: listResult.rows,
        total: Number(countResult.rows[0]?.total ?? 0),
        page: pageValue,
        pageSize: pageSizeValue,
        stats: statsResult.rows[0] ?? {
          total: '0',
          todo: '0',
          in_progress: '0',
          done: '0',
        },
      })
    }),
  )

  router.get(
    '/:taskId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      const taskId =
        typeof request.params.taskId === 'string' ? request.params.taskId : ''
      if (!uuidPattern.test(taskId)) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }

      const result = await pool.query<TaskRow>(
        `${taskSelect()}
         FROM tasks task
         WHERE task.id = $1
           AND task.owner_user_id = $2
           AND task.group_id IS NULL
           AND task.archived_at IS NULL
         LIMIT 1`,
        [taskId, ownerId],
      )
      if (!result.rows[0]) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      response.json({ task: result.rows[0] })
    }),
  )

  router.post(
    '/',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      const parsed = parseTaskInput(request.body, false)
      if (!parsed.input) {
        response.status(400).json({
          error: 'invalid_task',
          message: parsed.message,
        })
        return
      }
      const input = parsed.input
      const created = await createPersonalTask(pool, ownerId, input)
      if (!created.task) {
        response.status(created.status).json({
          error: created.error,
          message: created.message,
        })
        return
      }
      response.status(201).json({ task: created.task })
    }),
  )

  router.patch(
    '/:taskId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      const taskId =
        typeof request.params.taskId === 'string' ? request.params.taskId : ''
      if (!uuidPattern.test(taskId)) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      const parsed = parseTaskInput(request.body, true)
      if (!parsed.input) {
        response.status(400).json({
          error: 'invalid_task',
          message: parsed.message,
        })
        return
      }
      const entries = Object.entries(parsed.input)
      if (entries.length === 0) {
        response.status(400).json({
          error: 'invalid_task',
          message: 'Hãy nhập ít nhất một thông tin cần cập nhật.',
        })
        return
      }
      if (parsed.input.projectId !== undefined) {
        response.status(400).json({
          error: 'invalid_task_project',
          message: 'Không thể chuyển công việc giữa các dự án sau khi tạo.',
        })
        return
      }
      const currentTask = await pool.query<{
        project_id: string | null
        status: TaskStatus
        start_date: Date | string | null
        due_at: Date | string | null
      }>(
        `SELECT project_id, status, start_date, due_at
         FROM tasks
         WHERE id = $1 AND owner_user_id = $2 AND group_id IS NULL
           AND archived_at IS NULL`,
        [taskId, ownerId],
      )
      if (!currentTask.rows[0]) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      const timeError = taskTimeValidationError(
        parsed.input,
        currentTask.rows[0],
      )
      if (timeError) {
        response.status(400).json({ error: 'invalid_task_time', message: timeError })
        return
      }
      const projectId = currentTask.rows[0].project_id
      if (
        parsed.input.status !== undefined &&
        parsed.input.status !== currentTask.rows[0].status
      ) {
        const children = await pool.query(
          `SELECT 1 FROM tasks
           WHERE parent_task_id = $1 AND archived_at IS NULL
           LIMIT 1`,
          [taskId],
        )
        if (children.rows[0]) {
          response.status(400).json({
            error: 'derived_task_status',
            message: 'Trạng thái công việc cha được tính từ các công việc con.',
          })
          return
        }
      }
      if ('parentTaskId' in parsed.input) {
        if (parsed.input.parentTaskId) {
          const parent = await pool.query(
            `WITH RECURSIVE descendants(id) AS (
               SELECT id FROM tasks
               WHERE parent_task_id = $1 AND archived_at IS NULL
               UNION
               SELECT child.id FROM tasks child
               JOIN descendants parent ON child.parent_task_id = parent.id
               WHERE child.archived_at IS NULL
             )
             SELECT parent.id
             FROM tasks parent
             WHERE parent.id = $2
               AND parent.project_id IS NOT DISTINCT FROM $3::uuid
               AND parent.owner_user_id = $4
               AND parent.group_id IS NULL
               AND parent.archived_at IS NULL
               AND parent.id <> $1
               AND NOT EXISTS (SELECT 1 FROM descendants WHERE id = parent.id)`,
            [taskId, parsed.input.parentTaskId, projectId, ownerId],
          )
          if (!parent.rows[0]) {
            response.status(400).json({
              error: 'invalid_task_parent',
              message: 'Công việc cha phải trong cùng dự án và không tạo vòng lặp.',
            })
            return
          }
        }
      }
      const columns: Partial<Record<keyof TaskInput, string>> = {
        title: 'title',
        description: 'description',
        status: 'status',
        priority: 'priority',
        startDate: 'start_date',
        dueAt: 'due_at',
        parentTaskId: 'parent_task_id',
      }
      const values: Array<string | null> = [taskId, ownerId]
      const assignments = entries.map(([key, value]) => {
        values.push(value as string | null)
        const parameter = `$${values.length}`
        const column = columns[key as keyof TaskInput]
        if (!column) {
          throw new Error(`Unsupported task update field: ${key}`)
        }
        if (column === 'status') {
          return `status = ${parameter},
             started_at = CASE
               WHEN ${parameter} = 'in_progress' AND status <> 'in_progress'
                 THEN now()
               ELSE started_at
             END,
             completed_at = CASE
               WHEN ${parameter} = 'done' THEN COALESCE(completed_at, now())
               ELSE completed_at
             END`
        }
        return column === 'start_date'
          ? `${column} = ${parameter}::date`
          : `${column} = ${parameter}`
      })
      const result = await pool.query<TaskRow>(
        `UPDATE tasks
         SET ${assignments.join(', ')}, updated_at = now()
         WHERE id = $1
           AND owner_user_id = $2
           AND group_id IS NULL
           AND archived_at IS NULL
         RETURNING id, title, description, status, priority, start_date,
           started_at, due_at, completed_at, created_at, updated_at,
           project_id, parent_task_id,
           (SELECT count(*)::integer FROM tasks child
            WHERE child.parent_task_id = tasks.id AND child.archived_at IS NULL) AS child_count,
           COALESCE((
             SELECT json_agg(json_build_object(
               'id', label.id, 'name', label.name, 'color', label.color
             ) ORDER BY label.name)
             FROM task_labels task_label
             JOIN labels label ON label.id = task_label.label_id
             WHERE task_label.task_id = tasks.id
               AND label.owner_user_id = tasks.owner_user_id
               AND label.archived_at IS NULL
           ), '[]'::json) AS labels`,
        values,
      )
      if (!result.rows[0]) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      response.json({ task: result.rows[0] })
    }),
  )

  router.delete(
    '/:taskId',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      const taskId =
        typeof request.params.taskId === 'string' ? request.params.taskId : ''
      if (!uuidPattern.test(taskId)) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      const archivedTaskRows = await archiveTaskTree(pool, ownerId, taskId)
      if (archivedTaskRows.length === 0) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      response.status(204).end()
    }),
  )

  router.post(
    '/:taskId/restore',
    asyncRoute(async (request, response) => {
      const ownerId = request.authenticatedUser?.id
      const taskId =
        typeof request.params.taskId === 'string' ? request.params.taskId : ''
      if (!ownerId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }
      if (!uuidPattern.test(taskId)) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc đã lưu trữ.',
        })
        return
      }
      const task = await pool.query<{
        archived_at: Date | string
        parent_archived_at: Date | string | null
        project_archived_at: Date | string | null
      }>(
        `SELECT task.archived_at, parent.archived_at AS parent_archived_at,
           project.archived_at AS project_archived_at
         FROM tasks task
         LEFT JOIN tasks parent ON parent.id = task.parent_task_id
         LEFT JOIN projects project ON project.id = task.project_id
         WHERE task.id = $1 AND task.owner_user_id = $2 AND task.group_id IS NULL
           AND task.archived_at IS NOT NULL`,
        [taskId, ownerId],
      )
      if (!task.rows[0]) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc đã lưu trữ.',
        })
        return
      }
      if (
        task.rows[0].parent_archived_at !== null ||
        task.rows[0].project_archived_at !== null
      ) {
        response.status(409).json({
          error: 'restore_parent_archived',
          message: 'Khôi phục dự án hoặc công việc cha trước khi khôi phục công việc này.',
        })
        return
      }
      const restored = await pool.query(
        `WITH RECURSIVE task_tree(id) AS (
           SELECT id FROM tasks
           WHERE id = $1 AND owner_user_id = $2 AND archived_at IS NOT NULL
           UNION ALL
           SELECT child.id
           FROM tasks child
           JOIN task_tree parent ON child.parent_task_id = parent.id
           WHERE child.archived_at = (
             SELECT root.archived_at FROM tasks root
             WHERE root.id = $1 AND root.owner_user_id = $2
           )
         )
         UPDATE tasks task
         SET archived_at = NULL, updated_at = now()
         WHERE task.id IN (SELECT id FROM task_tree)`,
        [taskId, ownerId],
      )
      if (!restored.rowCount) {
        response.status(409).json({
          error: 'restore_failed',
          message: 'Công việc đã thay đổi. Hãy tải lại danh sách rồi thử lại.',
        })
        return
      }
      response.status(204).end()
    }),
  )

  return router
}
