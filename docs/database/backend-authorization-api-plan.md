# TaskFlow Backend Authorization and API Plan

## 1. Muc tieu va pham vi

Tai lieu nay ra soat Backend hien tai va lap ke hoach trien khai nghiep vu Team tham gia Project theo migration:

- `20261120000100_team_project_participation.cjs`
- Schema PostgreSQL live PostgreSQL 18.6
- Khong thay doi code, API, migration hoac Database trong phan tich nay

Khong co Organization/Department. `groups` tiep tuc la Team tren API va giao dien. API `/api/groups/**` va `/groups/...` phai giu tuong thich.

## 2. Hien trang Backend

### 2.1 Cau truc

Backend la Express:

- Session dua tren `express-session` va `user_sessions`.
- `createRequireAuth()` doc `request.session.userId`, goi `AuthService.findActiveUser()` va chi cho active, undeleted user.
- Moi router nghiep vu dung middleware authentication toan router.
- Khong co centralized RBAC/authorization middleware; quyen duoc kiem tra truc tiep trong route bang SQL va helper.
- Dang ky router:
  - `/api/auth`
  - `/api/dashboard`
  - `/api/groups`
  - `/api/notifications`
  - `/api/tasks`
- Loi JSON va Origin/CORS duoc xu ly tap trung.

### 2.2 Project va Team authorization hien tai

Team:

- `getGroupMembership()` truy van `group_memberships` voi `left_at IS NULL`.
- Role legacy la `owner/admin/member`.
- Nhieu route Team quan ly cap nhat role Owner/Admin/Member truc tiep.
- Route Project/Task thuong chi cho Team Owner/Admin hoac Project Admin.

Project:

- `getProjectAccess()` hien truy van legacy `project_memberships`.
- Dieu kien co the phu thuoc vao:
  - `pm.project_id`
  - `pm.group_id`
  - `pm.user_id`
  - `pm.left_at IS NULL`
  - `projects.archived_at IS NULL`
- `project_memberships` van co PK `(group_id,project_id,user_id)` va FK:
  - `(project_id,group_id)` toi `projects(id,group_id)`
  - `(group_id,user_id)` toi `group_memberships(group_id,user_id)`
- Backend hien lay Project role va nham Project scope bang `group_id`.

Lien he nay khong con du de phan biet Project-wide access va thanh vien nhieu Team trong Project.

### 2.3 Task Authorization hien tai

- Task personal duoc kiem soat boi `owner_user_id`.
- Task group duoc kiem soat boi `group_id`.
- Task Project duoc kiem soat bang:
  - Project scope
  - legacy `project_memberships`
  - Group role
- `canManageTaskAssignments(groupRole, projectRole)` cho phep:
  - Group Owner
  - Group Admin
  - Project Admin
- Thanh vien thuc hien vo danh sach assignee co the cap nhat status cua chinh minh.
- Bulk assignee API chi kiem tra:
  - Target la active Team/Group member
  - Target co legacy Project Membership neu Task co Project
- Backend chua co `project_team_members`, `task_team_assignments` va phan biet team/direct assignee.

### 2.4 Notification va Activity

- Notification chi roi vao recipient hien tai.
- Notification danh cho Task dung type `TASK_ASSIGNED`.
- Notification danh cho loi moi Group dung `GROUP_INVITATION`.
- Notification can read dung `recipient_user_id`.
- Activity Logs ghi task/member/project event theo scope.
- Migration moi chua co notification type rieng cho:
  - Team Project invitation
  - Team assignment
  - Project Team Leader change
  - Membership leave

## 3. Schema moi can Backend su dung

### 3.1 Project-wide access

Bang moi:

```text
project_access_memberships(
  project_id,
  user_id,
  role admin/member,
  joined_at,
  left_at
)
```

Primary key `(project_id,user_id)`. Migration da backfill 6 active access tu du lieu legacy va Manager; khong tao Project Team Member.

Bang legacy `project_memberships` van duoc giu de API cu khong bi break.

### 3.2 Team participation

```text
project_team_invitations(
  id, project_id, team_id, invited_by_user_id,
  responded_by_user_id, cancelled_by_user_id,
  status, expires_at, responded_at, cancelled_at
)

project_teams(
  project_id, team_id, accepted_invitation_id,
  responsibility, project_team_leader_user_id,
  joined_at, left_at
)

project_team_members(
  project_id, team_id, user_id,
  joined_at, left_at
)
```

