# TaskFlow Database Design and Schema Status

## Quyết định kiến trúc mới: không triển khai Organization

Kiến trúc mục tiêu được chốt không có Organization hoặc Department.

- Personal Workspace giữ Project và Task cá nhân.
- Team tái sử dụng `groups`, `group_memberships` và `group_invitations`.
- Project cộng tác tái sử dụng `projects` và `project_memberships`.
- Quan hệ nhiều-nhiều Project–Team được tách thành `project_teams`.
- Thành viên tham gia Project được phân biệt thành Project Access (`project_memberships`) và Team participation (`project_team_members`) để không gộp hai quyền.
- `/api/groups/**` và `/groups/...` được giữ tương thích trong quá trình chuyển nghiệp vụ sang ngôn ngữ Team.

## Trạng thái sau migration Team–Project (2026-11-20)

Migration `20261120000100_team_project_participation` đã được áp dụng trên PostgreSQL 18.6 sau preflight và thử nghiệm trên clone đã restore từ backup. Không có Organization/Department, không sửa migration cũ, không đổi Backend/API hoặc Frontend.

Để giữ tương thích với Backend hiện tại:

- Bảng legacy `project_memberships(group_id,project_id,user_id)` và API `/api/groups/**` vẫn giữ nguyên.
- Bảng mới `project_access_memberships(project_id,user_id)` là lớp Project-wide access trong giai đoạn expand; backend cutover và contract chưa thực hiện.
- Mỗi Project có `project_manager_user_id`; Project mới được gán Manager từ owner/creator qua trigger và được cấp Project access.
- Không tạo `project_teams` từ `projects.group_id`. Bốn bảng Team/Assignment mới hiện rỗng.
- `task_assignees.assignment_kind='legacy'` giữ nguyên diễn giải dữ liệu/API cũ; `direct` và `team` là hai loại assignment mới. `team_id IS NULL` một mình không phân biệt được assignment direct với legacy.

Reconciliation sau migration: `projects=4`, `project_memberships=4`, `tasks=24`, `task_assignees=16`, `notifications=14`, `activity_logs=28` — bằng baseline. Project access mới có 6 row active; không có Team participation hoặc Team Task Assignment nào được tự tạo.

## Quyết định Team tham gia Project

- Project Manager mời Team; lời mời có PENDING/ACCEPTED/REJECTED/CANCELLED.
- Chỉ Group Owner hiện hành (Team Leader legacy) phản hồi lời mời.
- ACCEPTED tự tạo/reactivate `project_teams`; thành viên chỉ được tham gia sau khi được chọn trong `project_team_members`.
- Project Team Leader là người riêng theo từng Project Team, phải là active Project Team Member. Team Leader bên ngoài Project không được suy ra thành Project Team Leader.
- Project access và Team participation là hai quan hệ độc lập.

## Quyết định Task Assignment đã triển khai

`task_team_assignments` lưu phần việc giao cho Team; `task_assignees` tiếp tục là source of truth cho từng cá nhân và không mất multi-assignee/status/history.

- `task_assignees` loại `legacy` duy trì điều kiện group membership cũ; loại `direct` yêu cầu Project access nhưng không đòi Team membership; loại `team` đòi Project access, active `project_team_members` và Team assignment ACCEPTED/IN_PROGRESS.
- Archive/restore giữ trạng thái Team Assignment và tạm đặt/xóa `released_at`; kết thúc Project Team hủy assignment Team và kết thúc assignee Team; rời Team kết thúc membership/assignee nhưng không tự hủy Team responsibility.
- Các transition ứng dụng vẫn cần Backend authorization. Migration này chưa thêm API nghiệp vụ mới.

## 1. Mục đích và nguồn xác minh

Tài liệu mô tả schema PostgreSQL TaskFlow và trạng thái triển khai thực tế. Sau migration 2026-11-20, database `taskflow` có 28 bảng nghiệp vụ và bảng kỹ thuật `pgmigrations`; dữ liệu hiện có được giữ nguyên.

Migration khởi tạo và các migration đã chạy trước đó không bị sửa hoặc chạy lại. Các kết quả audit và post-migration được ghi trong [database-pre-implementation-audit.md](./database-pre-implementation-audit.md).

### Migration history đã xác minh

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
19. `20261120000100_team_project_participation`

Migration Team–Project là migration mới duy nhất trong giai đoạn này; không sửa/chạy lại migration cũ.

### Trạng thái bảng

- Database có 28 bảng nghiệp vụ; `pgmigrations` là bảng kỹ thuật.
- Năm bảng Team/Project được thêm hoặc mở rộng: `project_access_memberships`, `project_team_invitations`, `project_teams`, `project_team_members`, `task_team_assignments`; `projects` và `task_assignees` được mở rộng.
- Schema hiện diện không đồng nghĩa chức năng CRUD, phân quyền HTTP, đăng ký/đăng nhập, gửi email hoặc upload file đã được triển khai.

PostgreSQL dùng `uuid` làm khóa chính và `timestamptz` cho thời điểm nghiệp vụ. Backend hiện dùng `pg` và `node-pg-migrate`; chưa có ORM, repository nghiệp vụ hoặc model persistence trong mã nguồn được kiểm tra. Tệp đính kèm được thiết kế lưu nội dung ngoài PostgreSQL.

## 2. Tổng quan phạm vi

Database hiện có **28 bảng nghiệp vụ**. Bảng kỹ thuật `pgmigrations` không tính trong số này.

