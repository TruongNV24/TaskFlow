# TaskFlow Database Implementation Plan

## Trạng thái triển khai cuối – 2026-11-20

Migration `20261120000100_team_project_participation` đã được tạo, chạy trên clone và áp dụng thành công trên database production `taskflow`.

Đã hoàn thành:

1. Backup custom-format và catalog `pg_restore --list`.
2. Restore clone `taskflow_migration_test_20261120`.
3. Preflight production; không phát hiện orphan/duplicate/scope mismatch.
4. Migration additive; không sửa migration cũ.
5. Backfill Project Manager và Project-wide access hợp lệ.
6. Kiểm thử rollback guard, re-apply, Team lifecycle, Task Assignment, archive/restore, legacy API SQL và leave behavior.
7. Legacy data reconciliation trước/sau; source và clone legacy snapshot hash khớp.

Chưa triển khai trong giai đoạn Database:

- Backend endpoints cho Team invitation/accept/reject/cancel.
- Backend endpoints chọn/hủy Project Team Members.
- Frontend Team participation.
- Notification/activity cho các workflow mới.
- Contract đổi reader/writer hoặc xóa schema compatibility.

## Bổ sung quyết định phạm vi ngày 2026-11-20

TaskFlow chốt kiến trúc không triển khai Organization và Department. `groups` được xem là Team về mặt nghiệp vụ; `group_memberships` được xem là Team Membership; API và URL Group cũ được giữ trong giai đoạn tương thích.

Thiết kế Team/Project không thêm Organization. `project_teams` biểu diễn quan hệ nhiều-nhiều. `project_team_invitations` lưu lifecycle lời mời. `project_team_members` tách thành viên được chọn cho từng Team trong Project khỏi `project_memberships`, vốn chỉ quản lý quyền truy cập Project.

## Pre-implementation database audit — ngày 2026-11-20

Báo cáo chi tiết tại [database-pre-implementation-audit.md](./database-pre-implementation-audit.md).

Kết quả live database:

- PostgreSQL `18.6`, database `taskflow`.
- 18 migration đã chạy.
- 4 active Project Membership, 0 ended, 0 duplicate/orphan active.
- 4 active Group Membership, 2 Groups, 2 collaborative Projects.
- 14 active Task Assignee, 0 active Project Assignment thiếu Project Membership.
- 0 active Task Assignee có scope mismatch.

Kết luận:

- Schema thực tế bảo toàn các ràng buộc/hierarchy/trigger hiện tại.
- `project_memberships` vẫn phụ thuộc `group_id` và không thể biểu diễn đầy đủ Project-wide multi-Team access.
- `task_assignees` phụ thuộc `group_id` và cần optional `team_id` hoặc một compatibility field để phân biệt direct/team assignee.
- Không phát hiện dữ liệu hiện tại bị orphan trong audit aggregate này.
- Không được bắt đầu migration khi chưa backup, clone và reconciliation baseline.

## Kế hoạch hoàn thiện Team–Project

Thiết kế bước tiếp theo cần hai quan hệ riêng:

1. `project_team_invitations`: lifecycle lời mời Team tham gia Project.
2. `project_teams`: quan hệ Team đang tham gia Project sau khi accept.
3. `project_team_members`: thành viên Team được Team Leader chọn tham gia Project.

Không tạo `project_team_members` bằng JSON. Không ghi Team Member chung của Project nếu chỉ là Team Membership.

### Dependency order đề xuất

1. Project và Team foundation.
2. `project_team_invitations` và notification/activity handlers.
3. Accept/reject/cancel authorization.
4. `project_teams`.
5. `project_team_members`.
6. Cập nhật `project_memberships` compatibility/delegation.
7. Giao công việc cho Team.
8. Team Leader phân công cho Project Team Members.
9. Cập nhật task assignees và access checks.
10. Compatibility UI/API cho `/api/groups/**` và `/groups/...`.

Đối với giao Task, dependency thứ tự là:

1. `project_team_invitations`
2. `project_teams`
3. `project_team_members`
4. `project_memberships` compatibility/new access model
5. `task_team_assignments`
6. `task_assignees` individual assignments
7. status/progress/update authorization

### Ràng buộc migration cần kiểm tra

- `project_team_invitations.status` chỉ nhận PENDING/ACCEPTED/REJECTED/CANCELLED.
- PENDING invitation phải unique theo `(project_id,team_id)` trong thời điểm pending.
- ACCEPTED response chỉ được thực hiện bởi active Team Leader/authorized Team Manager.
- `project_teams.project_team_leader_user_id` phải là active member của Team và Project.
- `project_team_members` composite PK `(project_id,team_id,user_id)`.
- `project_team_members` phải có active Team Membership, active Project Membership và accepted `project_teams`.
- Task assignment vẫn dùng `task_assignees` và chỉ cho người nằm trong Project Team Member/Project Member được phép.
- Leaving Team, leaving Project hoặc Team leave Project set `left_at` và kết thúc assignments hiện hành theo trigger/service; không hard delete lịch sử.
- Existing `projects.group_id`, `project_memberships(group_id,project_id,user_id)` và `/api/groups/**` được giữ trong expand/compatibility.
- Không contract migration cho đến khi reader/writer và frontend đã cut over.

