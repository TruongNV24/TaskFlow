# Database Pre-Implementation Audit

Ngày kiểm tra: 2026-11-20

Phạm vi: đọc-only PostgreSQL thực tế. Không tạo migration, không UPDATE/INSERT/DELETE, không chỉnh sửa schema hoặc migration.

## 1. Kết luận tổng quan

## Phần cập nhật sau triển khai – 2026-11-20

Sau báo cáo audit ban đầu, migration `20261120000100_team_project_participation` đã được triển khai thành công trên PostgreSQL `taskflow`:

- Backup custom-format được tạo tại `E:\TaskFlowDatabaseBackups\taskflow-pre-team-migration-20261120.dump`.
- Backup catalog được đọc bằng `pg_restore --list`.
- Restore clone `taskflow_migration_test_20261120` thành công.
- Migration được apply/rollback/re-apply trên clone.
- Migration production được ghi trong `pgmigrations` với 19 migration tổng cộng.
- Live metadata: 28 bảng nghiệp vụ, 29 primary keys, 67 foreign keys, 45 check constraints, 14 unique constraints, 93 indexes, 37 user triggers.
- Source và clone có cùng dữ liệu legacy quan trọng sau migration; không phát sinh team participation tự động.

Các bảng/cột mới đã triển khai: `project_access_memberships`, `project_team_invitations`, `project_teams`, `project_team_members`, `task_team_assignments`, `projects.project_manager_user_id`, `task_assignees.team_id`, `task_assignees.assignment_kind`.

Backend/Frontend và migration contract chưa triển khai.

Database thực tế là PostgreSQL `18.6`, database `taskflow`, sử dụng user `postgres`.

Live database có 18 migration đã chạy, không khớp với tài liệu cũ mô tả 21 bảng nghiệp vụ và trạng thái migration cũ.

### Migration đã chạy

1. `20261023000100_initial_schema`
2. `20261027000100_account_lifecycle`
3. `20261027000200_group_membership_lifecycle`
4. `20261027000300_project_scopes_and_memberships`
5. `20261027000400_task_ownership_and_assignees`
6. `20261027000500_task_organization`
7. `20261027000600_task_collaboration_and_activity`
8. `20261027000700_notifications`
9. `20261027000800_user_sessions`
10. `20261030000100_task_start_tracking`
11. `20261031000100_task_assignment_status`
12. `20261031000200_project_lifecycle`
13. `20261031000300_group_invitation_responses`
14. `20261101000100_group_invitation_notifications`
15. `20261101000200_task_assignment_aggregate`
16. `20261101000300_task_hierarchy`
17. `20261110000100_personal_task_hierarchy`
18. `20261118000100_push_subscriptions`

### Counts thực tế

| Bảng | Rows |
|---|---:|
| `users` | 3 |
| `groups` | 2 |
| `group_memberships` | 4 |
| `projects` | 4 |
| `project_memberships` | 4 |
| `tasks` | 24 |
| `task_assignees` | 16 |
| `group_invitations` | 4 |
| `notifications` | 14 |
| `activity_logs` | 28 |
| `task_comments` | 3 |
| `push_subscriptions` | 1 |
| `user_sessions` | 3 |
| `user_settings` | 3 |
| `email_verification_tokens` | 3 |
| Các bảng khác | 0 |

Live database không đồng nhất với tài liệu cũ ở:

- Có migration `20261110000100` và `20261118000100` chưa được phản ánh đầy đủ ở tài liệu.
- Có bảng `push_subscriptions`.
- Có các task hierarchy và push subscription fields hiện diện trong schema thực tế.
- Có thêm 23 bảng nghiệp vụ tính cả bảng session/subscription so với thông tin cũ.

## 2. Schema thực tế

### Cấu trúc chung

- UUID được dùng cho primary key nghiệp vụ.
- `timestamptz` được dùng cho timestamp nghiệp vụ.
- `gen_random_uuid()` là default UUID hiện có.
- Foreign keys và check constraints dùng `RESTRICT` hoặc trigger chủ yếu.
- `pgmigrations` là bảng kỹ thuật riêng.

### Bảng liên quan

#### `groups`

- `id uuid PK`.
- Name, description, creator, timestamps.
- `archived_at`.
- Creator không được tự động hiểu là owner hiện hành.

#### `group_memberships`

- PK `(group_id,user_id)`.
- Role `owner/admin/member`.
- `joined_at`, `left_at`.
- Partial unique active owner.
- Deferred trigger bảo đảm đúng owner active.

#### `projects`