Dieu kien quan trong:

- Chi accepted invitation moi tao/activate `project_teams`.
- Project Team Member phai dong thoi active:
  - `project_access_memberships`
  - `group_memberships`
  - `project_teams`
- Active Project Team Leader bat buoc la active `project_team_members`.
- Mot user co the la member cua nhieu Team trong cung Project.

### 3.3 Team Task Assignment

```text
task_team_assignments(
  id, task_id, project_id, team_id,
  assigned_by_user_id, accepted_by_user_id,
  cancelled_by_user_id,
  status,
  assigned_at, accepted_at, completed_at,
  cancelled_at, released_at
)
```

Status hop le:

- `PENDING`
- `ACCEPTED`
- `IN_PROGRESS`
- `COMPLETED`
- `CANCELLED`

`task_assignees` duoc mo rong:

- `team_id uuid NULL`
- `assignment_kind legacy/direct/team`
- `status`
- `unassigned_at`
- `completed_at`

Rules:

- `legacy`: giu trigger/authorization cu.
- `direct`: khong can Team; can active Project-wide access.
- `team`: can active Project Team Member va active Team Task Assignment.

Database trigger da kiem tra duoc scope va lifecycle; Backend van phai kiem tra authorization truoc khi viet du lieu de tranh 403/409/SQLSTATE khong co ngu canh.

## 4. Ma tran phan quyen

### 4.1 Cac vai tro

- Team Owner/Leader: quan ly Team, role va Team invitation.
- Team Admin: quan ly thanh vien va cong viec Team theo policy duoc chot.
- Team Member: la thanh vien Team, khong tu dong co Project access.
- Project Manager: quan ly toan bo Project, tao/giao Task cho Team.
- Project Member: active Project-wide access.
- Project Team Leader: nguoi dieu hanh mot Team cu the trong mot Project.
- Project Team Member: nguoi da duoc chon cho Team cu the trong Project.

### 4.2 Ma tran

| Hanh dong | Project Manager | Project Admin | Project Member | Team Owner/Leader | Team Admin | Team Member | Project Team Leader | Project Team Member |
|---|---|---|---|---|---|---|---|---|
| Tao Project | Yes | No neu khong la owner | No | No | No | No | No | No |
| Xem Project | Yes | Yes | Yes neu active access | Chi neu co Project access rieng | Chi neu co Project access rieng | Chi neu co Project access rieng | Yes trong Project | Yes trong Project |
| Quan ly Project access | Yes | Project role admin neu approved | No | No tu Team role | No tu Team role | No | No | No |
| Moi Team vao Project | Yes | No | No | No | No | No | No | No |
| Huy loi moi Team | Yes | No | No | No | No | No | No | No |
| Chap nhan/tu choi loi moi Team | No | No | No | Yes, active Team Owner | No | No | No | No |
| Quyet dinh member tham gia Project Team | No | No | No | Yes neu Team Leader duoc owner chon; hoac Project Team Leader neu duoc phan quyen | Theo policy | No | Yes cho Team minh | No |
| Them/xoa Project Team Member | No | No | No | Khong tu dong; chi duoc neu la Project Team Leader thay the hoac policy chot | Theo policy neu duoc chon | No | Yes trong Team cua minh | No |
| Boi nhiem Project Team Leader | Project Manager | No | No | No | No | No | No | Replacement phai duoc Manager hoac service co quyen |
| Tao Task trong Project | Yes | Yes | Theo Project role neu API cho | Khong chi vi Team role | Khong chi vi Team role | Khong chi vi Team role | Yes neu co Project role tao task; khong tu dong giao Team | No |
| Giao Task cho Team | Yes | No | No | No | No | No | No | No |
| Tiep nhan/reject Team responsibility | No | No | No | No neu khong la Project Team Leader | No | No | Yes trong Team cua minh | No |
| Bat dau/hoan thanh Team responsibility | No | No | No | No ngoai Project Team role | No | No | Yes trong Team cua minh | Yes neu policy cho bat dau phan viec |
| Phan cong cho Project Team Member | No | No | No | No ngoai Team Leader duoc Project Team role | No | No | Yes trong Team cua minh | No |
| Cap nhat task assignee status | Theo role task | Theo role task | Yes chi assignee cua minh neu duoc truy cap | Theo Team policy | Theo Team policy | Chi assignee cua minh neu duoc truy cap | Yes theo Task responsibility | Yes chi assignee cua minh |