### Quyết định migration đã chốt

1. Preflight legacy Project Membership; phân loại active/ended/duplicate/orphan/mismatch.
2. Backfill active hợp lệ thành Project-wide access.
3. Không backfill toàn bộ người thành Project Team Member.
4. Không suy ra `projects.group_id` thành multi-Team participation nếu không có dữ liệu accept.
5. Ghi reconciliation count trước và sau; quarantine anomaly thay vì xóa.
6. Enforce unique active Project Team Leader bằng partial unique hoặc invariant transaction.
7. Enforce `task_team_assignments.status` CHECK và transition tại Backend.
8. End active membership/assignment bằng timestamps khi rời Team/Project/Project Team.

### Kịch bản kiểm thử

- Project Manager mời nhiều Team.
- Team Leader khác nhau accept/reject/cancel.
- Team Member không được nhận task nếu chưa được Team Leader chọn và chưa có Project Membership.
- Một User thuộc hai Team trong cùng Project có hai Project Team Member rows.
- Một direct Project Member không thuộc Team vẫn truy cập Project theo `project_memberships`.
- Project Team Leader khác Team Leader.
- Thay đổi Project Team Leader không thay đổi `group_memberships.role`.
- Project Manager giao task cho Team.
- Team Leader phân công cho nhiều Project Team Members.
- Rời Team thu hồi Project Team Member nhưng không tự động xóa task/comment/activity.
- Rời Project thu hồi Project Membership và kết thúc assignment active.
- Team rời Project giữ dữ liệu task/lịch sử và chặn task mới.
- Notification và Activity ghi đầy đủ invite/accept/reject/cancel/add/remove member.
- Existing Task Hierarchy, Assignee multi-user, Progress, Archive/Restore, comments, notification và authentication pass regression.

## Kết quả triển khai đã xác minh (2026-10-27)

Các migration giai đoạn đã được tạo và chạy tuần tự trên PostgreSQL 18 local, database `taskflow`. Schema sau triển khai có 21 bảng nghiệp vụ và bảng kỹ thuật `pgmigrations`; cả 21 bảng nghiệp vụ đều rỗng. Audit metadata xác nhận toàn bộ FK/CHECK đã validate, không có index invalid, và migration history ghi nhận đầy đủ.

| Migration | Giai đoạn | Trạng thái |
|---|---|---|
| `20261027000100_account_lifecycle.cjs` | Account/settings/tokens | Đã chạy |
| `20261027000200_group_membership_lifecycle.cjs` | Group owner/membership/invitations | Đã chạy |
| `20261027000300_project_scopes_and_memberships.cjs` | Project scopes/access | Đã chạy |
| `20261027000400_task_ownership_and_assignees.cjs` | Task scope/assignees | Đã chạy |
| `20261027000500_task_organization.cjs` | Labels/dependencies/checklists | Đã chạy |
| `20261027000600_task_collaboration_and_activity.cjs` | Comments/attachments/activity | Đã chạy |
| `20261027000700_notifications.cjs` | Notifications/preferences | Đã chạy |

Migration ban đầu `20261023000100_initial_schema.cjs` không bị sửa hoặc chạy lại. `tasks.assignee_user_id` được giữ nguyên; `task_assignees` dùng khóa surrogate và lưu `assigned_at`/`assigned_by_user_id` nullable để không tạo lịch sử giả. Trong local database đã xác minh không có assignment legacy cần backfill.

Các mục bên dưới là preflight, baseline và rationale của kế hoạch trước khi triển khai. Chỗ nào ghi “đề xuất”, “chưa tạo/chạy” hoặc tương tự mô tả thời điểm lập kế hoạch; trạng thái thực tế sau đó được ghi tại phần kết quả trên và [development-status.md](./development-status.md).

## 1. Scope and safety

This plan describes a forward-only implementation from the verified initial schema to the 21-business-table target. The execution record above supersedes the original pre-implementation status.

The plan is based on:

- `backend/migrations/20261023000100_initial_schema.cjs`
- PostgreSQL metadata and aggregate-only, read-only queries against local database `taskflow`
- `docs/database/database-design.md`
- `docs/database/erd.md`
- `docs/database/development-status.md`

