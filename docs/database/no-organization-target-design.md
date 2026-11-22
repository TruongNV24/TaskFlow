# TaskFlow – Thiết kế mục tiêu không Organization

Tài liệu này ghi nhận quyết định kiến trúc đã chốt ngày 2026-11-20. Chỉ thuộc Giai đoạn 1 khảo sát và thiết kế. Tài liệu không kèm thay đổi code, migration hoặc dữ liệu.

## 1. Quyết định kiến trúc

TaskFlow chỉ triển khai:

1. Personal Workspace.
2. Team, dùng tên nghiệp vụ thay cho Group.
3. Project cá nhân và Project cộng tác.
4. Project Collaboration.
5. Task Management.

Không triển khai Organization và Department.

Các quan hệ mới chỉ cần giới hạn trong mô hình Personal/Team/Project. Không tạo namespace Organization hoặc phòng ban.

Luồng nghiệp vụ được chốt:

1. Người dùng tạo Project, trở thành Project Manager.
2. Người dùng tạo Team độc lập, mặc định trở thành Team Leader.
3. Project Manager mời Team.
4. Team Leader chấp nhận hoặc từ chối thay mặt Team.
5. Sau ACCEPTED, Team Leader chọn thành viên Team tham gia Project.
6. Thành viên được chọn phải có Project Membership riêng trước khi truy cập hoặc nhận công việc.
7. Project Manager có thể giao công việc cho Team.
8. Project Team Leader phân chia công việc cho các Project Team Members.

## 2. ERD hiện tại

ERD chi tiết và mã Mermaid hiện trạng nằm trong [erd.md](./erd.md). Tóm tắt quan hệ hiện tại:

```mermaid
erDiagram
    users ||--o{ groups : "creates"
    users ||--o{ group_memberships : "joins"
    groups ||--o{ group_memberships : "has members"
    users ||--o{ group_invitations : "sends"
    groups ||--o{ group_invitations : "receives"
    users o|--o{ projects : "owns personal projects"
    groups o|--o{ projects : "owns collaborative projects"
    projects ||--o{ project_memberships : "grants access"
    users ||--o{ project_memberships : "participates"
    users o|--o{ tasks : "owns personal tasks"
    groups o|--o{ tasks : "scopes team tasks"
    projects o|--o{ tasks : "contains"
    tasks ||--o{ task_assignees : "has assignees"
    users ||--o{ task_assignees : "is assigned"
    tasks ||--o{ task_comments : "has comments"
    tasks ||--o{ activity_logs : "can be audited"
```

Quan sát thực tế:

- `groups` là không gian cộng tác duy nhất.
- `group_id` đang là owner/project scope cho Project cộng tác.
- `project_memberships` là quyền truy cập rõ ràng nhưng chưa tách từng Team trong Project.
- `task_assignees` là nguồn phân công hiện hành, giữ lịch sử bằng `unassigned_at`.
- Personal Task và Personal Project đã hoạt động mà không phụ thuộc Team.

## 3. ERD mục tiêu không Organization

```mermaid
erDiagram
    users o|--o{ projects : "owns personal projects"
    users ||--o{ tasks : "owns or creates"
    users ||--o{ group_memberships : "is Team member"
    users ||--o{ project_memberships : "is Project member"

    groups ||--o{ group_memberships : "has Team members"
    groups ||--o{ group_invitations : "has Team invitations"
    groups ||--o{ project_teams : "participates in Projects"

    projects o|--o{ tasks : "contains"
    projects ||--o{ project_memberships : "grants access"
    projects ||--o{ project_teams : "has participating Teams"
    project_memberships o|--o| project_teams : "may belong to a Team"

    tasks ||--o{ task_assignees : "has assignees"
    task_assignees }o--|| users : "is assigned to"

    groups {
        uuid id PK "Legacy storage, named Team"
        text name
        text description
        uuid created_by_user_id FK
        timestamptz archived_at
    }
    group_memberships {
        uuid group_id PK "Team id"
        uuid user_id PK
        text role "owner or admin or member"
        timestamptz left_at
    }
    projects {
        uuid id PK
        uuid owner_user_id FK "Personal"
        uuid group_id FK "Legacy collaborative scope"
        text name
        timestamptz archived_at
    }
    project_memberships {
        uuid project_id PK "Project access"
        uuid user_id PK "Selected user"
        text role "admin or member"
        timestamptz left_at
    }
    project_teams {
        uuid project_id PK
        uuid team_id PK "Legacy groups.id"
        text responsibility
        uuid project_team_leader_user_id FK
        timestamptz joined_at
        timestamptz left_at
    }
```

