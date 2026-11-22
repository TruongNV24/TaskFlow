import { Router } from 'express'
import type { Request, Response } from 'express'
import type { Pool } from 'pg'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

function asyncRoute(
  action: (request: Request, response: Response) => Promise<void>,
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

const userTasksCte = `
  WITH eligible_tasks AS (
    SELECT
      task.id,
      task.title,
      task.status,
      task.priority,
      task.due_at,
      task.created_at,
      task.project_id,
      task.group_id,
      CASE
        WHEN task.group_id IS NULL THEN task.status
        WHEN assignment.status = 'completed' THEN 'done'
        WHEN assignment.status IN ('in_progress', 'blocked') THEN 'in_progress'
        ELSE 'todo'
      END AS user_status,
      CASE
        WHEN task.group_id IS NULL THEN task.completed_at
        ELSE assignment.completed_at
      END AS user_completed_at
    FROM tasks task
    LEFT JOIN task_assignees assignment
      ON assignment.task_id = task.id
      AND assignment.user_id = $1
      AND assignment.unassigned_at IS NULL
      AND assignment.status <> 'unassigned'
    WHERE task.archived_at IS NULL
      AND task.status <> 'cancelled'
      AND NOT EXISTS (
        SELECT 1
        FROM tasks child
        WHERE child.parent_task_id = task.id
          AND child.archived_at IS NULL
      )
      AND (
        (
          task.group_id IS NULL
          AND task.owner_user_id = $1
        )
        OR (
          task.group_id IS NOT NULL
          AND assignment.id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM group_memberships member
            JOIN groups active_group
              ON active_group.id = member.group_id
              AND active_group.archived_at IS NULL
            WHERE member.group_id = task.group_id
              AND member.user_id = $1
              AND member.left_at IS NULL
          )
          AND (
            task.project_id IS NULL
            OR             EXISTS (
              SELECT 1
              FROM project_access_memberships project_member
              WHERE project_member.project_id = task.project_id
                AND project_member.user_id = $1
                AND project_member.left_at IS NULL
            )
            OR EXISTS (
              SELECT 1
              FROM project_memberships legacy_member
              WHERE legacy_member.project_id = task.project_id
                AND legacy_member.group_id = task.group_id
                AND legacy_member.user_id = $1
                AND legacy_member.left_at IS NULL
            )
            OR EXISTS (
              SELECT 1
              FROM group_memberships admin_member
              WHERE admin_member.group_id = task.group_id
                AND admin_member.user_id = $1
                AND admin_member.left_at IS NULL
                AND admin_member.role IN ('owner', 'admin')
            )
          )
        )
      )
      AND (
        task.project_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM projects accessible_project
          WHERE accessible_project.id = task.project_id
            AND accessible_project.archived_at IS NULL
            AND (
              (
                task.group_id IS NULL
                AND accessible_project.owner_user_id = $1
              )
              OR (
                task.group_id IS NOT NULL
                AND accessible_project.group_id = task.group_id
                AND (
                  EXISTS (
                    SELECT 1
                    FROM project_access_memberships project_member
                    WHERE project_member.project_id = accessible_project.id
                      AND project_member.user_id = $1
                      AND project_member.left_at IS NULL
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM project_memberships legacy_member
                    WHERE legacy_member.project_id = accessible_project.id
                      AND legacy_member.group_id = task.group_id
                      AND legacy_member.user_id = $1
                      AND legacy_member.left_at IS NULL
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM group_memberships admin_member
                    WHERE admin_member.group_id = task.group_id
                      AND admin_member.user_id = $1
                      AND admin_member.left_at IS NULL
                      AND admin_member.role IN ('owner', 'admin')
                  )
                )
              )
            )
        )
      )
  )
`

export function createDashboardRouter(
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
    '/overview',
    asyncRoute(async (request, response) => {
      const user = request.authenticatedUser
      if (!user) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }

      const projectPageValue = request.query.projectPage
      const projectPage =
        projectPageValue === undefined
          ? 1
          : typeof projectPageValue === 'string' &&
              /^[1-9]\d{0,3}$/.test(projectPageValue)
            ? Number(projectPageValue)
            : Number.NaN
      if (!Number.isInteger(projectPage) || projectPage > 1000) {
        response.status(400).json({
          error: 'invalid_query',
          message: 'Trang dự án không hợp lệ.',
        })
        return
      }

      const projectPageSize = 6
      const [taskSummary, importantTasks, monthlyActivity, projects, activities] =
        await Promise.all([
          pool.query(
            `${userTasksCte}
             SELECT
               count(*)::integer AS total,
               count(*) FILTER (WHERE user_status = 'todo')::integer AS todo,
               count(*) FILTER (WHERE user_status = 'in_progress')::integer AS in_progress,
               count(*) FILTER (WHERE user_status = 'done')::integer AS done,
               count(*) FILTER (
                 WHERE user_status NOT IN ('done', 'cancelled')
                   AND due_at < now()
               )::integer AS overdue
             FROM eligible_tasks`,
            [user.id],
          ),
          pool.query(
            `${userTasksCte}
             SELECT
               task.id,
               task.title,
               task.user_status AS status,
               task.priority,
               task.due_at,
               task.project_id,
               task.group_id,
               project.name AS project_name,
               team.name AS group_name,
               CASE
                 WHEN task.group_id IS NULL AND task.project_id IS NOT NULL
                   THEN 'personal_project'
                 WHEN task.group_id IS NOT NULL AND task.project_id IS NOT NULL
                   THEN 'group_project'
                 WHEN task.group_id IS NOT NULL THEN 'group'
                 ELSE 'personal'
               END AS task_type
             FROM eligible_tasks task
             LEFT JOIN projects project ON project.id = task.project_id
             LEFT JOIN groups team ON team.id = task.group_id
             WHERE task.user_status NOT IN ('done', 'cancelled')
             ORDER BY
               CASE
                 WHEN task.due_at < now() THEN 0
                 WHEN task.due_at < now() + interval '7 days' THEN 1
                 ELSE 2
               END,
               task.due_at ASC NULLS LAST,
               CASE task.priority
                 WHEN 'urgent' THEN 0
                 WHEN 'high' THEN 1
                 WHEN 'medium' THEN 2
                 ELSE 3
               END,
               task.created_at DESC
             LIMIT 8`,
            [user.id],
          ),
          pool.query(
            `${userTasksCte},
             months AS (
               SELECT generate_series(
                 date_trunc('month', current_date) - interval '5 months',
                 date_trunc('month', current_date),
                 interval '1 month'
               )::date AS month_start
             )
             SELECT
               to_char(months.month_start, 'YYYY-MM') AS month,
               count(task.id) FILTER (
                 WHERE task.created_at >= months.month_start
                   AND task.created_at < months.month_start + interval '1 month'
               )::integer AS created,
               count(task.id) FILTER (
                 WHERE task.user_status = 'done'
                   AND task.user_completed_at >= months.month_start
                   AND task.user_completed_at < months.month_start + interval '1 month'
               )::integer AS completed
             FROM months
             LEFT JOIN eligible_tasks task
               ON (
                 task.created_at >= months.month_start
                 AND task.created_at < months.month_start + interval '1 month'
               )
               OR (
                 task.user_status = 'done'
                 AND task.user_completed_at >= months.month_start
                 AND task.user_completed_at < months.month_start + interval '1 month'
               )
             GROUP BY months.month_start
             ORDER BY months.month_start`,
            [user.id],
          ),
          pool.query(
            `SELECT
               project.id,
              count(*) OVER ()::integer AS total_count,
              project.name,
               project.status,
               project.start_date,
               project.due_at,
               project.group_id,
               team.name AS group_name,
               CASE WHEN project.group_id IS NULL THEN 'personal' ELSE 'group' END AS project_type,
               progress.task_total AS active_task_count,
               CASE WHEN progress.task_total = 0 THEN NULL
                 ELSE round(
                   progress.task_completed::numeric * 100 / progress.task_total
                 )::integer
               END AS progress
             FROM projects project
             LEFT JOIN groups team ON team.id = project.group_id
             CROSS JOIN LATERAL (
               SELECT
                 count(*)::integer AS task_total,
                 count(*) FILTER (WHERE task.status = 'done')::integer AS task_completed
               FROM tasks task
               WHERE task.project_id = project.id
                 AND task.archived_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1
                   FROM tasks child
                   WHERE child.parent_task_id = task.id
                     AND child.archived_at IS NULL
                 )
             ) progress
             WHERE project.archived_at IS NULL
               AND (project.group_id IS NULL OR team.archived_at IS NULL)
               AND (
                 project.owner_user_id = $1
                 OR (
                   project.group_id IS NOT NULL
                   AND (
                     EXISTS (
                       SELECT 1
                       FROM project_access_memberships project_member
                       WHERE project_member.project_id = project.id
                         AND project_member.user_id = $1
                         AND project_member.left_at IS NULL
                     )
                     OR EXISTS (
                       SELECT 1
                       FROM project_memberships legacy_member
                       WHERE legacy_member.project_id = project.id
                         AND legacy_member.group_id = project.group_id
                         AND legacy_member.user_id = $1
                         AND legacy_member.left_at IS NULL
                     )
                     OR EXISTS (
                       SELECT 1
                       FROM group_memberships member
                       WHERE member.group_id = project.group_id
                         AND member.user_id = $1
                         AND member.left_at IS NULL
                         AND member.role IN ('owner', 'admin')
                     )
                   )
                 )
               )
             ORDER BY project.updated_at DESC, project.name, project.id
             LIMIT $2 OFFSET $3`,
            [user.id, projectPageSize, (projectPage - 1) * projectPageSize],
          ),
          pool.query(
            `SELECT
               activity.id,
               activity.event_type,
               activity.target_type,
               activity.metadata,
               activity.created_at,
               actor.display_name AS actor_name,
               team.name AS group_name
             FROM activity_logs activity
             JOIN group_memberships member
               ON member.group_id = activity.group_id
               AND member.user_id = $1
               AND member.left_at IS NULL
             LEFT JOIN users actor ON actor.id = activity.actor_user_id
             LEFT JOIN tasks target_task
               ON activity.target_type = 'task'
               AND target_task.id = activity.target_id
               AND target_task.group_id = activity.group_id
             LEFT JOIN projects target_project
               ON target_project.id = CASE
                 WHEN activity.target_type = 'project' THEN activity.target_id
                 ELSE target_task.project_id
               END
               AND target_project.group_id = activity.group_id
             JOIN groups team
               ON team.id = activity.group_id
               AND team.archived_at IS NULL
             WHERE activity.group_id IS NOT NULL
               AND (
                 activity.target_type NOT IN ('task', 'project')
                 OR (
                   activity.target_type = 'task'
                   AND target_task.id IS NOT NULL
                   AND target_task.archived_at IS NULL
                   AND (
                     target_task.project_id IS NULL
                     OR (
                       target_project.archived_at IS NULL
                       AND (
                         EXISTS (
                           SELECT 1
                           FROM project_access_memberships project_member
                           WHERE project_member.project_id = target_project.id
                             AND project_member.user_id = $1
                             AND project_member.left_at IS NULL
                         )
                         OR EXISTS (
                           SELECT 1
                           FROM project_memberships legacy_member
                           WHERE legacy_member.project_id = target_project.id
                             AND legacy_member.user_id = $1
                             AND legacy_member.left_at IS NULL
                         )
                         OR member.role IN ('owner', 'admin')
                       )
                     )
                   )
                 )
                 OR (
                   activity.target_type = 'project'
                   AND target_project.id IS NOT NULL
                   AND target_project.archived_at IS NULL
                   AND (
                     EXISTS (
                       SELECT 1
                       FROM project_access_memberships project_member
                       WHERE project_member.project_id = target_project.id
                         AND project_member.user_id = $1
                         AND project_member.left_at IS NULL
                     )
                     OR EXISTS (
                       SELECT 1
                       FROM project_memberships legacy_member
                       WHERE legacy_member.project_id = target_project.id
                         AND legacy_member.user_id = $1
                         AND legacy_member.left_at IS NULL
                     )
                     OR member.role IN ('owner', 'admin')
                   )
                 )
               )
             ORDER BY activity.created_at DESC
             LIMIT 5`,
            [user.id],
          ),
        ])

      response.json({
        generatedAt: Date.now(),
        user: { id: user.id, displayName: user.displayName },
        taskStats: taskSummary.rows[0] ?? {
          total: 0,
          todo: 0,
          in_progress: 0,
          done: 0,
          overdue: 0,
        },
        importantTasks: importantTasks.rows,
        monthlyActivity: monthlyActivity.rows,
        projects: projects.rows,
        projectTotal: Number(projects.rows[0]?.total_count ?? 0),
        projectPage,
        projectPageSize,
        recentActivities: activities.rows,
      })
    }),
  )

  return router
}