At preflight on 2026-10-27, before the new migrations were applied, the local database had five business tables and the technical `pgmigrations` table. Migration `20261023000100_initial_schema` was recorded. Aggregate counts at that time were zero for `users`, `groups`, `group_memberships`, `projects`, and `tasks`; the checked personal-project, unscoped-task, and assigned-group-task counts were also zero. This removed the need to backfill existing rows in this local database during that rollout. It does not establish that another environment, backup, or later snapshot is empty.

Do not edit or replay the applied initial migration. Before applying this plan to any non-empty environment, repeat the preflight checks and use the conditional backfills below.

## 2. Verified baseline

### 2.1 Existing columns

At that preflight, all five business-table primary keys were UUIDs; the technical `pgmigrations` primary key was an integer. Business timestamps used `timestamp with time zone` (`timestamptz`) and defaulted to `now()` unless noted.

| Table | Verified columns |
|---|---|
| `users` | `id uuid NOT NULL DEFAULT gen_random_uuid()`; `email text NOT NULL`; `display_name text NOT NULL`; `password_hash text NOT NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; `updated_at timestamptz NOT NULL DEFAULT now()` |
| `groups` | `id uuid NOT NULL DEFAULT gen_random_uuid()`; `name text NOT NULL`; `description text NULL`; `created_by_user_id uuid NOT NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; `updated_at timestamptz NOT NULL DEFAULT now()` |
| `group_memberships` | `group_id uuid NOT NULL`; `user_id uuid NOT NULL`; `role text NOT NULL DEFAULT 'member'`; `joined_at timestamptz NOT NULL DEFAULT now()` |
| `projects` | `id uuid NOT NULL DEFAULT gen_random_uuid()`; `group_id uuid NOT NULL`; `name text NOT NULL`; `description text NULL`; `created_by_user_id uuid NOT NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; `updated_at timestamptz NOT NULL DEFAULT now()` |
| `tasks` | `id uuid NOT NULL DEFAULT gen_random_uuid()`; `title text NOT NULL`; `description text NULL`; `status text NOT NULL DEFAULT 'todo'`; `priority text NOT NULL DEFAULT 'medium'`; `created_by_user_id uuid NOT NULL`; `assignee_user_id uuid NULL`; `project_id uuid NULL`; `group_id uuid NULL`; `due_at timestamptz NULL`; `completed_at timestamptz NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; `updated_at timestamptz NOT NULL DEFAULT now()` |

### 2.2 Verified primary/unique/foreign/check constraints

| Table | Existing constraints |
|---|---|
| `users` | PK `users_pkey (id)`; unique expression index `users_email_lower_unique` on `lower(email)` |
| `groups` | PK `groups_pkey (id)`; FK `groups_created_by_user_id_fkey (created_by_user_id) → users(id) ON DELETE RESTRICT` |
| `group_memberships` | PK `group_memberships_pkey (group_id,user_id)`; FK `group_memberships_group_id_fkey → groups(id) ON DELETE RESTRICT`; FK `group_memberships_user_id_fkey → users(id) ON DELETE RESTRICT`; CHECK `group_memberships_role_check` allows `owner/admin/member` |
| `projects` | PK `projects_pkey (id)`; unique `projects_id_group_id_key (id,group_id)`; FK `projects_group_id_fkey → groups(id) ON DELETE RESTRICT`; FK `projects_created_by_user_id_fkey → users(id) ON DELETE RESTRICT` |
| `tasks` | PK `tasks_pkey (id)`; CHECK `tasks_status_check` allows `todo/in_progress/done/cancelled`; CHECK `tasks_priority_check` allows `low/medium/high/urgent`; CHECK `tasks_scope_check`; FK `tasks_created_by_user_id_fkey → users(id) ON DELETE RESTRICT`; FK `tasks_group_fk → groups(id) ON DELETE RESTRICT`; FK `tasks_project_group_fk (project_id,group_id) → projects(id,group_id) ON DELETE RESTRICT`; FK `tasks_creator_membership_fk (group_id,created_by_user_id) → group_memberships(group_id,user_id) ON DELETE RESTRICT`; FK `tasks_assignee_membership_fk (group_id,assignee_user_id) → group_memberships(group_id,user_id) ON DELETE RESTRICT` |

The original task scope CHECK permitted a task with `group_id IS NULL` only when both `project_id` and `assignee_user_id` were NULL. It did not store a personal owner. The original creator-membership and assignee-membership foreign keys proved that a membership row existed; they did not prove that the member was still active.

### 2.3 Verified indexes