- Personal scope bằng `owner_user_id`.
- Collaborative scope bằng `group_id`.
- CHECK XOR đã triển khai.
- Có lifecycle: start/due/status/completed/archive.
- Giữ `UNIQUE (id,group_id)` và `UNIQUE (id,owner_user_id)`.

#### `project_memberships`

- PK `(group_id,project_id,user_id)`.
- Role `admin/member`.
- `joined_at`, `left_at`.
- FK `(project_id,group_id) -> projects(id,group_id)`.
- FK `(group_id,user_id) -> group_memberships(group_id,user_id)`.
- Trigger active-member và revoke project access khi member rời Group.

Constraint này không biểu diễn Project-wide access độc lập Team và không cho phép một Project có nhiều Team độc lập trong cùng dữ liệu membership.

#### `tasks`

- Personal owner/group scope/project scope.
- Task hierarchy bằng `parent_task_id`.
- Start/started/due/completed/archive/status.
- Hierarchy FK và trigger chống cycle/scope change.
- Legacy `assignee_user_id` vẫn tồn tại.

#### `task_assignees`

- PK surrogate `id`.
- `(task_id,group_id,user_id)`.
- `assigned_by_user_id`, `assigned_at`, `recorded_at`, `unassigned_at`, `status`, `completed_at`.
- Partial unique active `(task_id,user_id)`.
- Trigger chỉ cho active group member.
- Trigger kết thúc assignment khi rời Group hoặc rời Project.
- Trigger refresh aggregate Task status từ assignment.

#### `notifications`

- Recipient, group context, type, target, payload.
- Invitation FK và processed/read timestamp.
- Không cấp quyền truy cập; chỉ là notification reference.

#### `activity_logs`

- Scope owner/group, actor, event type, target type, metadata.
- Append-like audit.
- Group leave/activity và assignee-change đã có event hiện hữu.

### Primary/foreign/unique/check/index/trigger

Live database có đầy đủ PK, FK và CHECK/trigger liên quan đến dữ liệu hiện tại.

Các điểm liên quan trực tiếp migration:

- `project_memberships` PK và FK đều phụ thuộc `group_id`.
- `task_assignees` phụ thuộc `group_id`.
- Task hierarchy protected bởi composite/project constraints.
- Multi-assignee đã có source of truth trong `task_assignees`.
- Existing member leave triggers cascade thay đổi Project Membership và Assignment.
- Hầu hết trigger hiện tại không biết `project_team_members` hoặc `task_team_assignments` mới.

## 3. Kết quả anomaly audit

| Kiểm tra | Kết quả |
|---|---|
| Active Project Membership | 4 |
| Ended Project Membership | 0 |
| Duplicate active `(project_id,user_id)` | 0 |
| Active orphan/invalid Project Membership | 0 |
| Active Group Membership | 4 |
| Ended Group Membership | 0 |
| Groups không có đúng một active owner | 0 |
| Project collaborative có `group_id` | 2 |
| Active Task Assignee | 14 |
| Active Project Assignment không có Project Membership | 0 |
| Active Task Assignee scope mismatch | 0 |

Dữ liệu live hiện tại nằm trong trạng thái integrity tốt cho các mẫu truy vấn audit. Không phát hiện orphan/scope mismatch trong các bảng liên quan.

## 4. Quy tắc Individual Assignee

### Task giao cho Team

Phải thêm quan hệ mới `task_team_assignments`:

- Task thuộc Project.
- Team phải active trong `project_teams`.
- Assignment Team có trạng thái PENDING/ACCEPTED/IN_PROGRESS/COMPLETED/CANCELLED.
- Individual assignee phải là active `project_team_members(project_id,team_id,user_id)`.
- Individual assignee phải có active `project_memberships(project_id,user_id)`.
- Project Team Leader phân công assignee.

Không dùng `task_assignees.group_id` để suy ra Team Participation mới.

### Task giao trực tiếp

- Task thuộc Project.
- Individual assignee phải có active `project_memberships(project_id,user_id)`.
- Không bắt buộc `project_team_members`.
- Project Manager hoặc Project Member có quyền theo policy có thể giao trực tiếp.

### Cơ chế đề xuất

Bổ sung optional `team_id` vào `task_assignees`:

- `team_id IS NULL`: direct assignment.
- `team_id NOT NULL`: assignment qua Team.

Ràng buộc đề xuất:

- Unique active `(task_id,team_id,user_id)` cho team assignment.
- Unique active `(task_id,user_id) WHERE team_id IS NULL` cho direct assignment.
- Trường `team_id` chỉ hợp lệ cùng active `task_team_assignments(task_id,project_id,team_id)`.
- Khi `team_id IS NULL`, yêu cầu active Project Membership.
- Khi `team_id IS NOT NULL`, yêu cầu active Project Team Member.
- Giữ `task_assignees.id`, status, timestamps, multi-assignee và aggregate trigger.

