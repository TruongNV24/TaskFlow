# TaskFlow Database Development Status

## Quyết định kiến trúc

TaskFlow không triển khai Organization hoặc Department. Kiến trúc nghiệp vụ tiếp theo chỉ gồm Personal Workspace, Team, Project, Project Collaboration và Task Management. `groups` sẽ được xem là Team ở tầng nghiệp vụ nhưng bảng và API cũ sẽ được giữ trong giai đoạn chuyển tiếp.

## Quyết định Team tham gia Project

Quan hệ Project–Team được hoàn thiện theo luồng:

1. Project Manager mời Team.
2. `project_team_invitations` lưu PENDING/ACCEPTED/REJECTED/CANCELLED.
3. Chỉ Team Leader active phản hồi thay mặt Team.
4. Team được tham gia qua `project_teams`.
5. Team Leader chọn thành viên qua `project_team_members`.
6. Thành viên vẫn cần `project_memberships` để có quyền truy cập Project.

`project_memberships` không được ép thêm `team_id`; phạm vi cột và unique hiện tại của nó chỉ biểu diễn Project access theo Team scope legacy. Khi kiến trúc nhiều Team được triển khai, `project_team_members` cần tách rõ team participation khỏi project access.

Rà soát cuối xác nhận `task_assignees` đã biểu diễn được multi-person assignment nhưng thiếu Team ownership và Team acceptance. Thiết kế đề xuất bổ sung `task_team_assignments`, trong khi `task_assignees` giữ nguyên chức năng cá nhân/status/lịch sử.

Live audit xác nhận 14 active assignee, 0 active Project Assignment thiếu Project Membership và 0 scope mismatch. Thiết kế đề xuất thêm optional `task_assignees.team_id` để phân biệt Team/direct assignment.

Năm quyết định đã chốt:

- Legacy Project Membership active chuyển thành Project-wide access, không tạo Project Team Member mặc định.
- Project Team Leader bắt buộc là active Project Team Member và chỉ có một leader active.
- Task Team Assignment dùng PENDING/ACCEPTED/IN_PROGRESS/COMPLETED/CANCELLED.
- Project Manager và Project Team Leader có quyền theo phạm vi cụ thể; Project Member chỉ tạo Task theo role.
- Rời Team/Project/Project Team kết thúc membership/assignment active bằng timestamps và bảo toàn lịch sử.

## Trạng thái đã xác minh

### Giai đoạn 2 – Migration Team–Project đã áp dụng

Ngày 2026-11-20, migration `20261120000100_team_project_participation.cjs` đã được áp dụng trên PostgreSQL `taskflow` sau khi:

- Tạo custom-format backup `taskflow-pre-team-migration-20261120.dump` và kiểm tra catalog bằng `pg_restore --list`.
- Restore backup thành công vào clone `taskflow_migration_test_20261120`.
- Chạy migration, rollback có guard, re-apply và kiểm thử transaction trên clone.
- Chạy preflight production với 0 active orphan/duplicate/scope mismatch.
- Chạy lại 57 test Backend; toàn bộ pass.
- Không phát hiện dữ liệu legacy thay đổi về counts hoặc business snapshot; source và clone có cùng legacy-data hash sau migration.

Đã triển khai:

- `project_access_memberships`
- `project_team_invitations`
- `project_teams`
- `project_team_members`
- `task_team_assignments`
- `projects.project_manager_user_id`
- `task_assignees.team_id` và `task_assignees.assignment_kind`
- Composite FK `tasks(id,project_id)` cho Task Team Assignment
- Trigger/lifecycle giữ compatibility cho `project_memberships`, Team/Project leave, archive/restore và assignee scope

Live metadata sau migration: 28 bảng nghiệp vụ, 19 migration ghi nhận, 29 primary keys, 67 foreign keys, 45 check constraints, 14 unique constraints, 93 indexes và 37 user triggers.

Kết quả data reconciliation:

- `groups=2`, `group_memberships=4`
- `projects=4`, `project_memberships=4`
- `tasks=24`, `task_assignees=16`
- `notifications=14`, `activity_logs=28`
- `project_access_memberships=6`, gồm 6 active
- `project_team_invitations=0`
- `project_teams=0`
- `project_team_members=0`
- `task_team_assignments=0`
- Không tạo Project Team Member hay Team participation suy diễn từ `projects.group_id`

Chưa triển khai:

- Backend API/authorization cho lời mời Team, accept/reject/cancel và lựa chọn thành viên
- Frontend Team/Project Participation
- Notification/activity event mới của Team participation
- Cutover contract tách legacy `project_memberships` khỏi compatibility path

Không có migration này nào sửa migration cũ hoặc thay đổi Backend/Frontend. Rollback có guard; trước khi dùng trong môi trường có dữ liệu mới, chỉ forward migration hoặc restore backup được phép.