| Table | Existing indexes |
|---|---|
| `users` | `users_pkey`; `users_email_lower_unique` on `lower(email)` |
| `groups` | `groups_pkey`; `groups_created_by_user_id_idx (created_by_user_id)` |
| `group_memberships` | `group_memberships_pkey (group_id,user_id)`; `group_memberships_user_id_idx (user_id)` |
| `projects` | `projects_pkey`; `projects_id_group_id_key (id,group_id)`; `projects_group_id_idx (group_id)` |
| `tasks` | `tasks_pkey`; partial `tasks_personal_owner_created_idx (created_by_user_id,created_at DESC) WHERE group_id IS NULL`; partial `tasks_group_status_idx (group_id,status) WHERE group_id IS NOT NULL`; partial `tasks_project_status_idx (project_id,status) WHERE project_id IS NOT NULL`; partial `tasks_assignee_status_idx (assignee_user_id,status) WHERE assignee_user_id IS NOT NULL`; partial `tasks_due_at_idx (due_at) WHERE due_at IS NOT NULL` |

The misleading name `tasks_personal_owner_created_idx` is the actual index name; its first column is `created_by_user_id`, not a current owner column.

## 3. Exact change plan for existing tables

The following describes the pre-implementation change design. The execution record at the top and [database-design.md](./database-design.md) describe what was actually applied.

### 3.1 `users`

**Keep:** all six existing columns, PK, and `users_email_lower_unique`.

**Add:**

| Column | Initial definition | Later constraint / purpose |
|---|---|---|
| `email_verified_at` | `timestamptz NULL` | Nullable until verification is implemented; do not mark legacy accounts verified without a policy |
| `status` | `text NULL` initially | Backfill to the approved active value, then `NOT NULL DEFAULT 'active'` and CHECK for the agreed account states |
| `deleted_at` | `timestamptz NULL` | Soft deletion/anonymization state |

**Constraints/indexes:** no new index is required for the proposed login lookup because the case-insensitive email unique index already exists. Add a status/deletion index only if measured account filtering justifies it. Decide whether email may be reused after soft deletion; the existing unique expression index includes deleted users and will continue to prevent reuse unless intentionally changed in a later reviewed migration.

### 3.2 `groups`

**Keep:** all six existing columns, PK, creator FK, and `groups_created_by_user_id_idx`.

**Add:** `archived_at timestamptz NULL`.

The current `created_by_user_id` is historical creator data; do not reinterpret or overwrite it as the current owner. Represent current group ownership by one active membership with role `owner`.

**Constraints/indexes:** no new group-row FK is required. Enforce at most one active owner with a partial unique index on `group_memberships(group_id) WHERE role = 'owner' AND left_at IS NULL`. That unique index cannot enforce the existence of at least one owner; owner transfer and owner departure must be rejected transactionally by the application, or by a carefully designed deferred constraint trigger. Add an archive/list index only after query patterns are known.

### 3.3 `group_memberships`

**Keep:** current composite PK, role CHECK, both `RESTRICT` FKs, and current user lookup index initially.

**Add:**

| Column | Definition | Constraint / purpose |
|---|---|---|
| `left_at` | `timestamptz NULL` | Active membership iff NULL |

Add CHECK `left_at IS NULL OR left_at >= joined_at`. Retain the membership row on leave so FKs and historical references remain valid. On rejoin, reactivate the same row by clearing `left_at`; this does not preserve multiple membership intervals. The deployed leave trigger records the group-leave event in `activity_logs`. If full interval history is required, approve a membership-history redesign before implementing that feature.

**Indexes:** add the partial unique active-owner index described above. Add `(user_id,left_at,group_id)` for active group lookups. It begins with `user_id` and can serve the current lookup; only consider dropping `group_memberships_user_id_idx` in a separate cleanup after checking query plans and dependent workload.

**Leave/assignment behavior:** a foreign key cannot enforce `left_at IS NULL`. The deployed triggers end active assignments when a member leaves and record the event; backend authorization must still check current membership in a transaction. Assignment history is retained in `task_assignees.unassigned_at`.

### 3.4 `projects`

**Keep initially:** `id`, group FK, creator FK, all other existing columns, PK, existing `(id,group_id)` unique constraint and current indexes.

**Add:**

| Column | Initial definition | Purpose |
|---|---|---|
| `owner_user_id` | `uuid NULL` | Owner for a personal project |
| `archived_at` | `timestamptz NULL` | Soft archive |

**Change `group_id`:** drop `NOT NULL` only after the new scope rules and compatible application release are ready.

**Add constraints:**

- FK `owner_user_id → users(id) ON DELETE RESTRICT`.
- CHECK exactly one of `owner_user_id` and `group_id` is non-NULL.
- Unique `(id,owner_user_id)` to support task-to-personal-project composite FK.
- Retain existing unique `(id,group_id)` for group-project/task scope integrity.
- Preserve existing group and creator `RESTRICT` FKs.

**Indexes:** keep `projects_group_id_idx` during migration. Add partial `(owner_user_id,updated_at DESC) WHERE owner_user_id IS NOT NULL` for personal project lists. Consider `(group_id,updated_at DESC) WHERE group_id IS NOT NULL`; it may replace the plain group index only after query-plan review.