Ghi chu:

- Team Leader ben ngoai Project khong duoc phep truy cap Project chi vi owner cua mot Team tham gia.
- Project Manager khong co nghia Project Team Leader.
- Project Team Leader khong phai owner cua Team ben ngoai.
- Team Admin khong tu dong la Project Team Leader.
- Project Member truc tiep khong tu dong thuoc Team nao.

## 5. Nen authorization service

Khong nen tiep tuc nhung route-large helper doc tren Project legacy.

Can xay:

- `authorization/project-access.ts`
- `authorization/team-access.ts`
- `authorization/task-access.ts`
- `authorization/team-task-access.ts`

Service nen cung cap:

```text
getProjectContext(projectId, userId)
getTeamContext(teamId, userId)
getProjectTeamContext(projectId, teamId, userId)
canManageTeam(teamId, userId)
canManageProjectAccess(projectId, userId)
canManageProjectTeam(projectId, teamId, userId)
canAssignTaskToTeam(projectId, taskId, teamId, userId)
canAcceptTeamTask(projectId, teamId, taskId, userId)
canAssignTeamTaskMember(projectId, teamId, taskId, userId)
canUpdateIndividualTaskAssignment(taskId, userId, actorUserId)
```

Moi service phai truy van state active bang `left_at IS NULL`, `archived_at IS NULL`, status va composite scope. Khong du vao `projects.group_id` hoac role Group/Admin de suy ra multi-Team participation.

Middleware nen co the load:

- `requireActiveUser`
- `requireProjectAccess`
- `requireProjectManager`
- `requireTeamLeadership`
- `requireProjectTeamLeadership`
- `requireProjectTeamMembership`

Khong nen dat all authorization vao middleware ma khong co project/team/task context vi moi business route can nhieu dieu kien atomic.

## 6. Resolver tuong thich expand/contract

Giai doan hien tai:

- Project-wide access: doc ca:
  - `project_access_memberships` truoc
  - fallback legacy `project_memberships` neu chua backfill/contract
- Project legacy route: giu:
  - `project_memberships(group_id,project_id,user_id)`
- Khong ghi moi vao `project_access_memberships` va legacy trong hai transaction tach biet neu backend duoc quyen contract.

Migration da tao trigger dong bo mot chieu:

- Legacy Project Membership sang Project-wide access.
- Project-wide access sang legacy membership neu con active Team/Group legacy scope.

Backend phai co mot function resolver de tranh logic khac nhau giua:

- Personal Project
- Legacy collaborative Project
- Multi-Team Project
- Direct Project Member

Contract chi duoc bat sau khi moi reader/writer/SQL test/FrontEnd da dung Project-wide access.

## 7. API de xuat

### 7.1 Loi moi Team vao Project

#### `POST /api/projects/:projectId/team-invitations`

Request:

```json
{ "teamId": "uuid", "expiresAt": "optional ISO timestamp" }
```

Response:

```json
{ "invitation": { "id": "uuid", "projectId": "uuid", "teamId": "uuid", "status": "PENDING" } }
```

Quyen:

- Project Manager active.

Dieu kien:

- Project active va khong archived.
- Team active.
- Khong co PENDING `(projectId,teamId)`.
- Team phai co active Team Membership/role.
- Khong co active `project_teams`.

Loi:

- `401 unauthorized`
- `403 forbidden`
- `404 project_not_found/team_not_found`
- `409 team_invitation_pending`
- `409 team_already_in_project`
- `422 invalid_expiry`

DB:

- Insert `project_team_invitations`.
- Tao notification moi cho Team Leader.
- Ghi activity log `project_team_invitation_created`.

### 7.2 Xem loi moi Team

#### `GET /api/projects/:projectId/team-invitations`

- Project Manager xem tat ca.
- Project Member chi xem invitation lien quan neu policy cho phep.
- Team Owner xem invitation nhan cho Team cua minh.

Khong tra token/secret.

### 7.3 Chap nhan/Tu choi loi moi

