import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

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
  labels: Array<{ id: string; name: string; color: string | null }>
  total_count?: string
}

interface TaskInput {
  title?: string
  description?: string | null
  status?: TaskStatus
  priority?: TaskPriority
  startDate?: string | null
  dueAt?: string | null
}

function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) {
    return false
  }
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))?$/.exec(
      value,
    )
  if (!match || !isValidDateOnly(match[1]) || !Number.isFinite(Date.parse(value))) {
    return false
  }
  const [, , hours, minutes, seconds = '0', offsetHours = '0', offsetMinutes = '0'] =
    match
  return (
    Number(hours) < 24 &&
    Number(minutes) < 60 &&
    Number(seconds) < 60 &&
    Number(offsetHours) < 24 &&
    Number(offsetMinutes) < 60
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTaskInput(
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
        ? new Date(body.dueAt).toISOString()
        : null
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

const taskSelect = `
  SELECT
    task.id,
    task.title,
    task.description,
    task.status,
    task.priority,
    task.start_date,
    task.started_at,
    task.due_at,
    task.completed_at,
    task.created_at,
    task.updated_at,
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
      const values: Array<string | number | null> = [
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

      const viewFilter = {
        today: `AND task.due_at >= $${searchIndex + 1}::timestamptz
               AND task.due_at < $${searchIndex + 2}::timestamptz`,
        upcoming: `AND task.status NOT IN ('done', 'cancelled')
                   AND task.due_at >= now()`,
        overdue: `AND task.status NOT IN ('done', 'cancelled')
                  AND task.due_at < now()`,
        completed: `AND task.status = 'done'`,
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
      const filterValues = [...values]
      const limitIndex = values.length + 1
      values.push(pageSizeValue, (pageValue - 1) * pageSizeValue)
      const whereClause = `
         task.owner_user_id = $1
         AND task.group_id IS NULL
         AND task.archived_at IS NULL
         AND ($2::text IS NULL OR task.status = $2)
         AND ($3::text IS NULL OR task.priority = $3)
         AND ($${searchIndex}::text IS NULL OR (
           task.title ILIKE $${searchIndex} ESCAPE '\\'
           OR COALESCE(task.description, '') ILIKE $${searchIndex} ESCAPE '\\'
         ))
         ${viewFilter}`

      const [listResult, countResult, statsResult] =
        await Promise.all([
          pool.query<TaskRow>(
            `${taskSelect}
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
               count(*) FILTER (WHERE status = 'todo') AS todo,
               count(*) FILTER (WHERE status = 'in_progress') AS in_progress,
               count(*) FILTER (WHERE status = 'done') AS done
             FROM tasks
             WHERE owner_user_id = $1
               AND group_id IS NULL
               AND archived_at IS NULL`,
            [ownerId],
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
        `${taskSelect}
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
      const result = await pool.query<TaskRow>(
        `INSERT INTO tasks (
           title, description, status, priority, start_date, due_at,
           started_at, completed_at,
           created_by_user_id, owner_user_id
         )
         VALUES (
           $1, $2, $3, $4, $5::date, $6,
           CASE WHEN $3 = 'in_progress' THEN now() ELSE NULL END,
           CASE WHEN $3 = 'done' THEN now() ELSE NULL END,
           $7, $7
         )
         RETURNING id, title, description, status, priority, start_date,
           started_at, due_at, completed_at, created_at, updated_at,
           '[]'::json AS labels`,
        [
          input.title,
          input.description ?? null,
          input.status ?? 'todo',
          input.priority ?? 'medium',
          input.startDate ?? null,
          input.dueAt ?? null,
          ownerId,
        ],
      )
      response.status(201).json({ task: result.rows[0] })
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
      const columns: Record<keyof TaskInput, string> = {
        title: 'title',
        description: 'description',
        status: 'status',
        priority: 'priority',
        startDate: 'start_date',
        dueAt: 'due_at',
      }
      const values: Array<string | null> = [taskId, ownerId]
      const assignments = entries.map(([key, value]) => {
        values.push(value as string | null)
        const parameter = `$${values.length}`
        const column = columns[key as keyof TaskInput]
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
      const result = await pool.query(
        `UPDATE tasks
         SET archived_at = now(), updated_at = now()
         WHERE id = $1
           AND owner_user_id = $2
           AND group_id IS NULL
           AND archived_at IS NULL
         RETURNING id`,
        [taskId, ownerId],
      )
      if (!result.rows[0]) {
        response.status(404).json({
          error: 'task_not_found',
          message: 'Không tìm thấy công việc.',
        })
        return
      }
      response.status(204).end()
    }),
  )

  return router
}