### Trạng thái triển khai đã xác minh

| Trạng thái | Bảng |
|---|---|
| Đã mở rộng từ schema ban đầu | `users`, `groups`, `group_memberships`, `projects`, `tasks` |
| Đã mở rộng bởi migration 2026-11-20 | `projects`, `task_assignees` |
| Đã tạo trước đó | `user_settings`, `group_invitations`, `project_memberships`, `task_assignees`, `labels`, `task_labels`, `task_dependencies`, `task_checklists`, `task_checklist_items`, `task_comments`, `attachments`, `activity_logs`, `notifications`, `notification_preferences`, `password_reset_tokens`, `email_verification_tokens`, `user_sessions`, `push_subscriptions` |
| Đã tạo trong migration 2026-11-20 | `project_access_memberships`, `project_team_invitations`, `project_teams`, `project_team_members`, `task_team_assignments` |
| Bảng kỹ thuật ngoài số bảng nghiệp vụ | `pgmigrations` |

## 3. Quy ước dữ liệu và quyền truy cập

- ID: `uuid`; các primary key hiện có dùng UUID, các id mới mặc định `gen_random_uuid()`.
- Thời điểm: `timestamptz`; thời điểm tạo thường `NOT NULL DEFAULT now()`.
- `created_at` và `updated_at` hiện chưa được tự cập nhật bởi trigger trong migration hiện có; backend cần ghi `updated_at` khi sửa hoặc thiết kế trigger rõ ràng ở migration sau.
- Status, role và channel ban đầu có thể dùng `text` cùng `CHECK`, tránh phụ thuộc enum PostgreSQL khi tập giá trị còn thay đổi.
- Dữ liệu được phân biệt theo scope cá nhân hoặc nhóm. Backend phải lọc scope ở mọi truy vấn và kiểm tra quyền ở mọi thao tác; UUID khó đoán không phải biện pháp phân quyền.
- FK/unique/CHECK là các lớp bảo vệ dữ liệu, không thay thế kiểm tra membership đang hoạt động.
- Dữ liệu nghiệp vụ được archive hoặc ẩn danh hóa khi phù hợp. Hạn chế cascade delete; không xóa lịch sử chỉ vì một tài khoản hay thành viên bị vô hiệu hóa.
- Tệp nhị phân nằm ngoài PostgreSQL. Cơ sở dữ liệu chỉ lưu storage key và metadata.

## 4. Đặc tả bảng

Các bảng và cột bên dưới mô tả schema đã triển khai. Với năm bảng ban đầu, các trường được ghi là “hiện có đã xác minh” là từ migration khởi tạo; phần mở rộng ghi rõ các cột, ràng buộc và khác biệt được thêm sau đó.

### 4.1 Tài khoản và xác minh

#### `users` — **Đã mở rộng**

**Mục đích:** tài khoản, thông tin đăng nhập và trạng thái vòng đời.

| Cột hiện có đã xác minh | Kiểu | NULL? | Ghi chú |
|---|---|---:|---|
| `id` | `uuid` | Không | PK, `gen_random_uuid()` |
| `email` | `text` | Không | Email đăng nhập |
| `display_name` | `text` | Không | Tên hiển thị |
| `password_hash` | `text` | Không | Chỉ hash mật khẩu, không lưu plaintext |
| `created_at` | `timestamptz` | Không | Mặc định `now()` |
| `updated_at` | `timestamptz` | Không | Mặc định `now()` |

**Constraint/index hiện có:** PK `id`; unique index `users_email_lower_unique` trên `lower(email)`. Chưa có FK.

**Đã triển khai:** `email_verified_at timestamptz NULL`, `status text NOT NULL DEFAULT 'pending_verification' CHECK (status IN ('active','pending_verification','suspended'))`, `deleted_at timestamptz NULL`. Email unique index trên `lower(email)` được giữ nguyên. Mặc định pending tránh tự xem tài khoản chưa xác minh là active; quy trình đổi email/ẩn danh hóa vẫn thuộc ứng dụng.

#### `user_settings` — **Đã triển khai**

**Mục đích:** tùy chọn cá nhân có thể thay đổi mà không làm phình bảng tài khoản.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `user_id` | `uuid` | Không | PK đồng thời FK tới `users.id` |
| `locale` | `text` | Không | Mặc định `en` |
| `timezone` | `text` | Không | Mặc định `UTC` |
| `week_start` | `smallint` | Không | Mặc định 1; CHECK 1..7 |
| `theme` | `text` | Không | Mặc định `system`; CHECK `light/dark/system` |
| `created_at`, `updated_at` | `timestamptz` | Không | `now()` khi tạo |

FK settings dùng `ON DELETE CASCADE` vì đây là dữ liệu phụ có thể tái tạo; chính sách xóa tài khoản vẫn cần xử lý ở tầng ứng dụng.

#### `password_reset_tokens` — **Đã triển khai**

**Mục đích:** token một lần để đặt lại mật khẩu.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `user_id` | `uuid` | Không | FK `users.id` |
| `token_hash` | `bytea` | Không | UNIQUE; không lưu token thô |
| `expires_at` | `timestamptz` | Không | Hạn dùng |
| `consumed_at` | `timestamptz` | Có | NULL khi chưa dùng |
| `created_at` | `timestamptz` | Không | Thời điểm phát hành |