#### `POST /api/projects/:projectId/team-invitations/:invitationId/accept`

#### `POST /api/projects/:projectId/team-invitations/:invitationId/reject`

Quyen:

- Chi active Team Owner/Leader cua invitation Team.

Dieu kien:

- Invitation PENDING.
- Chua expired.
- Project va Team con active.
- Actor con active Group Owner.

Accept:

- Trigger `project_team_invitations` cap nhat status va chuyen sang `project_teams`.
- Khong tu dong tao Project Team Member.
- Khong tu dong cap Project-wide access cho Team Member.

Reject:

- Chi cap nhat PENDING sang REJECTED.
- Khong tao Project Team.

Loi:

- `403 team_leader_required`
- `409 invitation_not_pending`
- `410 invitation_expired`
- `404 invitation_not_found`

### 7.4 Huy loi moi

#### `POST /api/projects/:projectId/team-invitations/:invitationId/cancel`

Quyen:

- Project Manager hoac service cho phep.

Dieu kien:

- PENDING.
- Invitation thuoc dung Project.

DB:

- `CANCELLED`
- `cancelled_by_user_id`
- `cancelled_at`

### 7.5 Quan ly Project Team

#### `GET /api/projects/:projectId/teams`

Tra Team dang active va thong tin responsibility/leader.

Quyen:

- Project Manager
- Active Project Member
- Duoc chi han che theo policy xem Project Team

#### `PATCH /api/projects/:projectId/teams/:teamId`

Co the sua responsibility.

Quyen:

- Project Manager
- Project Team Leader cua Team do neu duoc policy chot

#### `POST /api/projects/:projectId/teams/:teamId/leave`

Quyen:

- Project Manager hoac Team Leader thay mat Team neu duoc chot.

DB:

- Set `project_teams.left_at`.
- Trigger ket thuc Project Team Members, Team Assignments active va Team Assignees.
- Giu task/team assignment history.
- Khong revoke Project-wide access doc lap.

### 7.6 Project Team Members

#### `GET /api/projects/:projectId/teams/:teamId/members`

Tra active va lich su neu co query `includeEnded`.

#### `POST /api/projects/:projectId/teams/:teamId/members`

Request:

```json
{ "userId": "uuid" }
```

Quyen:

- Project Team Leader cua Team trong Project.
- Team Owner/Leader co the duoc chot neu van la launcher.
- Project Manager co the xem/phan quyen theo policy; khong nen mac dinh.

Dieu kien:

- Team phai active trong Project.
- User active Team Member.
- User active Project-wide access.
- Khong duplicate active Project Team Member.

DB:

- Insert `project_team_members`.
- Khong insert legacy `project_memberships` neu user da la Team member nhung chua co Project access.

#### `DELETE /api/projects/:projectId/teams/:teamId/members/:userId`

Quyen:

- Project Team Leader cua Team do.
- Project Manager khi ket thuc thanh vien trong Project.

DB:

- Set `left_at`.
- Clearr Project Team Leader neu user la leader.
- End active Team assignees.
- Giu Team responsibility neu Team van active.

### 7.7 Project Team Leader

#### `PUT /api/projects/:projectId/teams/:teamId/leader`

Request:

```json
{ "userId": "uuid" }
```

Quyen:

- Project Manager.

Dieu kien:

- Target active `project_team_members`.
- Target active Project access.
- Chi mot leader active theo trigger.

DB:

- Update `project_teams.project_team_leader_user_id`.
- Ghi activity.
- Khong thay doi `group_memberships.role`.

### 7.8 Giao Task cho Team

#### `POST /api/projects/:projectId/tasks/:taskId/team-assignments`

Request:

```json
{ "teamId": "uuid" }
```

Quyen:

- Project Manager.

Dieu kien:

- Task thuoc dung Project va chua archived/cancelled.
- Team active `project_teams`.
- Team invitation da ACCEPTED.
- Khong co Team Assignment active PENDING/ACCEPTED/IN_PROGRESS cho cung Task/Team.

DB:

- Insert PENDING `task_team_assignments`.
- Khong tu dong insert `task_assignees`.
- Ghi notification cho Project Team Leader.

Response bat loi:

- `403 project_manager_required`
- `404 task_not_found/team_not_found`
- `409 team_assignment_already_active`
- `422 team_not_participating`
- `422 task_archived`