Mọi Team được nhận diện bằng `groups.id`. Tên bảng vật lý không đổi trong giai đoạn chuyển tiếp.

## 4. Bảng hiện có được tái sử dụng

| Bảng hiện có | Vai trò mới | Trạng thái |
|---|---|---|
| `users` | Người dùng chung cho Personal, Team và Project | Giữ nguyên |
| `groups` | Team trong ngôn ngữ nghiệp vụ | Giữ bảng, thay đổi tên hiển thị/UI |
| `group_memberships` | Team Membership và Team role | Giữ dữ liệu; role tiếp tục Owner/Admin/Member |
| `group_invitations` | Team Invitation | Giữ bảng/API/lịch sử |
| `projects` | Personal Project hoặc Project cộng tác | Giữ; dùng existing scope |
| `project_memberships` | Project Membership độc lập và quyền truy cập Project | Giữ riêng khỏi Team participation |
| `tasks` | Công việc personal/team/project | Không thay đổi quy tắc cốt lõi |
| `task_assignees` | Phân công nhiều người và trạng thái từng assignee | Giữ nguyên |
| `task_comments` | Bình luận Task | Giữ nguyên |
| `activity_logs` | Audit/history | Giữ nguyên |
| `notifications` | Thông báo | Giữ nguyên |
| `user_sessions` | Phiên đăng nhập | Giữ nguyên |

Không xóa hay đổi tên bảng legacy trong giai đoạn chuyển tiếp.

## 5. Cột có thể cần bổ sung

### `projects`

- `primary_team_id` không nên thêm nếu mục tiêu là nhiều Team tham gia.
- Không bắt buộc đổi `group_id` ngay vì nó có thể là legacy Team scope của Project cũ.
- Khi tất cả Project cộng tác đã được ánh xạ sang `project_teams`, `group_id` chỉ là compatibility field.

### `project_memberships`

Giữ bảng này làm **quyền truy cập Project**, không biến nó thành membership theo Team:

- `project_id`
- `user_id`
- `role` (`admin/member`)
- `joined_at`
- `left_at`
- composite FK tới Project và Team scope legacy khi cần compatibility

Không thêm `team_id` vào bảng này. Thiết kế hiện tại giữ PK `(group_id,project_id,user_id)` và buộc mỗi project member thuộc `group_id` chứa Project. Đây không phù hợp khi một Project chấp nhận nhiều Team độc lập.

### `project_teams`

Bảng quan hệ mới được đề xuất:

| Cột | Ý nghĩa |
|---|---|
| `project_id` | Project tham gia |
| `team_id` | Team tham gia, tham chiếu `groups.id` |
| `responsibility` | Trách nhiệm của Team trong Project |
| `project_team_leader_user_id` | Project Team Leader riêng |
| `joined_at` | Thời điểm tham gia |
| `left_at` | Thời điểm rời, giữ lịch sử |

Unique key `(project_id,team_id)` và FK tới `projects.id`/`groups.id`. Khi Team rời Project, chỉ set `left_at`, không xóa task/history. Thành viên Team không bị tự động giữ Project access; Project Membership cần kiểm tra riêng.

### `project_team_invitations`

Bảng lời mời Team vào Project được đề xuất vì state lời mời không nên ghi trực tiếp vào quan hệ tham gia và không nên ghi đè khi có nhiều lần mời lại:

| Cột | Ý nghĩa |
|---|---|
| `id` | ID lời mời |
| `project_id` | Project gửi lời mời |
| `team_id` | Team được mời |
| `invited_by_user_id` | Project Manager gửi lời mời |
| `status` | PENDING/ACCEPTED/REJECTED/CANCELLED |
| `responded_by_user_id` | Team Leader phản hồi |
| `responded_at` | Thời điểm phản hồi |
| `expires_at` | Hạn lời mời |
| `created_at`, `updated_at` | Audit lifecycle |

Khi ACCEPTED, service tạo hoặc kích hoạt `project_teams` tương ứng. Rejected/cancelled không tạo relationship tham gia. Một Team có thể được mời lại sau khi từ chối bằng invitation row mới.

## 6. Có cần `project_team_members`?

Có. Sau khi phân tích schema hiện tại, không nên ép `team_id` vào `project_memberships`:

- `project_memberships` hiện dùng `group_id` làm khóa thành phần và phải cùng scope với `projects.group_id`.
- Nó không đại diện cho một Project có nhiều Team độc lập.
- Một người có thể thuộc nhiều Team trong cùng Project; nếu attribution theo Team nằm trong Project Membership thì unique key khó giữ nguyên tắc rõ ràng.
- Mục đích của `project_memberships` là “được quyền truy cập Project”.
- Mục đích của `project_team_members` là “thuộc Team nào trong Project”.

Mô hình đề xuất:

- `project_memberships(project_id,user_id,role...)` quản lý quyền truy cập Project. Một người chỉ có một access row đang hoạt động cho Project.
- `project_team_members(project_id,team_id,user_id...)` quản lý Team participation.
- Composite FK và trigger bảo đảm user vừa là Project Member, vừa là Team Member active, vừa thuộc `project_teams` đã ACCEPTED.
- Một người có thể tham gia nhiều Team trong cùng Project bằng nhiều row `(project_id,team_id,user_id)`; mỗi row giữ lịch sử bằng `left_at`.
- Thành viên được cấp truy cập Project trực tiếp không thuộc Team có thể dùng Project Membership với `team_id` không tồn tại; không tạo Project Team Member.

## 7. Team Leader và Project Team Leader

### Team Leader

- Duy trì `group_memberships.role = 'owner'` làm Team Owner hiện hành.
- `admin` là Team Manager/Admin nếu policy tiếp tục tồn tại.
- Team Leader gốc được biểu diễn bằng role Owner hoặc một migration chốt riêng `team_leader_user_id`.

Không tự động xem:

- Group Owner là Project Manager cho mọi Project.
- Team Leader gốc là Project Team Leader cho mọi Project.

### Project Manager

- Có thể dùng `project_memberships.role = 'admin'`.
- Hoặc thêm role riêng `project_manager` vào một vai trò Project sau thiết kế permission.
- Project Manager có quyền quản lý Project và chọn Team/Project Members.

### Project Team Leader

- `project_teams.project_team_leader_user_id` tham chiếu một user đang active trong `project_memberships` và Team tương ứng.
- Dữ liệu được đề xuất default sang Team Leader hiện hành khi Team được thêm vào Project.
- Project Manager có thể chỉ định người khác.
- Thay đổi Project Team Leader không đổi `group_memberships.role`.
- Project Team Leader chỉ quản lý Team trong Project, không quản lý toàn bộ Team hoặc toàn Project.

`project_teams.project_team_leader_user_id` là nguồn dữ liệu duy nhất cho role Project Team Leader. Không suy ra:

- Project Team Leader chỉ từ Team Leader.
- Team Leader thay đổi khi Project Team Leader thay đổi.
- Project Team Leader có quyền mời Team, thay Project Manager hoặc quản lý Team ngoài Project.

Kiểm tra khi gán hoặc cập nhật Project Team Leader:

- User là active Team Member của Team.
- User là active Project Member.
- User thuộc Project Team Member nếu chính sách yêu cầu Leader cũng là member của Team tại Project.
- Team đang ACCEPTED trong Project.

## 8. Quy trình chuyển Group thành Team

1. Giữ nguyên `groups.id`, tên, mô tả, creator, archive state.
2. Ánh xạ `group_memberships` sang Team Membership; giữ Owner/Admin/Member và `left_at`.
3. Ánh xạ `group_invitations` sang Team Invitations; không đổi token hoặc lịch sử.
4. Mỗi Project hiện có giữ `projects.id` và dữ liệu.
5. Với Project có `projects.group_id != NULL`, tạo `project_teams(project_id, team_id=group_id)` và không cấp quyền Team-wide.
6. Chuyển Project Membership hiện có sang dữ liệu Project Access. Chỉ tạo `project_team_members` khi có bằng chứng user thuộc Team và Team đã được accept; không suy ra tất cả Team Members.
7. Không suy ra toàn bộ Team Members là Project Members.
8. Nếu policy legacy chấp nhận Project Membership hiện có cho tất cả Team Member, đây phải là quyết định migration explicit, không là suy luận database.
9. Giữ `/api/groups/**`, `/groups/...` và response shape cũ trong giai đoạn compatibility.
10. Tầng domain gọi Team; UI có thể hiển thị "Team".

Không đổi tên bảng hoặc migration đã chạy. Không tạo lại dữ liệu.

## 9. Kế hoạch migration đề xuất