FK user dùng `ON DELETE CASCADE`; CHECK yêu cầu expiry sau creation và consumed time không sớm hơn creation. Tính one-time cần ứng dụng consume nguyên tử bằng điều kiện `consumed_at IS NULL` và chưa hết hạn; migration không tự triển khai auth flow.

#### `email_verification_tokens` — **Đã triển khai**

**Mục đích:** xác minh địa chỉ email; cũng có thể hỗ trợ xác nhận email mới.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `user_id` | `uuid` | Không | FK `users.id` |
| `token_hash` | `bytea` | Không | UNIQUE; chỉ lưu hash |
| `new_email` | `text` | Có | Chỉ dùng nếu xác nhận đổi email |
| `expires_at` | `timestamptz` | Không | Hạn dùng |
| `consumed_at` | `timestamptz` | Có | NULL khi chưa dùng |
| `created_at` | `timestamptz` | Không | Thời điểm phát hành |

FK user dùng `ON DELETE CASCADE`; CHECK thời hạn/timestamp giống reset token. Token dùng một lần và cập nhật email chỉ được thực hiện trong transaction ứng dụng sau khi xác minh.

### 4.2 Nhóm và membership

#### `groups` — **Đã mở rộng**

**Mục đích:** không gian làm việc chung.

| Cột hiện có đã xác minh | Kiểu | NULL? | Ghi chú |
|---|---|---:|---|
| `id` | `uuid` | Không | PK, `gen_random_uuid()` |
| `name` | `text` | Không | Tên nhóm |
| `description` | `text` | Có | Mô tả |
| `created_by_user_id` | `uuid` | Không | FK `users.id` |
| `created_at`, `updated_at` | `timestamptz` | Không | Mặc định `now()` |

**Constraint/index hiện có:** FK creator `ON DELETE RESTRICT`; index `groups_created_by_user_id_idx`. Chưa có constraint sở hữu hiện hành.

**Đã triển khai:** thêm `archived_at timestamptz NULL`. Owner hiện tại được biểu diễn qua đúng một membership role `owner`; partial unique index giới hạn tối đa một owner đang hoạt động và deferred constraint trigger yêu cầu tối thiểu một owner ở cuối transaction. Creator vẫn chỉ là người tạo lịch sử. FK nghiệp vụ dùng `RESTRICT`.

#### `group_memberships` — **Đã mở rộng**

**Mục đích:** vai trò và trạng thái thành viên nhóm.

| Cột hiện có đã xác minh | Kiểu | NULL? | Ghi chú |
|---|---|---:|---|
| `group_id` | `uuid` | Không | PK thành phần; FK `groups.id` |
| `user_id` | `uuid` | Không | PK thành phần; FK `users.id` |
| `role` | `text` | Không | Mặc định `member`; CHECK `owner/admin/member` |
| `joined_at` | `timestamptz` | Không | Mặc định `now()` |

**Constraint/index hiện có:** PK `(group_id,user_id)`; cả hai FK `ON DELETE RESTRICT`; index `group_memberships_user_id_idx`.

**Đã triển khai:** thêm `left_at timestamptz NULL` và CHECK `left_at IS NULL OR left_at >= joined_at`. Thành viên đang hoạt động khi `left_at IS NULL`. Giữ PK hiện tại `(group_id,user_id)`; tái gia nhập dùng lại membership row nên không lưu đủ nhiều khoảng thời gian trong bảng này. Sự kiện rời được ghi vào activity log; cần tái đánh giá nếu cần lịch sử từng lần gia nhập.

Khi rời nhóm, trigger thu hồi quyền project, kết thúc assignment và revoke lời mời đang chờ do member gửi; task/comment không bị xóa. Deferred owner trigger chặn commit nếu owner cuối cùng rời mà không chuyển quyền trong cùng transaction.

#### `group_invitations` — **Đã triển khai**

**Mục đích:** lời mời thành viên có hạn sử dụng.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `group_id` | `uuid` | Không | FK `groups.id` |
| `invited_by_user_id` | `uuid` | Không | Composite FK với membership cùng group |
| `email` | `text` | Không | Chuẩn hóa khi so sánh |
| `role` | `text` | Không | CHECK `admin/member`; không cho mời owner trực tiếp |
| `token_hash` | `bytea` | Không | UNIQUE; token thô không lưu |
| `expires_at` | `timestamptz` | Không | Hạn mời |
| `accepted_at`, `revoked_at`, `declined_at` | `timestamptz` | Có | Tối đa một trạng thái kết thúc; quá hạn được xác định từ `expires_at` |
| `created_at` | `timestamptz` | Không | Thời điểm phát hành |

Unique partial `(group_id, lower(email))` cho lời mời chưa accepted/revoked/declined; CHECK ngăn nhiều trạng thái kết thúc. Trigger yêu cầu inviter đang active; rời group sẽ revoke invitations đang chờ. Hạn dùng vẫn phải được kiểm tra khi accept.

### 4.3 Dự án và công việc

#### `projects` — **Đã mở rộng**

**Mục đích:** dự án cá nhân hoặc dự án thuộc nhóm.

| Cột hiện có đã xác minh | Kiểu | NULL? | Ghi chú |
|---|---|---:|---|
| `id` | `uuid` | Không | PK, `gen_random_uuid()` |
| `group_id` | `uuid` | Có | FK `groups.id`; NULL cho project cá nhân |
| `name` | `text` | Không | Tên dự án |
| `description` | `text` | Có | Mô tả |
| `created_by_user_id` | `uuid` | Không | FK `users.id` |
| `created_at`, `updated_at` | `timestamptz` | Không | Mặc định `now()` |