### 7.9 Project Team Leader accept/reject responsibility

#### `POST /api/projects/:projectId/team-task-assignments/:assignmentId/accept`

#### `POST /api/projects/:projectId/team-task-assignments/:assignmentId/reject`

Accept quyen:

- Project Team Leader cua dung Team/Project.

Dieu kien:

- Assignment PENDING.
- Team active.
- Task chua archive/cancel.

DB:

- PENDING -> ACCEPTED.
- `accepted_by_user_id`
- `accepted_at`.

Reject:

- PENDING -> CANCELLED.
- Chỉ Project Manager hoac Project Team Leader duoc policy chot.
- Set `cancelled_by_user_id`, `cancelled_at`, `released_at`.

### 7.10 Project Team Leader phan cong ca nhan

#### `PUT /api/projects/:projectId/tasks/:taskId/team-assignees`

Request:

```json
{
  "teamId": "uuid",
  "assigneeUserIds": ["uuid"]
}
```

Quyen:

- Project Team Leader cua Team.
- Project Manager co the override neu duoc chot rieng.

Dieu kien:

- Assignment ACCEPTED hoac IN_PROGRESS.
- Moi target active `project_team_members`.
- Moi target active Project-wide access.
- Moi target active Team Membership.
- Khong cho user khong thuoc Team cua Task.
- Multi-assignee duoc giu.

DB:

- Ket thuc row hien hanh khong con trong danh sach bang `unassigned_at`.
- Insert row moi voi:
  - `assignment_kind='team'`
  - `team_id=<teamId>`
  - `status='assigned'`
- Ghi notification/activity cho assignee moi.

### 7.11 Direct assignee

Trong existing Task create/update APIs can them mode explicit:

```json
{ "assignmentKind": "direct", "assigneeUserIds": ["uuid"] }
```

Direct assignee:

- Can active Project-wide access neu Task thuoc Project.
- Khong can Team Membership.
- Khong can Project Team Member.
- Khong duoc Project Member duoc gia la project Team Member.

Team assignee:

- Can active Project Team Member.
- Can active Team Task Assignment.

Legacy API khong gui `assignmentKind`:

- Mapping la `legacy` trong migration-compatible period.
- Khong duoc tu dong convert thanh team assignment neu Task vua project Team responsibility.

### 7.12 Lifecycle responsibility

#### `PATCH /api/projects/:projectId/team-task-assignments/:assignmentId/status`

Quyen:

- Project Team Leader.
- Project Manager chi duoc CANCEL hoac override policy.

Allowed transition:

- PENDING -> ACCEPTED/CANCELLED
- ACCEPTED -> IN_PROGRESS/CANCELLED
- IN_PROGRESS -> COMPLETED/CANCELLED
- COMPLETED/CANCELLED la terminal

Archive/restore:

- Task archive: set `released_at` va giu status hien tai; khong tu dong set CANCELLED.
- Task restore: clear `released_at` neu Team/Project van active; giu status truoc archive.
- Task completed: khong ep tat ca Team Assignment thanh COMPLETED. Chi responsibility da hoan thanh moi completed.

Task status va `task_assignees.status` la ba state khac nhau:

- Task status
- Team responsibility status
- Individual assignee status

## 8. URL compatibility va contract

Giai doan expand phai giu:

- `GET/POST/PATCH/DELETE /api/groups/**`
- `/groups/...`
- Legacy project routes va response fields.

Khong doi hoac rename:

- `project_memberships`
- `projects.group_id`
- `tasks.assignee_user_id`

Co the giam:

- Thay helper `getProjectAccess()` de resolver Project-wide access moi bang legacy fallback.
- Them Team routes tao moi ben duoi `/api/projects`.
- Hoac mount Team routes duoi `/api/groups/:groupId/projects/:projectId/teams` neu muon group-compatible URL.

Khuyen nghi:

- Canonical API moi dung `/api/projects/...`.
- Group routes cu giam ve delegation noi dung can thiet.
- Khong tra Team Member auto cho Project tu route cu.

## 9. Thay doi service/controller/middleware

### 9.1 Middleware moi