Chỉ có thể triển khai sau khi giai đoạn này được chấp thuận.

### Expand

1. Backup, snapshot migration, counts, FK và business anomalies.
2. Tạo `project_teams` với `NOT VALID` hoặc migration additive.
3. Gán mỗi Project legacy có `group_id` vào `project_teams`.
4. Không xóa `projects.group_id`.
5. Tạo `project_team_members` riêng thay vì ghép `team_id` vào Project Membership.
6. Đặt Project Team Leader mặc định từ Team Owner hiện hành nếu dữ liệu hợp lệ.
7. Giữ dữ liệu và API hiện tại trong cùng release.

### Chốt migration Project Membership legacy

Project Membership legacy được chuyển theo từng row hợp lệ:

1. Chỉ chọn row có `left_at IS NULL`, project chưa archive hoặc archive state được bảo toàn, và user hiện là active member của đúng `group_id`.
2. Tạo hoặc kích hoạt một Project-wide access row `(project_id,user_id,role,joined_at,left_at)`.
3. Giữ `role = 'admin'` cho legacy Project Admin; các role khác giữ `member`.
4. Không tạo `project_team_members` trong bước backfill.
5. Không tự tạo `project_teams` cho mọi Group chỉ vì có Project Membership. Chỉ tạo legacy relation khi dữ liệu xác nhận rõ `projects.group_id = group_id` là quan hệ Group-owned Project.
6. Row `left_at IS NOT NULL` được chuyển thành historical/ended Project-wide access row hoặc bảo toàn trong compatibility table; không bỏ active row.
7. Row trùng dự kiến: deduplicate theo `(project_id,user_id)`, giữ row active trước, merge role admin nếu có; không tự giảm admin thành member.
8. Row orphan hoặc user không còn active member được quarantine trong migration report, không xóa và không tạo new active access.
9. Migration ghi reconciliation count: legacy rows, eligible active rows, duplicate keys, ended rows, orphan rows, inserted access rows, unchanged access rows.

Trước backfill, yêu cầu audit:

- Count theo project, user và active state.
- Count duplicate `(project_id,user_id)`.
- Count orphan khi `group_memberships` không tồn tại hoặc `left_at IS NOT NULL`.
- Count mismatch giữa `projects.group_id` và `project_memberships.group_id`.

Sau backfill:

- Active legacy row tương ứng phải có đúng một active Project-wide access.
- Mọi Project-wide access chỉ sinh ra từ row hợp lệ hoặc policy explicit.
- Không tăng tổng Project Team Member.
- Reconciliation report được lưu hoặc xuất ra ngoài Database.

### Cutover

1. Team service đọc bảng compatibility.
2. Các Group routes giữ URL cũ và ánh xạ sang Team service.
3. UI tiếp tục hiển thị Team/Project bằng nhãn mới.
4. So sánh quyền cũ/mới qua test matrix.
5. Chỉ chuyển reader/writer sau khi reconciliation pass.

### Contract

1. Sau hai hoặc nhiều release ổn định, xem xét rename bảng bằng view hoặc migration.
2. Không DROP bảng legacy hoặc column đầu tiên.
3. Chỉ contract khi không còn app version nào phụ thuộc API/schema cũ.
4. Contract phải có backup verify và rollback/forward-fix plan.

## 10. Kiểm thử migration

Kiểm tra trước và sau:

- counts của `groups`, `group_memberships`, `projects`, `project_memberships`, `tasks`;
- counts của `task_assignees`, comments, activity logs, notifications;
- mỗi Group có đúng một Owner hiện hành;
- không orphan Project/Project Membership;
- không Team/Project relation trùng;
- không Team rời Project làm mất task hoặc project history;
- không mất invitation và state;
- không thay đổi hierarchy Task/parent;
- không thay đổi Progress và Archive/Restore;
- không tự động cấp Project access cho Team Member;
- Team Leader cũ không tự biến thành Project Manager;
- Project Team Leader mới không làm thay đổi Team Leader gốc;
- Project 100% không tự chuyển sang completed;
- không leaf active thì Project progress bằng `null`;
- completed task không bị tính sau archive;
- Authentication/session không bị ảnh hưởng.

## 11. Kiểm thử phân quyền bắt buộc

- Team membership: owner/admin/member.
- Project Manager.
- Project Member.
- Project Team Leader.
- Project Team Member.
- Direct Project Member không thuộc Team.
- Team Member không thuộc Project.
- Team không tham gia Project.
- IDOR/user từ Team khác.
- Người rời Team không còn Project Team member khi policy yêu cầu thu hồi.
- User rời Project kết thúc assignment đang hoạt động nhưng vẫn giữ lịch sử.