### 3.5 `tasks`

**Keep during expand:** every existing column, PK, status and priority CHECK, creator/group/project FKs, group creator membership FK, and existing indexes. Keep `assignee_user_id` and its membership FK until the replacement table has been backfilled and all application readers/writers have moved.

**Add:**

| Column | Initial definition | Purpose |
|---|---|---|
| `owner_user_id` | `uuid NULL` | Owner of a personal task |
| `archived_at` | `timestamptz NULL` | Soft archive |

Add FK `owner_user_id → users(id) ON DELETE RESTRICT`. Add unique `(id,group_id)` to support a group-scoped task-assignee FK. Add unique `(id,owner_user_id)` only if a personal composite task/project FK is used.

**Backfill:** for rows with `group_id IS NULL`, set `owner_user_id = created_by_user_id` only after confirming the old scope CHECK holds and that the product decision is “personal task owner equals creator.” Group tasks keep `owner_user_id = NULL`. Do not infer a different owner. Validate counts and null/dual-scope rows before enforcing the replacement CHECK.

**Replace `tasks_scope_check`:** the target must require exactly one of personal `owner_user_id` or group `group_id`. A personal task must have `created_by_user_id = owner_user_id` and no group assignee. A group task must have `group_id` and a creator membership in that group. `project_id` remains nullable. Group project references must retain same-group validation; personal project references must validate `(project_id,owner_user_id)` against the personal project owner. Existing legacy data must be checked before either composite FK/CHECK is validated.

**Assignee conversion and contract:**

1. Create `task_assignees` while retaining `tasks.assignee_user_id`.
2. For each existing group task with a non-NULL assignee, insert one assignment referencing the same task/group/user.
3. Use a composite FK to `(tasks.id,tasks.group_id)` and `(group_id,user_id)` to the retained membership row. Active-member checks still require application/trigger logic.
4. The pre-migration schema had no assignment actor or assignment timestamp beyond task creation. Do not invent historical values. Keep `assigned_by_user_id` nullable for migrated legacy assignments, or omit it and rely on future activity events; new assignment writes can require an actor in the service layer.
5. Compare the number of legacy non-NULL assignees with migrated rows and verify each pair before cutover.
6. Only in a later contract migration, after application code no longer reads or writes `tasks.assignee_user_id`, remove `tasks_assignee_membership_fk`, the old assignee index, and the column. This is the first planned destructive schema step and requires an explicit backup and approval.

**Indexes:** preserve existing status/project/due indexes during expand. Add partial `(owner_user_id,status,updated_at DESC) WHERE owner_user_id IS NOT NULL`; review whether the existing group/status and project/status indexes satisfy real sort patterns before replacing them. Do not drop the personal owner/created index until query plans prove it redundant. The deployed `task_assignees` uses surrogate PK `id`, a partial unique active `(task_id,user_id)` index, and a reverse `(user_id,task_id)` index for “tasks assigned to me.”

## 4. Migration sequence

The sequence below is the original rollout plan. All seven listed migrations have since been created and applied locally, as recorded at the top of this document. The descriptions preserve the ordering, backfill rationale, and safeguards; they are not outstanding migration instructions. For another environment, repeat the preflight checks and apply the existing migrations only after confirming its state.

### Preflight for every environment

1. Confirm target server/database, applied migration list, current table/column/constraint/index metadata, and application version.
2. Take and verify a restorable backup; arrange a maintenance window if needed.
3. Run aggregate-only checks for row counts, null scope combinations, project/group consistency, creator/assignee membership, duplicate normalized emails, owner membership candidates, and existing project access assumptions. Do not export personal row contents.
4. Stop if unexpected tables, constraints, orphaned rows, duplicate keys, or unclear ownership/access semantics are found. Produce a remediation report; do not guess.
5. Confirm all application versions that will read/write during expand and contract.

### Stage 1 — Account lifecycle and auth prerequisites

**Migration applied:** `20261027000100_account_lifecycle.cjs`

1. Add nullable `users.email_verified_at`, `users.status`, `users.deleted_at`.
2. Backfill `status` to the approved default, then add NOT NULL/default/CHECK.
3. Create `user_settings` with PK/FK `user_id`.
4. Create `password_reset_tokens` and `email_verification_tokens` with user FKs, unique `token_hash`, expiry and one-time consumption columns.
5. Add `(user_id,expires_at)` cleanup indexes only if cleanup/query policy is established.

**Backfill:** only the `users.status` default for existing accounts. Do not assume prior email verification. Settings can be created lazily; no mass settings rows are required. Token tables start empty.

**MVP classification:** `users.status` is recommended for account control. Settings are optional. Reset and verification tokens are MVP only if self-service recovery or verified-email registration is included in launch scope.

### Stage 2 — Membership lifecycle and invitations