- `createRequireAuth()` giu nguyen.
- Them `requireProjectAccess`.
- Them `requireProjectManager`.
- Them `requireTeamLeader`.
- Them `requireProjectTeamLeader`.
- Them `requireProjectTeamMember`.

Middleware chi thuc hien context check; khong thay the transaction boundary va lifecycle guard.

### 9.2 Authorization module

Tach service rieng:

- `projectAuthorizationService`
- `teamAuthorizationService`
- `projectTeamAuthorizationService`
- `taskTeamAuthorizationService`

Moi service su dung Pool va tra bool/typed context. Khong truy xuat authorization tu payload client.

### 9.3 Controllers/routes

- Group route: giu APIs cu; doi owner/admin checks sang service khi cu du lieu.
- Task route: split assignment:
  - direct
  - legacy
  - team
- Project route:
  - doc Project-wide access
  - khong suy ra Team participation tu `projects.group_id`
- Notification route:
  - bo sung target type/link cho Team invitation va Team assignment.
- Dashboard route:
  - Project list phai dung Project-wide access va khong mac dinh hien Project cho Team Member.
  - Team project task chi duoc hien neu assignee hoac co responsibility.

### 9.4 DB transaction

Moi workflow stateful nen dung transaction:

- Accept invitation -> create/reactivate Project Team.
- Leave Team/Project -> soft-end members va assignments.
- Replace leader -> old leader clear/new leader set cung transaction.
- Assign team member -> end/remove/add individual rows cung transaction.
- Cancel Team Assignment -> set status/timestamps va end assignees hien hanh.

Service nen lock rows bang `FOR UPDATE` khi transition va chuan bi cap nhat time.

## 10. Test va Security

### 10.1 Regression hien co

- 57 test Backend hien tai phai tiep tuc pass.
- Group create/owner lifecycle.
- Group invitation accept/decline/revoke.
- Project create/list/detail.
- Project member add/remove.
- Task personal/project/group.
- Multi-assignee existing.
- Task archive/restore.
- Notification read/stream.
- Dashboard scope.
- Origin/CORS/session.

### 10.2 Authorization test

Bat buoc:

- Team Member chua duoc chon khong truy cap Project.
- Direct Project Member khong thuoc Team van truy cap Project.
- Team Leader khong tu dong truy cap Project Team khong co Project-wide access.
- Project Team Leader khong quan ly Project Team khac.
- Project Team Leader khong quan ly Team o Project khac.
- Team Admin khong tu dong la Project Team Leader.
- Team Member khong duoc giao Task cho Team.
- Project Member khong duoc giao Task cho Team mac dinh.
- Direct Assignee khong can Team.
- Team Assignee can active Project Team Member va active Team Task Assignment.
- Roi Team xoa Project Team Member nhung giu Project access doc lap.
- Roi Project ket thuc Team membership va assignee lien quan.
- Leader roi Team/Project clear reference va yeu cau replacement.
- Archived Project/Team/Task chan write moi.
- An invitation cho Team khac khong duoc accept.
- Cancel invitation cua team khac tra 403/404.

### 10.3 IDOR test

Moi test thay ID:

- Project ID cua Project khac
- Team ID khong thuoc Project
- Invitation ID cua Team/Project khac
- Task ID cua Project khac
- Assignment ID cua Team khac
- Assignee ID khong thuoc Project Team
- Notification ID cua user khac

Moi query phai ket hop full scope:

- `(projectId,userId)`
- `(projectId,teamId,userId)`
- `(taskId,projectId,teamId)`

### 10.4 DB constraint test

- PENDING invitation unique moi Team/Project.
- Mot active Project Team chi co mot leader.
- Khong the insert Project Team Member neu Team leave hoac access leave.
- Khong the insert Team Assignee neu assignment khong active.
- Direct Assignee khong the team_id.
- Team Assignment status transition terminal.
- Archive/restore released_at behavior.
- Leave triggers khong hieu nham direct assignee voi Team assignee.

## 11. Loi va roid can quyet dinh truoc khi code

1. Team Leader:
   - He thong hien co dung `owner` la Team Leader.
   - Plan dung `owner` active cho accept Team invitation.

2. Team Admin:
   - Co the quan ly Team member nhung khong duoc accept Team invitation tu dong.
   - Can xac nhan policy Team Admin co duoc phan cong viec trong Project hay chi Team Member.