**Constraint/index hiện có:** FK group và creator `ON DELETE RESTRICT`; unique `(id,group_id)`; index `projects_group_id_idx`.

**Đã triển khai:** thêm `owner_user_id uuid NULL`, `archived_at timestamptz NULL`, FK owner, UNIQUE `(id,owner_user_id)` và CHECK scope XOR; `group_id` được đổi thành nullable. UNIQUE `(id,group_id)` ban đầu và FK vẫn được giữ. Có index riêng cho personal owner và group theo `updated_at`.

#### `project_memberships` — **Đã triển khai**

**Mục đích:** cấp quyền rõ ràng cho user trong một project nhóm.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `group_id`, `project_id`, `user_id` | `uuid` | Không | PK ghép |
| `role` | `text` | Không | CHECK `admin/member`, mặc định `member` |
| `joined_at` | `timestamptz` | Không | Mặc định `now()` |
| `left_at` | `timestamptz` | Có | CHECK không sớm hơn `joined_at` |

FK `(project_id,group_id)` tới project và `(group_id,user_id)` tới membership nhóm. Trigger giới hạn membership mới cho thành viên active. Khi user rời nhóm, `left_at` được ghi nhưng row được giữ. Quyền của group owner/admin ngoài các row project membership phải được xác định trong authorization service; DB chưa tự cấp quyền API.

API chỉ cho phép thành viên nhóm hiện hành được thêm vào project; thành viên project không bị suy ra tự động từ membership nhóm. Group Owner/Admin và Project Admin có thể quản lý thành viên, còn Project Member không có quyền quản lý. Thêm trùng trả conflict; gỡ thành viên ghi `left_at` để thu hồi quyền và trigger hiện có kết thúc assignment đang hoạt động mà không xóa lịch sử.

#### `project_team_invitations` — **Thiết kế đề xuất**

Mục đích: lưu vòng đời lời mời một Team tham gia một Project.

| Cột đề xuất | Kiểu | Ràng buộc |
|---|---|---|
| `id` | `uuid` | PK |
| `project_id` | `uuid` | FK `projects.id`, không NULL |
| `team_id` | `uuid` | FK `groups.id`, không NULL |
| `invited_by_user_id` | `uuid` | User Project Manager/authorized inviter |
| `responded_by_user_id` | `uuid` | NULL đến khi Team Leader phản hồi |
| `status` | `text` | CHECK PENDING/ACCEPTED/REJECTED/CANCELLED |
| `responded_at` | `timestamptz` | NULL cho PENDING/CANCELLED tùy state |
| `expires_at` | `timestamptz` | Có; pending invitation hết hạn |
| `created_at`, `updated_at` | `timestamptz` | Audit timestamps |

Không dùng partial unique `(project_id,team_id)` vì Team có thể được mời lại sau REJECTED/CANCELLED. Khi PENDING, partial unique `(project_id,team_id) WHERE status='PENDING'` ngăn lời mời trùng đang chờ. ACCEPTED tạo hoặc kích hoạt `project_teams`; REJECTED/CANCELLED không tạo quan hệ tham gia.

Chỉ active Team Owner/Leader hoặc role Team Leader được policy chấp nhận mới được backend cho phép set ACCEPTED/REJECTED. Project Manager hoặc authorized member mới được CANCEL.

#### `project_teams` — **Thiết kế đề xuất**

Mục đích: quan hệ nhiều-nhiều giữa Project và Team sau chấp nhận.

| Cột đề xuất | Kiểu | Ràng buộc |
|---|---|---|
| `project_id` | `uuid` | Composite PK; FK `projects.id` |
| `team_id` | `uuid` | Composite PK; FK `groups.id` |
| `responsibility` | `text` | Trách nhiệm Team trong Project |
| `project_team_leader_user_id` | `uuid` | Active Team/Project member được chọn |
| `joined_at`, `left_at` | `timestamptz` | Thời điểm tham gia/rời |
| `created_at`, `updated_at` | `timestamptz` | Audit timestamps |

Unique `(project_id,team_id)`. Khi left, giữ row và task/history; không hard delete.

#### `project_team_members` — **Thiết kế đề xuất**

Mục đích: chọn thành viên thực sự tham gia Project trong từng Team.

| Cột đề xuất | Kiểu | Ràng buộc |
|---|---|---|
| `project_id` | `uuid` | Composite PK; FK Project |
| `team_id` | `uuid` | Composite PK; FK Team |
| `user_id` | `uuid` | Composite PK; FK User |
| `joined_at`, `left_at` | `timestamptz` | Membership interval |

Composite FK cần bảo đảm row là active member của Team, active member của Project và tồn tại `project_teams` đã ACCEPTED. Không dùng JSON array.

PK `(project_id,team_id,user_id)` cho phép cùng user tham gia nhiều Team trong một Project. Partial unique trên active rows `(project_id,team_id,user_id) WHERE left_at IS NULL`. Khi rời Team hoặc Project, set `left_at` thay vì xóa; kết thúc assignment liên quan theo policy và giữ lịch sử.

#### `tasks` — **Đã mở rộng**

**Mục đích:** công việc cá nhân hoặc nhóm, có thể đứng độc lập ngoài dự án.