Nếu không muốn thêm `team_id` để tránh thay đổi bảng hiện tại, backend có thể tìm Team active chứa assignee nhưng schema không thể chứng minh việc assignee thuộc Team nào được giao Task. Vì lý do đó, `team_id` là trường đề xuất tối thiểu hơn bảng Team Assignee phụ.

Không thay đổi behavior cá nhân hoặc task personal không thuộc Project.

## 5. Đối chiếu Database

| Thành phần | Hiện tại | Mục tiêu | Cách chuyển đổi |
|---|---|---|---|
| Group | `groups` | Team compatibility | Giữ bảng, đổi tên nghiệp vụ trong API/UI |
| Group Membership | `group_memberships` | Team Membership | Giữ nguyên, bổ sung aliases service |
| Team Invitation | `group_invitations` | Team Invitation compatibility | Giữ nguyên |
| Project | `projects` | Personal/Collaborative Project | Giữ; legacy collaborative relation chỉ là compatibility |
| Project Membership | `(group_id,project_id,user_id)` | Project-wide access | Expand sang bảng compatibility mới hoặc view, backfill active row |
| Project Team | Chưa có | `project_teams` | Tạo additive table |
| Team Project Invitation | Chưa có | `project_team_invitations` | Tạo additive table |
| Project Team Member | Chưa có | `project_team_members` | Tạo additive table |
| Task Team Assignment | Chưa có | `task_team_assignments` | Tạo additive table |
| Individual Assignment | `task_assignees` | Direct hoặc Team-based assignment | Thêm optional `team_id` và validate FK/triggers |
| Task | `tasks` | Personal/Project/Team Task | Giữ nguyên, không reset hierarchy |
| Notification | `notifications` | Invite/assignment notification | Thêm target types khi cần |
| Activity | `activity_logs` | Invite/leave/team/task audit | Thêm event types/metadata |

### Bảng mới cần tạo

- `project_team_invitations`
- `project_teams`
- `project_team_members`
- `task_team_assignments`

### Cột có thể cần bổ sung

- `task_assignees.team_id uuid NULL`
- `project_teams.project_team_leader_user_id`
- `project_team_members.joined_at/left_at`
- `project_team_invitations.status/responded_by/responded_at/expires_at`
- `task_team_assignments.lifecycle/status/timestamps/actors`

Không bắt buộc thay đổi `projects.group_id`; giữ làm compatibility trong expand.

### Constraint cần thêm

- `project_team_invitations` partial unique pending `(project_id,team_id)`.
- `project_teams` unique `(project_id,team_id)`.
- `project_team_members` PK `(project_id,team_id,user_id)`.
- Foreign key đến active/retained membership tables.
- Partial unique active Project Team Leader.
- `task_team_assignments` lifecycle CHECK.
- Composite FK `(task_id,project_id)` và `(project_id,team_id)`.
- `task_assignees.team_id` team/direct constraints.
- Active assignment trigger kiểm tra direct Project Membership hoặc Team-based Project Team Member.

### Dữ liệu cần backfill

- Existing collaborative Project relation từ `projects.group_id`.
- Active legacy Project Membership sang Project-wide access.
- Existing legacy Task Team assignment nếu có bằng chứng rõ ràng.
- Existing `task_assignees`:
  - direct assignment: `team_id = NULL`;
  - team assignment: chỉ set `team_id` nếu source dữ liệu/task Team được xác nhận;
  - không suy đoán Team nếu không có bằng chứng.

### Dữ liệu cần quarantine

- Duplicate active legacy Project Membership.
- Ended Project Membership không còn rõ joined/left interval.
- Orphan Project Membership.
- Project/Group mismatch.
- Active assignment không có Project Membership.
- Active assignment scope mismatch.
- Task Team với Team chưa có evidence accepted.

## 6. API và chức năng có nguy cơ ảnh hưởng

- `/api/groups/**` phải giữ route hiện tại.
- `/groups/...` và frontend Group labels cần compatibility.
- Existing Project list/detail/member routes phụ thuộc `group_id`.
- Existing Task assignee APIs phụ thuộc `task_assignees.group_id`.
- Dashboard membership/project access queries có thể phải được cập nhật.
- Notification invitation routes phụ thuộc `group_invitations`.
- Existing leave triggers end Project Membership/Assignment; backend migration phải tránh double-revoke.
- Existing hierarchy/progress/archive không được thay đổi.