3. Project Member creation:
   - Project Member co duoc tao Task? Quy dinh da chot la co neu co Project role tuong ung; ma tran can Backend map explicit role `admin/member`.

4. Project Member direct task:
   - Direct member co the tao Task Project khong can Team responsibility.
   - Khong duoc giao Task cho Team.

5. Project Team Leader assignment:
   - Project Team Leader co duoc tu phan cong truc tiep hay can Team Leader outside Project duyet? Plan chon Project Team Leader la duy nhat actor Project Team responsibility.

6. Project access transition:
   - Khong contract bo legacy `project_memberships`.
   - Backend can co fallback resolver trong release dau tien de tranh thay doi API cu.

7. Notification schema:
   - `notifications` chua co FK cu the cho Project Team invitation/assignment.
   - Dung polymorphic `target_type/target_id` hoac them migration rieng sau; khong dung JSON thay the FK relation.

8. Activity:
   - `activity_logs.metadata` la jsonb; dung event type va target ID, khong log secret.

9. Leader replacement:
   - Chua co API chi dinh leader ngoai Project Manager.
   - Can policy API explicit; khong de fallback sang Team Owner de tranh le role.

## 12. Thu tu tri nen khong gián đoạn

## 13. Task Team Assignment da trien khai

API mới:

| Method | Endpoint | Mục đích |
|---|---|---|
| POST | `/api/groups/:groupId/projects/:projectId/tasks/:taskId/team-assignments` | Project Manager giao Task cho Team |
| GET | `/api/groups/:groupId/projects/:projectId/tasks/:taskId/team-assignments` | Xem responsibility của Task |
| GET | `/api/groups/:groupId/team-task-assignments` | Xem Assignment dành cho Team/Project Team Leader |
| POST | `/api/groups/:groupId/projects/:projectId/team-task-assignments/:assignmentId/accept` | Project Team Leader chấp nhận |
| POST | `/api/groups/:groupId/projects/:projectId/team-task-assignments/:assignmentId/reject` | Project Team Leader từ chối |
| PATCH | `/api/groups/:groupId/projects/:projectId/team-task-assignments/:assignmentId/status` | IN_PROGRESS/COMPLETED/CANCELLED |
| PUT | `/api/groups/:groupId/projects/:projectId/tasks/:taskId/team-assignees` | Phân công nhiều Project Team Member |

Authorization:

- Project Manager là người duy nhất giao Task cho Team.
- Chỉ Project Team Leader active của đúng `(project_id,team_id)` được accept/reject hoặc đổi responsibility.
- Project Manager có thể CANCEL responsibility.
- Team assignee chỉ được thêm khi active `project_team_members`, `project_access_memberships`, `group_memberships` và assignment đang ACCEPTED/IN_PROGRESS.
- Direct assignee dùng `assignment_kind='direct'`, `team_id=NULL` và active Project access.

Lifecycle được giữ độc lập:

- `task_team_assignments.status`
- `task_assignees.status`
- `tasks.status`

Database trigger hoàn thành:

- PENDING không tạo Task Assignee.
- ACCEPTED/IN_PROGRESS cho phép phân công Team Member.
- COMPLETED bị trigger chặn khi còn Team Assignee active chưa completed.
- CANCELLED kết thúc responsibility và có thể được Team rời Project trigger hủy.
- Direct Assignee không bị xóa bởi Team Assignment cancellation.

Notification và Activity:

- Giao Team tạo notification cho Project Team Leader và activity trùng request được chặn theo target ID.
- Accept/reject/status tạo activity append hoặc deduplicate theo event/target/status.
- Team assignee phân công tạo notification `TASK_TEAM_ASSIGNED` và activity `task_team_assignees_changed`.

## 14. Project Team lifecycle da trien khai

Da bo sung:

- Khi remove Project Team Member, neu target la Project Team Leader thi yeu cau `replacementUserId`.
- Replacement phai active Project Team Member, active Project access va active Team membership.
- Replacement duoc gan vao `project_teams.project_team_leader_user_id` truoc khi target membership ket thuc.
- Khi rời Team gốc, Backend kiem tra `project_teams.project_team_leader_user_id` va tu choi neu nguoi do dang lead mot Project Team; can thay replacement tren tung Project truoc.
- Khi rời Project, Backend kiem tra leader va yeu cau replacement trong Project Team truoc khi ket thuc legacy Project Membership.
- Ket thuc Project Team toan bo van cho phep clear leader vi day la exceptional lifecycle.
- Project Team Member va Team membership duoc soft-end bang `left_at`; Project access doc lap khong bi xoa.