| Cột hiện có đã xác minh | Kiểu | NULL? | Ghi chú |
|---|---|---:|---|
| `id` | `uuid` | Không | PK, `gen_random_uuid()` |
| `title` | `text` | Không | Tiêu đề |
| `description` | `text` | Có | Mô tả |
| `status` | `text` | Không | Mặc định `todo`; CHECK `todo/in_progress/done/cancelled` |
| `priority` | `text` | Không | Mặc định `medium`; CHECK `low/medium/high/urgent` |
| `start_date` | `date` | Có | Ngày bắt đầu dự kiến; được thêm bởi migration `20261030000100_task_start_tracking` |
| `started_at` | `timestamptz` | Có | Thời điểm bắt đầu thực tế; API ghi nhận khi chuyển sang `in_progress` |
| `created_by_user_id` | `uuid` | Không | FK `users.id` |
| `assignee_user_id` | `uuid` | Có | Một assignee hiện tại |
| `project_id`, `group_id` | `uuid` | Có | Scope/project hiện tại |
| `due_at`, `completed_at` | `timestamptz` | Có | Hạn hoàn thành/thời điểm hoàn tất đầu tiên đã ghi; mở lại không xóa dấu thời gian hoàn thành |
| `created_at`, `updated_at` | `timestamptz` | Không | Mặc định `now()` |

**Constraint/index hiện có:** `tasks_scope_check`; FK creator `users`, group, `(project_id,group_id)` tới project, `(group_id,created_by_user_id)` và `(group_id,assignee_user_id)` tới membership; tất cả `RESTRICT`. CHECK status/priority. Index partial `tasks_personal_owner_created_idx`, `tasks_group_status_idx`, `tasks_project_status_idx`, `tasks_assignee_status_idx`, `tasks_due_at_idx`.

**Đã triển khai:** thêm `owner_user_id uuid NULL`, FK owner, `archived_at timestamptz NULL`, UNIQUE `(id,group_id)` và `(id,owner_user_id)`, cùng composite FK `(project_id,owner_user_id)` tới project cá nhân. CHECK mới buộc task cá nhân có owner bằng creator, không có group/legacy assignee; task nhóm có group và không có personal owner. Project có thể NULL. Index theo owner/status/updated, group/status/updated và project/status/created đã được thêm; các index ban đầu vẫn được giữ.

Task creator/project/group được bảo vệ bằng FK; creator membership FK hiện kiểm tra tồn tại member row nhưng không kiểm tra `left_at`, vì vậy application service vẫn phải xác minh creator đang active khi tạo/cập nhật task.

API kiểm tra `start_date` là ngày UTC hiện tại hoặc tương lai và `due_at` là thời điểm có múi giờ, không ở quá khứ. Đây là hai trường độc lập, không ràng buộc bằng nhau hoặc tự suy ra nhau. Khi cập nhật, một giá trị quá khứ đã tồn tại được giữ nguyên nếu không thay đổi; điều này cho phép chỉnh sửa trường khác trên task cũ. Date-only được giữ nguyên dạng lịch, còn deadline được chuẩn hóa/lưu dưới dạng `timestamptz`.

#### `task_assignees` — **Đã triển khai**

**Mục đích:** nhiều assignee cho một task nhóm.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK surrogate |
| `task_id`, `group_id`, `user_id` | `uuid` | Không | Composite FK task và membership group |
| `assigned_by_user_id` | `uuid` | Có | FK `users.id`; nullable để không bịa provenance legacy |
| `assigned_at` | `timestamptz` | Có | Thời điểm giao thực tế nếu biết |
| `recorded_at` | `timestamptz` | Không | Thời điểm row được lưu |
| `unassigned_at` | `timestamptz` | Có | Thời điểm kết thúc assignment |

Surrogate PK và partial unique `(task_id,user_id) WHERE unassigned_at IS NULL` cho phép giữ nhiều khoảng assignment. Trigger kiểm tra thành viên đang active khi gán và kết thúc các assignment hiện hành khi member rời group. Migration không xóa `tasks.assignee_user_id`; ứng dụng phải cut over trước khi có contract migration riêng. Metadata `assigned_at`/`assigned_by_user_id` nullable là quyết định có chủ ý nhằm không suy đoán lịch sử.

### 4.4 Nhãn, phụ thuộc và checklist

#### `labels` — **Đã triển khai**

**Mục đích:** nhãn dùng trong scope cá nhân hoặc nhóm.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `owner_user_id` | `uuid` | Có | FK `users.id` |
| `group_id` | `uuid` | Có | FK `groups.id` |
| `name` | `text` | Không | Tên nhãn |
| `color` | `text` | Có | Mã màu hiển thị |
| `created_at`, `updated_at` | `timestamptz` | Không | Timestamps |
| `archived_at` | `timestamptz` | Có | Lưu trữ mềm |

CHECK đúng một trong owner/group. Unique partial theo `lower(name)` trong từng scope. Xóa/ẩn label không nên xóa task; nếu cần giữ history, archive label.

#### `task_labels` — **Đã triển khai**

**Mục đích:** liên kết nhiều-nhiều task/label.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `task_id`, `label_id` | `uuid` | Không | PK ghép; FK task/label |
| `created_at` | `timestamptz` | Không | Thời điểm gắn nhãn |

Thêm index `(label_id,task_id)`. Cả task và label phải cùng scope. FK thường không thể ràng buộc scope từ hai bản ghi; cần trigger hoặc kiểm tra backend trong transaction, ưu tiên trigger nếu muốn đảm bảo ở mọi writer.