## 12. Rà soát cuối Team participation

### Quan hệ thành viên

Ba quan hệ được giữ tách biệt:

- `project_teams`: Team nào đã được ACCEPTED tham gia Project.
- `project_team_members`: thành viên Team nào thực sự được chọn tham gia Project.
- `project_memberships`: user nào có quyền truy cập Project.

Ràng buộc bắt buộc:

- `project_team_members` chỉ được tạo khi `project_team_invitations.status = 'ACCEPTED'` và `project_teams.left_at IS NULL`.
- User phải có active `group_memberships(team_id,user_id,left_at IS NULL)`.
- User phải có active `project_memberships(project_id,user_id,left_at IS NULL)`.
- PK là `(project_id,team_id,user_id)`; nó cho phép một người thuộc nhiều Team trong cùng Project.
- Khi rời Team, set `left_at` và kết thúc assignment liên quan; giữ row/lịch sử.
- Khi rời Project, set `left_at` trên Project Membership và Project Team Member; không hard delete.
- Không dựa trên `projects.group_id` để suy ra mọi thành viên Project ở kiến trúc nhiều Team.

## Chính sách Project Team Leader đã chốt

- `project_teams.project_team_leader_user_id` bắt buộc là active `project_team_members` của chính `(project_id,team_id)`.
- Tối đa một active Project Team Leader cho mỗi Project Team.
- Migration phải dùng partial unique index trên `project_teams(project_id,team_id) WHERE left_at IS NULL AND project_team_leader_user_id IS NOT NULL`, hoặc enforce equivalent unique access state.
- Project Manager có quyền chỉ định/thay Project Team Leader.
- Team Leader bên ngoài Project chỉ được đề xuất làm Project Team Leader khi accept Team; mặc định chỉ là đề xuất, không tự động ép.
- Khi Project Team Leader rời Project Team:
  1. Hủy reference bằng `project_team_leader_user_id = NULL` hoặc chuyển sang replacement trong cùng transaction.
  2. Không để row reference trỏ đến user đã rời `project_team_members`.
  3. Project Manager hoặc Project Team Leader có authority được policy chấp nhận phải chỉ định replacement.
  4. Nếu không có replacement, Project Team không có leader; không fallback về Team Leader ngoài Project.
  5. Ghi activity log cho remove/reassign.

## Chính sách lifecycle task_team_assignments đã chốt