## 7. Backup và clone

### Backup

Trước migration:

```powershell
pg_dump --format=custom --file="taskflow-pre-team-migration.dump" taskflow
```

Hoặc dùng `pg_dump` qua biến môi trường, không ghi credential vào script.

### Xác minh backup

```powershell
pg_restore --list taskflow-pre-team-migration.dump
```

Bổ sung restore thử lên database clone:

```powershell
createdb taskflow_migration_test
pg_restore --dbname=taskflow_migration_test taskflow-pre-team-migration.dump
```

Không chạy migration production trước khi:

- restore thành công;
- migration history trùng;
- row counts trùng;
- critical constraints/indexes/triggers trùng.

### Clone test

- Restore bản backup sang database mới.
- Chạy migration candidate chỉ trên clone.
- Chạy pre/post reconciliation.
- Chạy API integration test và authorization negative tests.
- Chỉ áp dụng production sau khi clone pass.

## 8. Reconciliation

Trước migration lưu aggregate counts:

- users/groups/group memberships/projects/project memberships/tasks/task assignees.
- Notifications/activity logs/comments.
- Active/ended owner/member counts.
- Duplicate/orphan counts.

Sau migration xác nhận:

- Counts legacy không giảm.
- Legacy Project Membership row không bị hard delete.
- Active hợp lệ tạo đúng Project-wide access.
- Không tạo Project Team Member ngoài policy.
- Task, comment, activity, notification count không đổi.
- Task hierarchy count không đổi.
- All active Project Team Leader references hợp lệ.
- Direct assignee có Project Membership.
- Team assignee có Project Team Member.

Mọi discrepancy phải được report và migration dừng khi có anomaly chưa approve.

## 9. Rollback

### Expand failure

- Forward rollback bằng transaction nếu migration chưa commit.
- Không DROP hoặc restore data nếu schema mới chưa được application release.
- Giữ dữ liệu legacy để compatibility.

### Cutover failure

- Tắt/rollback application release về compatibility adapter.
- Giữ bảng legacy và bảng mới.
- Không rollback bằng reset hoặc xóa dữ liệu.

### Contract migration failure

- Chỉ thực hiện sau backup được restore test.
- Giữ legacy table/column trong ít nhất một release.
- Nếu contract không thể đảo ngược, phục hồi bằng backup đã verify hoặc forward migration.

## 10. Thứ tự migration chính xác

1. Preflight, backup, clone và reconciliation baseline.
2. Bổ sung `project_team_invitations`.
3. Bổ sung `project_teams`.
4. Bổ sung `project_team_members`.
5. Bổ sung compatibility Project Access model/view.
6. Backfill active legacy Project Membership.
7. Không backfill Team Member hoặc infer Team participation.
8. Bổ sung `task_team_assignments`.
9. Bổ sung `task_assignees.team_id`.
10. Bổ sung trigger/constraint direct/team assignee.
11. Bổ sung activity/notification integration.
12. Cutover API compatibility.
13. Regression test.
14. Contract cleanup chỉ sau khi không còn ứng dụng legacy đọc model cũ.

## 11. Kịch bản kiểm thử

- Personal task không thay đổi.
- Personal project không phụ thuộc Team.
- Existing Group/Group Member/Invitation flow.
- Legacy Project Membership reconcile.
- Project Team invite accept/reject/cancel.
- Multiple Teams trong một Project.
- One User thuộc nhiều Teams trong Project.
- Project Team Member không phải Team-wide member.
- Project Team Leader khác Team Leader.
- Rời Team, rời Project, rời Project Team.
- Direct assignment với Project Membership.
- Team assignment chỉ cho Project Team Member.
- Multi-assignee status/progress.
- Task hierarchy/Archive/Restore.
- Dashboard và notification.
- IDOR between Teams/Projects.

## 12. Rủi ro còn tồn tại

- Schema cũ đang phụ thuộc `project_memberships.group_id`; contract đầy đủ có thể làm ứng dụng cũ break.
- Legacy Project Membership không chứng minh Team Participation mới.
- `task_assignees.group_id` không thể dùng làm Team mapping.
- Legacy assignee metadata có thể không rõ historical provenance.
- Existing trigger leave sẽ tự end assignment; migration phải tránh double-revoke hoặc lifecycle conflict.
- `task_team_assignments` chưa có thời gian freeze/restore behavior cụ thể.
- Database chưa có RLS; authorization phải được enforce ở backend.
- Project-wide access và Team Participation phải được cutover độc lập.
- Một migration contract chỉ được thực hiện khi không còn deployed reader/writer cũ.