#### `task_dependencies` — **Đã triển khai**

**Mục đích:** biểu diễn task A cần task B hoàn tất trước.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `task_id`, `depends_on_task_id` | `uuid` | Không | PK ghép; FK cả hai tới `tasks.id` |
| `created_at` | `timestamptz` | Không | Thời điểm tạo quan hệ |

CHECK hai ID khác nhau; index ngược `(depends_on_task_id,task_id)`. Phải cùng scope. Chống chu trình cần kiểm tra đệ quy trong trigger hoặc service transaction có khóa phù hợp; CHECK/FK không ngăn chu trình nhiều bước. Xóa task bị chặn khi còn dependency.

#### `task_checklists` — **Đã triển khai**

**Mục đích:** các checklist thuộc task.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `task_id` | `uuid` | Không | FK `tasks.id` |
| `title` | `text` | Không | Tên checklist |
| `position` | `integer` | Không | CHECK `>= 0`; unique `(task_id,position)` |
| `created_at`, `updated_at` | `timestamptz` | Không | Timestamps |

Không cascade xóa task cho đến khi có chính sách archive/hard-delete được phê duyệt.

#### `task_checklist_items` — **Đã triển khai**

**Mục đích:** item có thể hoàn tất trong checklist.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `checklist_id` | `uuid` | Không | FK `task_checklists.id` |
| `title` | `text` | Không | Nội dung item |
| `position` | `integer` | Không | CHECK `>= 0`; unique `(checklist_id,position)` |
| `is_completed` | `boolean` | Không | Mặc định false |
| `completed_by_user_id` | `uuid` | Có | FK `users.id`, `ON DELETE SET NULL` |
| `completed_at` | `timestamptz` | Có | NULL khi chưa hoàn tất |
| `created_at`, `updated_at` | `timestamptz` | Không | Timestamps |

CHECK trạng thái/hoàn tất nhất quán; không ghi nội dung item vào log nếu không cần.

### 4.5 Trao đổi, tệp, hoạt động và thông báo

#### `task_comments` — **Đã triển khai**

**Mục đích:** trao đổi gắn với task.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `task_id` | `uuid` | Không | FK `tasks.id` |
| `author_user_id` | `uuid` | Không | FK `users.id` |
| `body` | `text` | Không | Nội dung; có thể giới hạn độ dài ở API |
| `created_at` | `timestamptz` | Không | Thời điểm tạo |
| `edited_at`, `deleted_at` | `timestamptz` | Có | Chỉnh sửa/xóa mềm |

Index `(task_id,created_at DESC)`. Giữ hàng khi xóa mềm để không phá liên kết/timeline; chính sách retention nội dung cần chốt.

#### `attachments` — **Đã triển khai**

**Mục đích:** metadata của file gắn task hoặc comment.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `task_id` | `uuid` | Không | FK `tasks.id` |
| `comment_id` | `uuid` | Có | FK composite `(comment_id,task_id)` tới comment cùng task |
| `uploaded_by_user_id` | `uuid` | Không | FK `users.id` |
| `storage_key` | `text` | Không | UNIQUE; không phải public URL |
| `original_filename`, `content_type` | `text` | Không | Metadata, cần giới hạn/ký tự an toàn ở API |
| `size_bytes` | `bigint` | Không | CHECK `> 0`; giới hạn upload ở ứng dụng |
| `checksum` | `text` | Có | Hash kiểm tra toàn vẹn |
| `created_at` | `timestamptz` | Không | Thời điểm tải lên |
| `deleted_at` | `timestamptz` | Có | Xóa mềm metadata |

Nội dung file nằm ở object storage như Azure Blob Storage; DB không lưu binary. Xóa metadata và blob cần quy trình đồng bộ an toàn; FK không thể đảm bảo thao tác hai hệ thống nguyên tử.

#### `activity_logs` — **Đã triển khai**

**Mục đích:** timeline/audit sự kiện nghiệp vụ ở scope cá nhân hoặc group.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `scope_owner_user_id` | `uuid` | Có | FK user |
| `group_id` | `uuid` | Có | FK group |
| `actor_user_id` | `uuid` | Có | FK user, `ON DELETE SET NULL` |
| `event_type`, `target_type` | `text` | Không | Danh mục event/entity |
| `target_id` | `uuid` | Có | Target polymorphic, không có FK trực tiếp |
| `metadata` | `jsonb` | Không | Mặc định `{}`; allowlist |
| `created_at` | `timestamptz` | Không | Append-only |

CHECK đúng một scope owner/group. Chỉ ghi metadata cần cho audit; không ghi password, token, session secret hoặc nội dung comment đầy đủ. Retention và quyền đọc log cần quy định rõ.

#### `notifications` — **Đã triển khai**

**Mục đích:** inbox thông báo cho người dùng.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `id` | `uuid` | Không | PK |
| `recipient_user_id` | `uuid` | Không | FK `users.id` |
| `group_id` | `uuid` | Có | Scope context tùy loại |
| `type` | `text` | Không | Loại notification |
| `target_type` | `text` | Có | Loại đối tượng tham chiếu |
| `target_id` | `uuid` | Có | ID polymorphic; không tự cấp quyền |
| `payload` | `jsonb` | Không | Mặc định `{}`; dữ liệu hiển thị tối thiểu |
| `invitation_id` | `uuid` | Có | FK tới `group_invitations`; unique cho mỗi invitation |
| `read_at`, `processed_at`, `expires_at` | `timestamptz` | Có | Đọc, đã xử lý và hạn lưu là các trạng thái riêng |
| `created_at` | `timestamptz` | Không | Tạo lúc |