**Migration applied:** `20261027000200_group_membership_lifecycle.cjs`

1. Add `group_memberships.left_at` and its timestamp CHECK.
2. Inventory existing group owners. For each group, compare `created_by_user_id` with active membership rows and all existing `owner` roles.
3. Resolve missing/multiple/different owner cases with explicit product approval. Do not automatically promote the creator or demote an existing owner when those conflict.
4. Add the partial unique index for at most one active owner after duplicates are resolved.
5. Create `group_invitations` after role and expiry policy is settled.
6. Add the active membership lookup index.

**Backfill:** pre-migration local counts showed zero groups and memberships. In populated environments, preserve existing membership roles; seed a creator membership as owner only if no owner exists and product owner policy explicitly confirms it.

**MVP classification:** membership state and owner transfer are required for safe group access. Invitations are required if onboarding uses email invitations; otherwise can follow later.

### Stage 3 — Personal/group project scopes and explicit access

**Migration applied:** `20261027000300_project_scopes_and_memberships.cjs`

1. Add nullable `projects.owner_user_id` and `projects.archived_at`; add owner FK and composite unique `(id,owner_user_id)`.
2. Create `project_memberships` with group/project/user composite keys, role, joined/left timestamps, project FK and group-membership FK.
3. Backfill project access only after deciding the current access model. Existing schema has no project membership table, so it cannot prove which group members were intentionally authorized. Do not infer project access solely from group membership if the target requires explicit access. Obtain an owner/admin access decision for each existing project or approve a one-time legacy policy.
4. Add personal project scope CHECK while nullable values are backfilled.
5. Drop `projects.group_id NOT NULL` only after existing group rows are validated and writers support both scopes.
6. Validate scope CHECK and FK; add owner/group list indexes.

**Backfill:** the pre-migration local project count was zero. In another environment, retain every group project’s existing `group_id`, creator, name and timestamps. Do not set `owner_user_id` on group projects. The initial schema had no personal project rows to migrate.

**MVP classification:** required before shipping personal projects and per-project access control. If MVP has group projects only, the nullable-scope portion can follow after the access-control foundation.

### Stage 4 — Task ownership, scope constraints, and multi-assignee

**Migration applied:** `20261027000400_task_ownership_and_assignees.cjs`

1. Add nullable `tasks.owner_user_id` and `tasks.archived_at`.
2. Backfill personal tasks from `created_by_user_id`; validate creator/user existence, exactly-one scope, group/project consistency and membership.
3. Create scope keys and add new owner/project constraints as `NOT VALID` where supported; validate after backfill.
4. Replace `tasks_scope_check` with the reviewed XOR scope rule. Do not add a stronger invariant until all existing rows pass it.
5. Create `task_assignees` with group-scoped task/user uniqueness, assignment actor nullable for legacy conversion, and `assigned_at`.
6. Backfill each legacy `assignee_user_id` into the join table; compare counts and pairs before cutover.
7. Release application changes in expand/contract order: deploy compatible reads/writes first; dual-write only if transactionally safe; verify consistency; switch reads to the join table.
8. Retain the legacy `tasks.assignee_user_id` column and its FK/index through the compatibility window.
9. In a separate approved contract migration, remove the old FK/index/column only after no deployed app version uses them.

**Backfill:** the pre-migration local task count was zero, so no task or legacy assignment rows required backfill. For a populated target, do not set a fabricated assignment actor. Existing assignment timestamp is not available; if `assigned_at` must be non-NULL, use a documented migration timestamp as “migration observed at,” not as the historical assignment time, or allow NULL for imported history.

**MVP classification:** owner/scope constraints are required for safe personal and group task access. The schema supports `task_assignees`; whether the application exposes multiple assignees in the MVP remains a product decision. Keep `tasks.assignee_user_id` until a deliberate later expand/contract after application cutover.

### Stage 5 — Task organization

**Migration applied:** `20261027000500_task_organization.cjs`

The migration created these tables in dependency order:

1. `labels` with exactly one personal/group scope, creator/owner/group FKs and scope-specific normalized-name uniqueness.
2. `task_labels` with task/label FKs and reverse index.
3. `task_dependencies` with two task FKs, pair uniqueness, self-dependency CHECK and reverse index.
4. `task_checklists` with task FK and unique `(task_id,position)`.
5. `task_checklist_items` with checklist FK, optional completed-user FK and unique `(checklist_id,position)`.

Same-scope label/dependency checks require a trigger or transaction-level service checks; FK alone does not enforce them. Cycle detection must be serialized or protected against concurrent writes to avoid two transactions jointly creating a cycle.

**Backfill:** none from current schema. Existing descriptions are not automatically parsed into labels/checklists/dependencies.

**MVP classification:** labels and checklists are optional productivity enhancements; dependencies are post-MVP unless blocking-task workflows are explicitly required.