Schema hien tai:

- `project_teams.project_team_leader_user_id` dam bao chi mot leader reference tren moi row Project Team.
- Khong co unique leader table rieng va khong can vi moi relation chi co mot cot leader.
- Trigger migration co the clear leader neu member left; Backend lifecycle nay dam bao khong de clear nham Leader active ngoai replacement hoac Team termination.

## 15. API Team-Project da trien khai

Backend da mo rong nhom route `/api/groups/**` de giu tuong thich voi API legacy:

| Method | Endpoint | Chuc nang |
|---|---|---|
| POST | `/api/groups/:groupId/projects/:projectId/team-invitations` | Project Manager moi Team |
| GET | `/api/groups/:groupId/projects/:projectId/team-invitations` | Project Manager xem trang thai loi moi da gui |
| GET | `/api/groups/:groupId/project-team-invitations` | Liet ke loi moi cua Team hien tai |
| GET | `/api/groups/:groupId/projects/:projectId/team-invitations/:invitationId` | Xem chi tiet loi moi |
| POST | `/api/groups/:groupId/projects/:projectId/team-invitations/:invitationId/accept` | Team Leader accept |
| POST | `/api/groups/:groupId/projects/:projectId/team-invitations/:invitationId/reject` | Team Leader reject |
| POST | `/api/groups/:groupId/projects/:projectId/team-invitations/:invitationId/cancel` | Project Manager cancel |
| GET | `/api/groups/:groupId/projects/:projectId/teams` | Liet ke Team dang tham gia |
| GET | `/api/groups/:groupId/projects/:projectId/teams/:teamId` | Chi tiet Project Team |
| GET | `/api/groups/:groupId/projects/:projectId/teams/:teamId/members` | Liet ke thanh vien Project Team |
| POST | `/api/groups/:groupId/projects/:projectId/teams/:teamId/members` | Them thanh vien Project Team |
| DELETE | `/api/groups/:groupId/projects/:projectId/teams/:teamId/members/:userId` | Ket thuc thanh vien Project Team |
| PUT | `/api/groups/:groupId/projects/:projectId/teams/:teamId/leader` | Boi nhiem Project Team Leader |
| POST | `/api/groups/:groupId/projects/:projectId/teams/:teamId/leave` | Ket thuc Project Team |

`GET /api/groups/:groupId/projects/:projectId` tra them `is_project_manager` de Frontend an/hien dung thao tac theo role Project Manager. Danh sach loi moi da gui chi danh cho Project Manager.

Moi mutation su dung transaction va re-check Database:

- Moi Team invitation PENDING duoc khoa va kiem tra duplicate.
- Accept tao `project_teams` thong qua trigger migration va khong tao `project_team_members`.
- Add member yeu cau active Team Membership va active `project_access_memberships`; khong cap quyen Project moi.
- Remove member dung soft-end `left_at`.
- Remove Project Team Leader can `replacementUserId` trong request body; khong cho deactivate leader neu khong thay the.
- End Team set `project_teams.left_at`; trigger migration ket thuc lifecycle lien quan va giu lich su.


Giai doan nen lam nhat, an toan:

1. Them authorization/context service doc schema moi.
2. Them resolver Project access legacy/new.
3. Them test cho 7 vai tro va IDOR truoc khi moi route.
4. Them API read-only:
   - `GET project teams`
   - `GET project team members`
   - `GET team invitations`
5. Them `POST team-invitation`, accept/reject/cancel.
6. Them `project_teams` reactivate va `project_team_members` add/remove.
7. Them Project Team Leader assign/replace.
8. Them Team Task Assignment PENDING/ACCEPTED.
9. Them direct/team assignee mode vao task API.
10. Them lifecycle cancel/archive/restore/leave.
11. Them notification/activity cho tung mutation.
12. Chay regression va security suite.
13. Sau 2+ release, contract legacy Project Membership va cutover reader/writer.

Khong contract hay xoa `project_memberships` truoc khi moi API cu da doc resolver va moi test pass.