Index `(recipient_user_id,created_at DESC)` và partial unread index. `GROUP_INVITATION` chỉ là thông báo tham chiếu invitation, không thay thế dữ liệu nghiệp vụ invitation. Notification không cấp quyền truy cập; mọi thao tác accept/decline vẫn xác minh session, email và trạng thái invitation ở backend.

#### `notification_preferences` — **Đã triển khai**

**Mục đích:** cấu hình nhận notification theo loại và kênh.

| Cột đã triển khai | Kiểu | NULL? | Ràng buộc |
|---|---|---:|---|
| `user_id` | `uuid` | Không | PK thành phần, FK `users.id` |
| `event_type`, `channel` | `text` | Không | PK thành phần; CHECK channel |
| `enabled` | `boolean` | Không | Trạng thái lựa chọn |
| `created_at`, `updated_at` | `timestamptz` | Không | Timestamps |

Có thể cascade xóa preference khi hard-delete user; quyết định các channel hỗ trợ (in-app/email) trước khi chốt CHECK.

## 5. Quan hệ và toàn vẹn dữ liệu đã triển khai

| Quan hệ | Cardinality | Ràng buộc đã triển khai |
|---|---|---|
| `users` — `user_settings` | 1 — 0..1 | `user_settings.user_id` PK/FK |
| `users` — `groups` | 1 — N creator | Creator khác với owner hiện hành |
| `users` — `groups` qua membership | N — N | PK membership; role và active status |
| `groups` — `group_invitations` | 1 — N | Token hash unique, expiry và trạng thái |
| `groups` — `projects` | 1 — N, project có thể cá nhân | CHECK scope project; composite unique `(id,group_id)` phục vụ FK |
| `projects` — `project_memberships` | 1 — N | Composite FK buộc đúng group |
| `groups` — `users` qua project membership | N — N theo project | Member cần explicit access, không mặc nhiên toàn group |
| `tasks` — project | N — 0..1 | Project nullable; cùng scope cá nhân/nhóm |
| `tasks` — `task_assignees` — `users` | N — N | Chỉ task nhóm; assignee phải thuộc cùng group |
| `tasks` — `labels` qua `task_labels` | N — N | Kiểm tra scope task/label |
| `tasks` — `tasks` qua dependency | N — N có hướng | Không self-edge, không cycle, cùng scope |
| `tasks` — `task_checklists` — items | 1 — N — N | Unique position trong parent |
| `tasks` — comments / attachments | 1 — N | Comment/file giữ scope của task |
| `users` — notification/token/settings | 1 — N hoặc 1 — 1 | Tùy bảng; token một lần |
| `users/groups` — activity logs | 1 — N theo scope | Metadata theo scope; actor có thể NULL |

### Quy tắc scope và phân quyền

1. Project có chính xác một scope: `owner_user_id` cá nhân hoặc `group_id` nhóm.
2. Task có chính xác một scope: `owner_user_id` hoặc `group_id`; `project_id` có thể NULL.
3. Task cá nhân thuộc owner; task nhóm thuộc group. Nhiều assignee chỉ áp dụng task nhóm.
4. Group membership không tự cấp quyền với mọi project. Chỉ người có membership nhóm đang hoạt động và quyền project rõ ràng mới được truy cập project nhóm.
5. Active assignee, project member và invitation inviter được kiểm tra bằng trigger cùng khóa hàng membership. Task creator membership FK chỉ bảo đảm membership row tồn tại; kiểm tra creator còn active vẫn là trách nhiệm backend.
6. Khi member rời group, trigger thu hồi project membership, kết thúc assignment đang hoạt động, revoke lời mời pending và ghi activity log; giữ task và lịch sử. Deferred trigger yêu cầu group luôn có đúng một owner hoạt động sau commit.
7. Mọi truy vấn API lọc theo owner/group/project có quyền; backend là lớp phân quyền chính. RLS có thể xem xét sau khi xác định user context an toàn qua connection pool.
8. Task dependency không self-reference, không cycle, và chỉ liên kết cùng scope.
9. Dashboard ban đầu dùng truy vấn tổng hợp/index; chưa tạo bảng snapshot/statistics riêng.

## 6. Chỉ mục

### Chỉ mục đã xác minh

| Bảng | Index hiện có | Mục đích |
|---|---|---|
| `users` | PK `users_pkey`; unique `users_email_lower_unique` trên `lower(email)` | ID và tra cứu email không phân biệt hoa/thường |
| `groups` | PK; `groups_created_by_user_id_idx` | Creator |
| `group_memberships` | PK `(group_id,user_id)`; `group_memberships_user_id_idx` trên user | Membership theo group/user |
| `projects` | PK; unique `(id,group_id)`; `projects_group_id_idx` | Project theo group và FK composite |
| `tasks` | PK; partial owner/created; group/status; project/status; assignee/status; due_at | Danh sách và filter task |

### Index bổ sung đã xác minh