Ngày 2026-10-27, schema đã được kiểm tra trực tiếp trên PostgreSQL 18 local, database `taskflow`, sau khi áp dụng các migration mới. Database có đúng 21 bảng nghiệp vụ và bảng kỹ thuật `pgmigrations`; cả 21 bảng nghiệp vụ hiện có 0 bản ghi. Metadata ghi nhận 22 primary keys, 43 foreign keys, 28 CHECK constraints, 11 UNIQUE constraints và 68 indexes (39 unique indexes); không có FK/CHECK chưa validate hoặc index không hợp lệ. Không có dữ liệu người dùng bị chuyển đổi.

Migration ban đầu `20261023000100_initial_schema` được giữ nguyên. Bảy migration tiếp theo đều đã được ghi nhận trong `pgmigrations`.

Các migration bổ sung sau lần xác minh schema gồm `20261030000100_task_start_tracking`, `20261031000100_task_assignment_status`, `20261031000200_project_lifecycle`, `20261031000300_group_invitation_responses` và `20261101000100_group_invitation_notifications`. Migration cuối được tạo để liên kết notification với invitation và lưu trạng thái đã xử lý; chưa xác minh nó đã được áp dụng trên PostgreSQL.

## Danh sách bảng và trạng thái

| Bảng | Trạng thái schema | Ghi chú |
|---|---|---|
| `users` | Đã mở rộng | Email unique không phân biệt hoa/thường; trạng thái mặc định `pending_verification`; hỗ trợ xác minh và soft delete |
| `user_settings` | Đã triển khai | Cài đặt locale, timezone, tuần và theme |
| `groups` | Đã mở rộng | Có archive; owner hiện hành được quản lý qua membership |
| `group_memberships` | Đã mở rộng | Có `left_at`; deferred trigger yêu cầu đúng một owner còn hoạt động |
| `group_invitations` | Đã triển khai | Token hash, hạn dùng, accept/decline/revoke; invitation là nguồn trạng thái chính |
| `projects` | Đã mở rộng | Hỗ trợ scope cá nhân hoặc group, có CHECK loại trừ nhau |
| `project_memberships` | Đã triển khai | Quyền project explicit; rời group sẽ thu hồi quyền hiện hành |
| `tasks` | Đã mở rộng | Có owner cá nhân, group scope, project tùy chọn; cột legacy assignee vẫn giữ |
| `task_assignees` | Đã triển khai | Assignment nhiều người, giữ lịch sử kết thúc và metadata thời điểm chưa biết |
| `labels` | Đã triển khai | Scope cá nhân/group, tên unique không phân biệt hoa/thường trong scope |
| `task_labels` | Đã triển khai | Liên kết cùng scope, được kiểm tra bằng trigger |
| `task_dependencies` | Đã triển khai | Chặn self-edge, khác scope và chu trình |
| `task_checklists` | Đã triển khai | Checklist và vị trí duy nhất trong task |
| `task_checklist_items` | Đã triển khai | Vị trí duy nhất; trạng thái hoàn tất phải khớp timestamp |
| `task_comments` | Đã triển khai | Comment, sửa/xóa mềm |
| `attachments` | Đã triển khai | Chỉ metadata và storage key; không chứa file binary |
| `activity_logs` | Đã triển khai | Log scope cá nhân/group; ghi sự kiện thành viên rời và assignment kết thúc |
| `notifications` | Đã triển khai | Inbox; invitation reference unique; read và processed là hai trạng thái riêng |
| `notification_preferences` | Đã triển khai | Tùy chọn theo event và channel |
| `password_reset_tokens` | Đã triển khai | Lưu token hash và thời hạn |
| `email_verification_tokens` | Đã triển khai | Lưu token hash và thời hạn |
| `pgmigrations` | Đã có, kỹ thuật | Lưu lịch sử migration; không tính trong 21 bảng nghiệp vụ |

## Migration history

| Migration | Phạm vi |
|---|---|
| `20261023000100_initial_schema` | Năm bảng nền tảng ban đầu; không chỉnh sửa |
| `20261027000100_account_lifecycle` | `users`, settings và token tài khoản |
| `20261027000200_group_membership_lifecycle` | Membership, owner invariant và invitations |
| `20261027000300_project_scopes_and_memberships` | Project scope cá nhân/group và quyền project |
| `20261027000400_task_ownership_and_assignees` | Task scope, assignee expand/backfill |
| `20261027000500_task_organization` | Labels, dependencies và checklist |
| `20261027000600_task_collaboration_and_activity` | Comments, attachment metadata và activity |
| `20261027000700_notifications` | Notifications và preferences |
| `20261101000100_group_invitation_notifications` | Liên kết notification với invitation và trạng thái xử lý; chưa xác minh áp dụng |

## Những thay đổi quan trọng và giới hạn