### Stage 6 — Comments, attachments, and activity history

**Migration applied:** `20261027000600_task_collaboration_and_activity.cjs`

1. Create `task_comments` with task/author FKs, timestamps and soft-delete fields.
2. Create `attachments` with task FK, optional same-task comment composite FK, uploader FK, unique storage key, metadata and positive-size CHECK.
3. Create `activity_logs` as append-only event metadata with user/group scope, nullable actor and indexes by scope/time.
4. Establish an allowlist for activity metadata; never store password hashes, raw tokens, session secrets or unredacted sensitive payloads.

Storage configuration is outside these database migrations. Blob/object storage keys must not be public URLs or authorization tokens. Deletion of blob and metadata needs a retryable process because a database transaction cannot atomically cover external storage.

**Backfill:** none; old task descriptions are not comments. If historical audit is required, no prior event source exists to reconstruct it.

**MVP classification:** comments may be a post-core collaboration feature. Attachments are later unless launch requires them and storage security/retention are defined. Activity logs should precede any feature that promises durable audit or assignment/member-leave history.

### Stage 7 — Notifications

**Migration applied:** `20261027000700_notifications.cjs`

1. Create `notification_preferences` with composite PK and finalized channel CHECK.
2. Create `notifications` with recipient, optional group context, type, optional target reference, minimal JSONB payload, read/expiry timestamps.
3. Add inbox ordering and partial unread indexes.
4. Define retention/cleanup before adding high-volume scheduled notification producers.

Notifications do not authorize resource access; handlers must re-check permissions when the user follows a target reference.

**Backfill:** none; no existing notification source.

**MVP classification:** usually post-MVP, unless notifications are an explicit launch requirement.

## 5. Existing-schema change summary

The table below summarizes the original plan; it is not a list of pending changes. The deployed columns and constraints are described in [database-design.md](./database-design.md).

| Existing table | Add | Alter/replace | Keep |
|---|---|---|---|
| `users` | `email_verified_at`, `status`, `deleted_at` | Backfill status then enforce NOT NULL/default/CHECK | PK, email unique expression index and existing columns |
| `groups` | `archived_at` | Owner is derived from active membership; do not repurpose creator | PK, creator FK/index and existing columns |
| `group_memberships` | `left_at`; active-owner partial unique index; active user lookup index | Add timestamp CHECK; defer replacing plain user index until reviewed | Composite PK, role CHECK, group/user `RESTRICT` FKs and existing index during rollout |
| `projects` | `owner_user_id`, `archived_at`, owner FK, `(id,owner_user_id)` unique, XOR scope CHECK | Make `group_id` nullable after expand/backfill; preserve both group and personal composite keys | PK, creator/group FKs, `(id,group_id)` unique, group index during rollout |
| `tasks` | `owner_user_id`, `archived_at`, owner/scope/project composite keys, `task_assignees` | Backfill personal owner; replace scope CHECK; eventually remove legacy assignee FK/index/column only in approved contract migration | PK, status/priority CHECKs, creator/group/project constraints and old assignee column during expand |

All proposed new indexes must be justified by representative query plans. At production scale, consider concurrent index creation and staged `NOT VALID`/`VALIDATE CONSTRAINT` to reduce blocking; confirm the selected `node-pg-migrate` transaction settings before using non-transactional DDL.

## 6. MVP versus later delivery

### Recommended database foundation for MVP

- `users` lifecycle fields are present in the schema; account registration/auth behavior still depends on the agreed policy and application implementation.
- `groups`, membership leave-state and a safe owner-transfer invariant if groups ship in MVP.
- `projects` scope and `project_memberships` before enforcing project-level access.
- `tasks` personal/group ownership and matching scope constraints.
- The schema supports `task_assignees`; whether the application exposes multiple assignees in the MVP remains a product decision. Keep `tasks.assignee_user_id` until a deliberate later expand/contract after application cutover.
- `group_invitations` if groups are joined through invitations.
- `password_reset_tokens` and `email_verification_tokens` if recovery/verification are part of the promised MVP authentication experience.

`user_settings` is not a blocker for account creation. The API authorization layer is a release prerequisite: adding correct FKs does not by itself prevent cross-group reads.

### Good post-MVP candidates

- `labels`, `task_labels`, checklists/items, and dependencies unless specifically committed in MVP.
- Comments, attachment metadata, external object storage, activity feeds, and notification delivery/preferences.
- RLS, partitioning, dashboard snapshots, and additional indexes unless security/benchmark evidence establishes the need.

The exact MVP boundary remains a product decision; schema presence alone must not be reported as a completed user-facing feature.

## 7. Data safety, access and rollback risks