| Bảng | Index đã triển khai | Truy vấn hỗ trợ |
|---|---|---|
| `group_memberships` | `(user_id,left_at,group_id)`; partial unique owner theo group | Tra membership và duy trì owner invariant |
| `group_invitations` | Unique token hash; partial unique group/lower(email); partial expiry | Tra token, ngăn mời trùng, cleanup |
| `projects` | Partial owner/updated và group/updated | Danh sách theo scope |
| `project_memberships` | PK `(group_id,project_id,user_id)`; `(group_id,user_id,project_id)` | Project theo member |
| `tasks` | Partial owner/status/updated, group/status/updated, project/status/created | Danh sách và sort task theo scope |
| `task_assignees` | Partial unique active `(task_id,user_id)`; partial `(user_id,task_id)` | Active assignment và task theo assignee |
| `labels` | Partial unique lower(name) theo personal/group scope | Tránh trùng tên trong scope |
| `task_labels` | PK `(task_id,label_id)`; `(label_id,task_id)` | Lọc task theo label |
| `task_dependencies` | PK `(task_id,depends_on_task_id)`; `(depends_on_task_id,task_id)` | Duyệt dependency hai hướng |
| `task_checklists`, `task_checklist_items` | Unique theo parent và position | Tải danh sách có thứ tự |
| `task_comments` | `(task_id,created_at DESC)` | Phân trang comments |
| `attachments` | `(task_id,created_at DESC)`; partial comment | Liệt kê metadata |
| `notifications` | Inbox theo recipient/created; partial unread/expiry; unique invitation reference | Inbox, unread count và chống thông báo trùng |
| `activity_logs` | Partial group/created và owner/created | Timeline theo scope |
| Token tables | Unique token hash; `(user_id,expires_at)` | Tra token và cleanup |

Các nhóm index trên nêu những index phục vụ truy vấn chính, không phải danh mục đầy đủ từng index. Metadata PostgreSQL xác nhận 68 index trong `public`, gồm 39 unique index; tất cả đều valid. Có 11 UNIQUE constraints, ngoài unique index biểu thức/partial. Các index nền tảng ban đầu vẫn được giữ; chưa có index nào bị loại bỏ. Với dữ liệu từ 100.000 dòng trở lên, cần xác nhận truy vấn bằng `EXPLAIN (ANALYZE, BUFFERS)`, phân trang theo cursor `(created_at,id)` và chỉ xem xét partition khi có bằng chứng workload/retention.

## 7. Migration đã triển khai

Migration khởi tạo không bị sửa. Bảy migration tiến được ghi nhận và kiểm tra sau từng giai đoạn:

1. **Tài khoản:** mở rộng `users`; thêm `user_settings`, `password_reset_tokens`, `email_verification_tokens`.
2. **Nhóm:** thêm trạng thái rời membership và owner invariant; tạo `group_invitations`; backfill owner membership trước khi bắt buộc constraint.
3. **Project:** bổ sung owner cá nhân, nullable group/scope constraint, project memberships; backfill group projects và kiểm tra member quyền truy cập.
4. **Task/assignee:** thêm owner, ràng buộc scope, task assignees; chuyển dữ liệu `assignee_user_id` hiện tại sang join rows trước khi ngừng dùng cột cũ.
5. **Tổ chức task:** thêm labels, task labels, dependencies, checklists/items; thêm kiểm tra scope và chống cycle.
6. **Trao đổi/audit:** thêm comments, attachments, activity logs; quy định retention, quyền xem, object storage và đồng bộ xóa file.
7. **Thông báo:** thêm notifications/preferences sau khi chốt event type, channel và retention.

Trước migration đã tạo backup custom-format và kiểm tra catalog bằng `pg_restore --list`. Backfill owner cá nhân được định nghĩa từ creator nếu có task cá nhân; trong database local đã kiểm tra, mọi bảng gốc đều rỗng. Không có assignment legacy cần chuyển. Cột `tasks.assignee_user_id` được giữ; không có contract/drop migration.

## 8. Quyết định còn cần xác nhận

1. Role matrix và quyền API chi tiết; quyền owner/admin ở group đối với project membership.
2. Khi tái gia nhập group, có cần lưu mọi membership period ở bảng riêng hay activity log là đủ?
3. Luồng cutover ứng dụng sang `task_assignees`; điều kiện và thời điểm contract migration bỏ `tasks.assignee_user_id`.
4. Ứng dụng sẽ consume token một lần bằng thao tác nguyên tử nào; expiry, rate limit và cleanup schedule.
5. Retention/ẩn danh hóa cho account, comment, activity, notification và file metadata.
6. Loại file, kích thước, Blob Storage private access và quy trình đồng bộ xóa.
7. Notification event/channel và quy tắc recipient còn được phép xem group/resource sau khi rời.
8. Có cần RLS; hiện tại backend vẫn phải kiểm tra quyền ở mọi thao tác.
9. Benchmark query/index với workload thực tế; schema chưa được thử tải 100.000+ rows.

## 9. Giới hạn và nội dung chưa xác minh

- FK/CHECK đã validated và index valid, nhưng chưa chạy benchmark hiệu năng.
- Migration schema chưa bổ sung authorization layer cho API; RLS chưa được bật.
- Email verification/reset token tables chỉ là nền dữ liệu; token consumption, hashing algorithm, retention và mail delivery cần triển khai an toàn trong ứng dụng.
- Activity log ghi sự kiện group member leave và assignment end; các sự kiện nghiệp vụ khác cần được bổ sung từ application services.
- Tài liệu migration status và chi tiết hiện trạng được duy trì tại [development-status.md](./development-status.md) và [implementation-plan.md](./implementation-plan.md).
