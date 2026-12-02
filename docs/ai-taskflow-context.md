# TaskFlow AI context and counting rules

The AI chat endpoint retrieves read-only context on the backend, scoped to the
authenticated session user. General questions do not query TaskFlow data.
Project, Team, personal-work, and notification context are fetched only when
the question calls for that scope.

## Personal workload

Personal workload follows the dashboard `eligible_tasks` rules:

- Include non-archived tasks whose status is not `cancelled`.
- Count leaf tasks only; a task with any non-archived child is not counted, so
  parent tasks and subtasks are never counted twice.
- Personal tasks must be owned by the authenticated user. Group tasks need an
  active assignment to that user, active Team membership, and current project
  access where applicable.
- For group tasks, assignment status `completed` maps to task status `done`;
  `in_progress` and `blocked` map to `in_progress`; other active assignments
  map to `todo`. Personal task status is the task's own status.
- Incomplete means the resulting status is neither `done` nor `cancelled`.
  Overdue means incomplete with `due_at < now()`. Upcoming means incomplete
  with `due_at >= now()` and before `now() + interval '7 days'`.
- Assignment kind is retained in task details. A Team Leader responsibility
  assignment is classified as `team_responsibility`, not as a second direct
  assignment. The partial unique active-assignment constraint and leaf-only
  counting ensure one user/task row contributes once.
- Summary counts cover all eligible tasks; at most 20 task details are sent to
  Gemini, with a truncation flag when detail is omitted.

## Project progress

Project access follows the dashboard's active owner/Project Manager,
`project_access_memberships`, legacy `project_memberships`, and Team
owner/admin checks. Archived projects and archived Teams are excluded.

Project progress reuses the dashboard calculation: count all non-archived leaf
tasks as the denominator (including `cancelled` leaf tasks), count leaf tasks
with status `done` as completed, then round the completed percentage to an
integer. This progress denominator is intentionally distinct from active
workload counts, which exclude cancelled tasks. Project incomplete/overdue
counts exclude both `done` and `cancelled`. Up to eight incomplete task details
are included per project, with a truncation flag, and the project list is
capped at 12.

## Team assignments and member workload

- Team scope requires active project access and either an active
  `project_team_members` plus `group_memberships` relationship for that exact
  Team, or Project Manager status for that project. A Team Leader receives
  member workload detail only for the Team they lead; Project Managers receive
  detail only within their managed projects.
- Team assignment context uses the latest assignment state per task/Team;
  cancelled or released latest assignments and archived/cancelled tasks are
  excluded. `ACCEPTED`/`IN_PROGRESS` assignments expand to their active Team
  task scope using the existing ancestor/child rules and count non-archived
  leaf tasks once, stopping when a child has its own active Team assignment.
  `PENDING`/`COMPLETED` assignments are not active inherited scopes and count
  once at their assigned task, without counting its children as a second
  assignment. Team progress is completed reported assignment count divided by
  this total; pending counts only `PENDING`, and incomplete/overdue exclude
  `COMPLETED`.
- When historical assignments coexist with a reassignment, the latest
  assignment per task and Team is selected before cancelled/released
  assignments are filtered out, so an old completed record is not revived
  after a later cancellation.
- A task assigned to more than one Team is counted once in each Team's own
  scope, but once in the user's personal workload if the user has an active
  assignment.
- Child tasks inherit Team scope for context summaries. Member workload counts
  distinct incomplete leaf tasks reached through that inherited scope and an
  active, incomplete Team responsibility assignment. It is shown only to the
  project manager or that project's Team Leader; no performance rating or
  unsupported judgment is inferred.
- Up to 10 Team task details are provided per Team; the Team list is capped at
  15. Authorized member workload details are capped at 12 per Team, with the
  total matching member count and member-detail truncation flag retained
  separately. Up to five unread notifications are supplied, with a truncation
  flag when additional unread notifications exist.

All deadline comparisons use PostgreSQL `now()` and the database session's
existing timezone behavior, as in the dashboard. No AI context query mutates
TaskFlow data.