Các trạng thái hợp lệ: `PENDING`, `ACCEPTED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.

Chuyển trạng thái:

| Hành động | Bên được phép | Điều kiện |
|---|---|---|
| Tạo PENDING | Project Manager | Project active, Task thuộc Project, Team có active ACCEPTED `project_teams` |
| PENDING → ACCEPTED | Project Team Leader | Active Project Team Leader hoặc Team Leader outside Project trong bước acceptance Team, tùy API authorization |
| ACCEPTED → IN_PROGRESS | Project Team Leader; thành viên Team khi bắt đầu công việc nếu policy cho phép | Assignment đang ACCEPTED, Task chưa archive/cancelled |
| IN_PROGRESS → COMPLETED | Project Team Leader | Các Task responsibility không còn active hoặc mọi điều kiện hoàn thành theo policy được thỏa |
| Bất kỳ ACTIVE → CANCELLED | Project Manager, Project Team Leader trong Team được giao | Assignment chưa COMPLETED; ghi lý do và release time |
| COMPLETED/CANCELLED không chuyển ngược | Không role nào | Chỉ hoàn tác bằng operation riêng, không viết trạng thái lifecycle ngược |

Quy tắc nghiệp vụ:

- Không chuyển trạng thái này thay đổi Task status hoặc `task_assignees.status`.
- Task archive: giữ Team Assignment, set `released_at = now()`; không đổi trạng thái công việc Team sang CANCELLED nếu Task chỉ được archive và có thể restore.
- Task restore: nếu Team vẫn active trong Project và assignment trước đó chưa terminal, phục hồi lifecycle ở trạng thái trước archive; lưu audit.
- Task hoàn thành: không tự động set mọi Team Assignment thành COMPLETED. Chỉ Team Responsibility đã hoàn thành mới COMPLETED; assignment còn mở có thể CANCELLED hoặc giữ PENDING theo policy rõ ràng.
- Task cancel/archive không hard-delete Team Assignment hoặc Individual Assignee history.

## Quyền tạo và giao Task đã chốt

| Vai trò | Tạo Task | Giao Task cho Team | Tiếp nhận phân bổ | Cập nhật trạng thái |
|---|---|---|---|---|
| Project Manager | Có trong Project | Có | Có thể theo dõi; không tự thay Team Leader | Theo dõi và quản lý toàn Project |
| Project Team Leader | Có nếu Project Member role cho phép | Không giao sang Team khác | Có trong Team phụ trách | Có đối với Team Responsibility |
| Project Member trực tiếp | Có nếu role Project Member `admin/member` được policy cho phép | Không mặc định | Không trừ khi đồng thời là Project Team Leader | Chỉ Task được giao |
| Team Leader ngoài Project | Không chỉ vì là Team Leader | Không | Chỉ Team thuộc quyền accept invitation | Không |
| Team Member chưa được chọn | Không | Không | Không | Không |

Backend authorization bắt buộc kiểm tra active Project Membership, Project role, active Project Team relation, active Team Membership và Project Team Member. Không kiểm tra quyền dựa trên Team Membership chung hoặc Frontend-hidden state.

### Bảng quyền

| Hoạt động | Project Manager | Project Team Leader | Project Member | Team Leader ngoài Project | Team Member chưa được chọn |
|---|---|---|---|---|---|
| Xem Project | Có | Có trong Project | Có | Không trừ khi được chia sẻ rõ ràng | Không |
| Mời Team vào Project | Có | Không | Không | Không | Không |
| ACCEPT/REJECT Team invitation | Không | Không thay mặt Team | Không | Có nếu là Leader của Team được mời | Không |
| Chọn/bỏ Project Team Member | Có | Có trong Team phụ trách, nếu policy cấp quyền | Không | Không | Không |
| Chỉ định Project Team Leader | Có | Không | Không | Không | Không |
| Giao task cho Team | Có | Có trong Team phụ trách nếu policy cho phép | Không | Không | Không |
| Phân công cá nhân trong Team | Không mặc định | Có trong Team tại Project | Không | Không ngoài Project | Không |
| Cập nhật tiến độ Task | Project Manager có quyền theo dõi, không thay thế assignee | Có đối với task Team phụ trách | Chỉ task được giao cho mình | Không | Không |

Backend bắt buộc kiểm tra:

1. Session identity.
2. Active Project Membership.
3. Project Manager role hoặc Admin role phù hợp.
4. Active Project Team relation.
5. Active Team Membership.
6. Active Project Team Member trước khi cho assignee cập nhật.
7. Team Leader response scope chỉ theo Team được mời.

Frontend không được coi là authorization.

## 13. Rà soát Task Team Assignment

`task_assignees` hiện tại đủ để biểu diễn người thực hiện và trạng thái từng người:

- Một task có nhiều assignee.
- Mỗi assignee có trạng thái riêng.
- Có lịch sử `assigned_at`, `unassigned_at`, `recorded_at`.
- Trigger kết thúc assignment khi member rời Team hoặc Project.
- Không phá vỡ chức năng multi-assignee.

Nhưng `task_assignees` không trả lời các câu hỏi:

- Task đang được giao cho Team nào?
- Team nào đã nhận Task?
- Ai là người đã giao Task cho Team?
- Task thuộc responsibility của Project Team nào?
- Khi Team rời Project, task-team liên kết nào phải kết thúc?

Do đó, bổ sung bảng `task_team_assignments` ở giai đoạn database mới là hợp lý, thay vì suy ra Team từ `tasks.group_id`:

| Cột | Ý nghĩa |
|---|---|
| `id` | PK |
| `task_id` | Task được giao |
| `project_id` | Scope Project |
| `team_id` | Team được giao |
| `assigned_by_user_id` | Người giao, thường là Project Manager |
| `accepted_by_user_id` | Project Team Leader/team leader nhận |
| `status` | PENDING/ACCEPTED/IN_PROGRESS/COMPLETED/CANCELLED |
| `assigned_at` | Thời điểm giao cho Team |
| `accepted_at` | Thời điểm Team nhận |
| `completed_at` | Thời điểm Team hoàn thành responsibility |
| `released_at` | Thời điểm Team rời Task/Project |

Lợi ích:

- Biểu diễn ownership ở cấp Team trước khi phân công cá nhân.
- Cho biết Team nào phụ trách Task trong một Project.
- Giữ lifecycle Team Assignment riêng khỏi multi-person assignee.
- Hỗ trợ Team Leader phân công nhiều Project Team Member.
- Không làm thay đổi trigger/status của `task_assignees`.

Hạn chế:

- Tăng một quan hệ và thêm authorization/check.
- Cần backfill hoặc compatibility policy cho Task hiện có.
- Không cho phép task-team assignment đến Team chưa ACCEPTED trong Project.
- Không cho phép Task bên ngoài Project dùng quan hệ này.

Quy tắc FK/trigger đề xuất:

- `task_team_assignments(task_id,project_id)` trùng scope với Task.
- `task_team_assignments(project_id,team_id)` tham chiếu `project_teams`.
- Project Team assignment chỉ tồn tại khi Team active trong Project.
- `task_assignees.user_id` phải thuộc ít nhất một Team active được assign cho Task và Project.
- `task_assignees.assigned_by_user_id` không thay thế Project Team Leader/Team Leader; chỉ lưu provenance.
- Không xóa team assignment/history khi Task được archive; archive không đồng nghĩa released.

Không cần ghi Team assignment bằng JSON. Không thay `task_assignees` thành danh sách Team.

### Cơ chế Individual Assignee

- Task giao cho Team: individual assignee phải active trong `project_team_members(project_id,team_id,user_id)` của một Team đang có active `task_team_assignments`.
- Task giao trực tiếp: individual assignee không bắt buộc thuộc Team; chỉ yêu cầu active `project_memberships(project_id,user_id)`.
- Đề xuất thêm optional `task_assignees.team_id`.
  - `team_id IS NULL` biểu diễn direct assignment.
  - `team_id NOT NULL` biểu diễn Team assignment.
- Nếu `team_id NOT NULL`, kiểm tra active Task Team Assignment và Project Team Member.
- Nếu `team_id IS NULL`, chỉ kiểm tra Project Membership.
- Giữ existing multi-assignee, status và `unassigned_at`.
- Không phá validation cho Personal Task; rule Team/Project chỉ áp dụng Task Project.

## Chính sách kết thúc membership và assignment đã chốt

### Team rời Project

- Set `project_teams.left_at`.
- Set `left_at` cho active `project_team_members` của Team trong Project.
- Set `released_at` và chuyển active `task_team_assignments` sang `CANCELLED` nếu responsibility kết thúc.
- End active `task_assignees.unassigned_at`; giữ assignment history.
- Không revoke Project Membership nếu user vẫn được cấp quyền Project độc lập.
- Chỉ Project Manager hoặc service được authorization thực hiện cascade.

### Thành viên rời Team

- Set `group_memberships.left_at`.
- Set `left_at` trên active `project_team_members` tương ứng.
- Nếu là Project Team Leader, clear hoặc thay reference trong cùng transaction.
- End active `task_assignees`.
- Giữ Team Assignment active nếu Team vẫn phụ trách; yêu cầu Project Team Leader phân công replacement.
- Không revoke Project Membership độc lập trừ policy Project riêng.

### Thành viên rời Project

- Set `project_memberships.left_at`.
- Set `left_at` trên mọi active `project_team_members(project_id,user_id)`.
- End active `task_assignees` và individual assignment history.
- Clear Project Team Leader nếu người rời giữ vai trò đó.
- Cancel/reassign Team Responsibility cần thiết theo Project Manager/Project Team Leader authorization.

### Project Team Leader rời Project Team

- Clear hoặc thay `project_team_leader_user_id` trong cùng transaction.
- Replacement phải là active Project Team Member và active Project Member.
- Chỉ Project Manager hoặc designated Project Manager service được thay leader.
- Không để reference trỏ đến thành viên không còn active.
- Ghi Activity Log cho removal/reassignment.

### Nguyên tắc bảo toàn

- Không hard-delete membership, Team Assignment, Individual Assignment hoặc lịch sử.
- Sử dụng `left_at`, `unassigned_at`, `released_at` và timestamps lifecycle.
- Task, Comment, Activity và Notification không bị xóa vì membership kết thúc.

## 14. Ràng buộc migration từ schema hiện tại

### Trạng thái triển khai 2026-11-20

Migration `20261120000100_team_project_participation.cjs` đã được tạo và áp dụng thành công trên PostgreSQL 18.6/database `taskflow`. Schema legacy không bị xóa hoặc đổi key. Các bảng và cột triển khai gồm:

- `project_access_memberships(project_id,user_id)`
- `project_team_invitations`
- `project_teams`
- `project_team_members`
- `task_team_assignments`
- `projects.project_manager_user_id`
- `task_assignees.team_id`
- `task_assignees.assignment_kind`

Kết quả live: 28 bảng nghiệp vụ, 19 migration; không phát sinh orphan/duplicate active, không xóa hoặc backfill `project_team_members`, không tạo `project_teams` suy diễn từ `projects.group_id`. Legacy snapshot khớp giữa source và clone.

Các Backend/Frontend workflow mới chưa được triển khai. Contract/rename/cutover cũng chưa thực hiện.

Schema cũ không thể biểu diễn đầy đủ nhiều Team Project Member:

- `project_memberships` hiện có PK `(group_id,project_id,user_id)`.
- Nó đang phụ thuộc `projects.group_id` và làm Project Membership cùng Team scope.
- Nó không cho phép Project có nhiều Team independent và không phân biệt Project access với Team participation.

Phương án expand/contract:

1. Giữ `project_memberships` hiện tại làm compatibility table.
2. Thêm `project_team_invitations`, `project_teams`, `project_team_members`, `task_team_assignments`.
3. Backfill `projects.group_id` thành `project_teams(team_id=group_id,status=ACCEPTED)`.
4. Không backfill toàn bộ Team Member thành Project Member.
5. Chỉ chuyển từng row `project_memberships` đang active sang Project Access mới sau quyết định migration policy.
6. Nếu legacy Project Membership cần Team attribution, tạo `project_team_members(project_id,legacy_team_id,user_id)` có bằng chứng membership.
7. Không tự động tạo Project Membership cho toàn bộ Team Members.
8. Mở rộng `project_memberships` sang `(project_id,user_id)` chỉ ở migration contract khi toàn bộ reader/writer đã chuyển sang access model mới.
9. Giữ old composite FK/triggers cho đến compatibility cutover.
10. Contract chỉ sau khi API, test, dashboard và notification không còn đọc model cũ.

Rollback an toàn:

- Mọi bảng mới là additive và có thể forward-fix.
- Không xóa hoặc rename bảng legacy trước approval.
- Không rollback bằng DROP table/database reset.
- Giữ backup và migration snapshot.
- Nếu cutover lỗi, giữ compatibility routes và legacy tables.
- Contract rollback sử dụng restore backup đã được kiểm tra hoặc forward migration bổ sung.

## 15. Kết luận rà soát

Các điểm đã đạt:

- Tách Project Access khỏi Team participation.
- Dùng PK `(project_id,team_id,user_id)` cho Project Team Member.
- Đã xác định Team Leader và Project Team Leader là hai role độc lập.
- `task_assignees` giữ được phân công nhiều người và lịch sử.
- Migration được đề xuất theo expand/contract.

Các điểm đã chốt trước triển khai:

- Legacy Project Membership được chuyển thành Project-wide access; không tạo Project Team Member tự động.
- Project Team Leader bắt buộc thuộc `project_team_members`.
- `task_team_assignments` dùng PENDING/ACCEPTED/IN_PROGRESS/COMPLETED/CANCELLED.
- Direct Project Member chỉ được tạo Task nếu Project role cho phép; không giao Task cho Team mặc định.
- Rời Team/Project kết thúc active membership và assignment nhưng bảo toàn history.

Đề xuất cuối cùng:

- Thêm `project_team_invitations`.
- Thêm `project_teams`.
- Thêm `project_team_members`.
- Thêm `task_team_assignments`.
- Giữ `task_assignees` làm source of truth cho cá nhân thực hiện.
- Giữ `project_memberships` compatibility trong expand; contract sang Project-wide access sau cutover.

## 16. Rollback

- Ưu tiên forward fix, không DROP hoặc DELETE dữ liệu.
- Expand migration phải là transaction hoặc additive.
- Có backup PostgreSQL custom-format và restore đã được kiểm tra.
- Backfill mới phải có reconciliation count và anomaly report.
- Không rollback bằng reset database.
- Nếu cutover thất bại, giữ compatibility routes và dữ liệu legacy.
- Chỉ contract sau backup và explicit approval.

## 17. Tài liệu liên quan

- [ERD đầy đủ](/e:/TaskFlow/docs/database/erd.md)
- [Database design](/e:/TaskFlow/docs/database/database-design.md)
- [Development status](/e:/TaskFlow/docs/database/development-status.md)