| Risk | Impact | Planned mitigation |
|---|---|---|
| Production/non-local database has rows unlike the verified empty local DB | Incorrect or incomplete backfill; failed constraints | Repeat preflight on target, use counts and anomaly checks; stop on unresolved rows |
| Reinterpreting creator as group owner | Wrong ownership, privilege escalation or lockout | Preserve `created_by_user_id`; inspect all active owner memberships and get explicit resolution |
| Group membership implies project access | Cross-project data disclosure or unexpected lockout | Define a legacy access policy before creating memberships; do not grant based on group membership without approval |
| Old `tasks.assignee_user_id` removed too early | Old app version breaks; assignment data lost | Expand/contract; backfill and compare; keep old column until all readers/writers have moved |
| Legacy assignment actor/time is unknown | False audit provenance | Keep actor/time nullable or mark migration-observed time explicitly; never invent historical actor |
| FK only checks membership row exists, not active membership | Leaver remains assignable | Transactional active-member check; optional trigger; retain historical row and track revoked assignments |
| `left_at` with current membership PK cannot store repeated membership intervals | Rejoin overwrites membership period | Decide whether activity log is sufficient or approve membership-history redesign |
| Exactly one group owner cannot be enforced by simple unique index | Ownerless groups or owner transfer race | Partial unique gives at-most-one only; use transaction/deferred trigger and test concurrent transfer |
| Scope FKs/CHECKs are strengthened before cleanup | Migration validation fails or blocks writes | Add nullable/additive fields first, backfill, validate, then enforce; report bad rows |
| Task-label/dependency scope and dependency cycles | Cross-scope links or cycle races | Trigger or transactional enforcement with concurrency strategy and negative tests |
| Large indexes/constraints on a growing database | Locking and deployment outage | Measure table size; concurrent indexes/non-transactional migration only when runner supports it; stage validation |
| Rollback drops new populated tables/columns | Permanent loss of new feature data | Prefer forward fixes and app rollback; destructive `down` only on empty/unused schema with verified backup and explicit approval |
| External blob lifecycle is not atomic with PostgreSQL | Orphaned blobs or dangling metadata | Idempotent storage cleanup/reconciliation; defer attachment launch until lifecycle is specified |
| RLS with a pooled connection | Session context leakage across requests | If adopted, use transaction-local identity context and pool reset tests; otherwise enforce backend scope filters first |

### Rollback policy

- Additive migrations may be rolled back only before application writes use their new schema and after confirming the added structures contain no needed data.
- Data backfills are not automatically reversible once new code writes to the new model.
- The task assignee contract migration is deliberately last and needs an explicit backup/approval; a multi-assignee relation cannot be losslessly represented back in one legacy column.
- Do not use database reset, `DROP DATABASE`, broad table drops, or automatic data-destructive migration `down`.
- Recovery evidence must include a tested restore path; a backup that has not been restored is not a verified rollback plan.

## 8. Release gates per migration

Before each stage:

- Snapshot applied migration names, schema metadata, table counts and relevant anomaly counts.
- Confirm backup and tested restore path.
- Confirm the app version is compatible with the expand step.

After each stage:

- Verify migration history, expected columns/tables/indexes/constraints.
- Compare pre/post aggregate counts and backfill reconciliation counts.
- Test valid and invalid scope cases, wrong-group project/member/assignee references, owner transfer/leave, and app compatibility.
- Run backend tests, typecheck/build, and the relevant API integration tests before moving to the next stage.
- Record any contract/cleanup migration as a separate approved release.

No percentage completion is inferred from schema or migration presence.

## 9. Decisions required before application feature implementation

1. MVP scope: which of accounts, groups/invitations, personal projects, group projects, multiple assignees, reset/verification, labels/checklists/dependencies/comments/attachments/notifications are launch requirements? Schema availability does not mean these user-facing features are implemented.
2. Group owner rule: exactly one active owner, and which explicit operation transfers ownership?
3. Project access: role matrix, explicit membership semantics, and how to migrate access for any pre-existing group projects.
4. Group member rejoin: reactivate one membership row or preserve multiple periods; if preserving, approve an additional membership-history structure or alternative model.
5. Assignment lifecycle: support reassign history; whether to add `unassigned_at`; how to represent legacy assignment actor/time.
6. Personal task/project sharing and whether scope transfer is allowed.
7. Account deletion/anonymization, email reuse after soft-delete, verification requirements, token expiry and cleanup.
8. Allowed status/priority/roles/channels, file limits/storage policy and activity/notification retention.
9. Application authorization and transaction policy for access checks. Database triggers enforce selected scope, cycle, owner, and active-membership invariants, but do not replace request-level authorization.
10. Production-like table volume and acceptable migration locks/downtime; this affects concurrent index and validation strategy.

Before implementing application features that depend on unresolved decisions, confirm the applicable product policy and access semantics. Schema rollout is complete for the verified local database; no application feature phase is implied.