- `projects` nay cho phép đúng một trong `owner_user_id` hoặc `group_id`. Project group không tự cấp quyền cho mọi member; quyền được biểu diễn tại `project_memberships`.
- Task cá nhân yêu cầu `owner_user_id = created_by_user_id`, không thuộc group và không dùng cột assignee legacy. Task group phải có group và không có personal owner; `project_id` có thể NULL và FK composite giữ đúng scope.
- `task_assignees` dùng `id` riêng để giữ nhiều giai đoạn phân công cho cùng user/task. `assigned_at` và `assigned_by_user_id` nullable để không bịa lịch sử; `recorded_at` ghi thời điểm row được lưu. Cột `tasks.assignee_user_id` và các ràng buộc legacy chưa bị xóa.
- Khi membership rời group, trigger thu hồi project memberships, kết thúc active task assignments, revoke invitation chưa xử lý do người đó gửi và ghi activity log. Owner không thể rời trước khi chuyển quyền.
- Notification lời mời tham chiếu `group_invitations`; acceptance/decline/revoke cập nhật trạng thái xử lý mà không đồng nhất với trạng thái đã đọc. API chỉ trả notification của session hiện tại và không trả token trong danh sách.
- Token tables chỉ lưu `token_hash`; tính chất dùng một lần vẫn cần thao tác consume nguyên tử có điều kiện ở ứng dụng. Chưa có registration/login/reset flow.
- Bảng attachment chỉ lưu metadata; cần storage ngoài PostgreSQL và quy trình đồng bộ xóa riêng.
- Không có RLS. API readiness kiểm tra các bảng cốt lõi, invitation và các cột liên kết notification; endpoint thành công không chứng minh mọi nghiệp vụ ứng dụng đã được triển khai.
- Schema hiện diện không đồng nghĩa chức năng CRUD, phân quyền HTTP, email hoặc upload đã được xây dựng.

## Kiểm chứng

- PostgreSQL local xác nhận server major version 18, database `taskflow`.
- Đủ 21 bảng nghiệp vụ; `pgmigrations` tồn tại riêng và ghi nhận tám migration.
- Mọi FK/CHECK đều validated; mọi index trong schema public đều valid.
- Trước và sau migration, năm bảng gốc đều rỗng; sau triển khai, cả 21 bảng nghiệp vụ đều rỗng. Kiểm thử ràng buộc dùng dữ liệu tạm trong transaction đã rollback.
- Backup custom-format local được tạo trước thay đổi và catalog đọc được bằng `pg_restore --list`.
- Backend test, typecheck, build; frontend lint, build; hai endpoint health đều được kiểm tra thành công. Chi tiết lệnh nằm trong báo cáo triển khai.

## Dashboard tổng quan

- `GET /api/dashboard/overview` yêu cầu session hiện hành; `userId` luôn lấy từ người dùng đã xác thực, không lấy từ query/client.
- Chỉ thống kê task chưa archive, chưa hủy và là task cấp cuối trong cây để không đếm trùng cha/con. Task cá nhân dùng trạng thái task; task nhóm dùng assignment của người hiện tại (`assigned` → chưa bắt đầu, `in_progress`/`blocked` → đang thực hiện, `completed` → hoàn thành).
- Task nhóm dùng chung cần assignment đang hoạt động và membership nhóm hiện tại. Task thuộc project nhóm và project nhóm cần project membership hoặc vai trò owner/admin theo quy tắc quyền hiện hữu. Project đã archive không xuất hiện trong dashboard.
- Tiến độ project đếm các task cấp cuối chưa archive theo cùng logic các API project hiện hành; task `done` là tử số, mọi task cấp cuối đang hoạt động là mẫu số. Project không có task cấp cuối trả `progress = null`; trạng thái project không bị suy ra từ tiến độ.
- Biểu đồ theo tháng giới hạn sáu tháng và dùng task trong phạm vi truy cập hiện tại. Hoạt động gần đây chỉ dựa trên `activity_logs` nhóm đã tồn tại; không sinh log giả.
- Dashboard không thêm bảng hay migration. API giới hạn công việc (8), hoạt động (5), phân trang project (6/trang); các tổng hợp được tính trong PostgreSQL.

## Chính sách ứng dụng đã cập nhật (2026-11-18)

- Sidebar không còn mục Dự án độc lập; danh sách project nhóm và chi tiết project được truy cập trong trang Nhóm. URL `/projects` cũ vẫn phục vụ màn hình project cá nhân để giữ tương thích; dashboard điều hướng các lối vào danh sách project về trang Nhóm.
- API task cá nhân, task thuộc project cá nhân, task chung của nhóm, task project nhóm và task con từ chối ngày bắt đầu UTC hoặc deadline có múi giờ khi ở quá khứ. Khi sửa task cũ, trường quá khứ không đổi vẫn được chấp nhận; date-only và `timestamptz` vẫn là hai loại dữ liệu riêng.
- `project_memberships` hiện được dùng để kiểm soát truy cập riêng theo project. Thêm thành viên chỉ nhận người đang thuộc nhóm chứa project; thêm trùng trả `409`; Group Owner/Admin và Project Admin quản lý được membership. Khi gỡ, API ghi nhận thời điểm rời, thu hồi truy cập và dùng trigger migration hiện có để kết thúc phân công liên quan.
- Các thay đổi trên được xác minh bằng typecheck, test API với mock PostgreSQL và build frontend; chưa chạy migration hoặc xác minh trực tiếp trên PostgreSQL/browser trong lượt này.

## Tài liệu liên quan

- Đặc tả và quyết định schema: [database-design.md](./database-design.md)
- ERD đã triển khai: [erd.md](./erd.md)
- Trình tự migration và quyết định expand/contract: [implementation-plan.md](./implementation-plan.md)
