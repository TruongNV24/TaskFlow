# TaskFlow ERD — Phương án B

ERD dưới đây biểu diễn schema PostgreSQL đã triển khai và xác minh ngày 2026-10-27: 21 bảng nghiệp vụ cùng bảng kỹ thuật `pgmigrations`. Các API/nghiệp vụ ứng dụng chưa được hàm ý là đã hoàn tất; xem [development-status.md](./development-status.md).

Các cột và quan hệ trên diagram là mô hình cốt lõi, không liệt kê hết timestamps, metadata và mọi index. Composite FK được chú thích ở mô tả cột và đặc tả.

<!-- mermaid-checked: every attribute is `<type> <name> [<key>] ["<description>"]` with at most one of PK/FK/UK, no \n in descriptions, no {} in descriptions, every relationship label is double-quoted -->
```mermaid
erDiagram
    users ||--o| user_settings : "has settings"
    users ||--o{ groups : "creates"
    users ||--o{ group_memberships : "joins"
    groups ||--o{ group_memberships : "has members"
    users ||--o{ group_invitations : "sends"
    groups ||--o{ group_invitations : "receives"
    group_invitations o|--o| notifications : "may notify"
    users o|--o{ projects : "owns personal projects"
    groups o|--o{ projects : "owns group projects"
    users ||--o{ project_memberships : "gets project access"
    projects ||--o{ project_memberships : "grants access"
    groups ||--o{ project_memberships : "scopes access"
    users ||--o{ tasks : "creates"
    users o|--o{ tasks : "owns personal tasks"
    groups o|--o{ tasks : "scopes group tasks"
    projects o|--o{ tasks : "contains"
    tasks ||--o{ task_assignees : "has assignees"
    users ||--o{ task_assignees : "is assigned"
    groups ||--o{ task_assignees : "scopes assignments"
    users o|--o{ labels : "owns personal labels"
    groups o|--o{ labels : "owns group labels"
    tasks ||--o{ task_labels : "has labels"
    labels ||--o{ task_labels : "labels tasks"
    tasks ||--o{ task_dependencies : "has dependency edges"
    tasks ||--o{ task_dependencies : "is dependency target"
    tasks ||--o{ task_checklists : "has checklists"
    task_checklists ||--o{ task_checklist_items : "contains items"
    tasks ||--o{ task_comments : "has comments"
    users ||--o{ task_comments : "writes"
    tasks ||--o{ attachments : "has attachments"
    task_comments o|--o{ attachments : "may reference"
    users ||--o{ attachments : "uploads"
    users o|--o{ activity_logs : "owns personal activity"
    groups o|--o{ activity_logs : "owns group activity"
    users o|--o{ activity_logs : "acts"
    users ||--o{ notifications : "receives"
    groups o|--o{ notifications : "provides context"
    users ||--o{ notification_preferences : "configures"
    users ||--o{ password_reset_tokens : "requests reset"
    users ||--o{ email_verification_tokens : "verifies email"

    users {
        uuid id PK
        text email UK
        text display_name
        text password_hash
        timestamptz email_verified_at
        text status
        timestamptz deleted_at
    }
    user_settings {
        uuid user_id PK "FK to users"
        text locale
        text timezone
        smallint week_start
        text theme
    }
    groups {
        uuid id PK
        text name
        uuid created_by_user_id FK
        timestamptz archived_at
    }
    group_memberships {
        uuid group_id PK "composite PK; FK to groups"
        uuid user_id PK "composite PK; FK to users"
        text role
        timestamptz joined_at
        timestamptz left_at
    }
    group_invitations {
        uuid id PK
        uuid group_id FK
        uuid invited_by_user_id FK
        text email
        text role
        bytes token_hash UK
        timestamptz expires_at
        timestamptz accepted_at
        timestamptz declined_at
        timestamptz revoked_at
    }
    projects {
        uuid id PK
        uuid owner_user_id FK
        uuid group_id FK
        uuid created_by_user_id FK
        text name
        timestamptz archived_at
    }
    project_memberships {
        uuid group_id PK "composite PK; FK to groups"
        uuid project_id PK "composite PK; FK to projects"
        uuid user_id PK "composite PK; FK to group members"
        text role
        timestamptz left_at
    }
    tasks {
        uuid id PK
        uuid owner_user_id FK
        uuid group_id FK
        uuid project_id FK
        uuid created_by_user_id FK
        text title
        text status
        text priority
        date start_date
        timestamptz started_at
        timestamptz due_at
        timestamptz completed_at
        timestamptz archived_at
    }
    task_assignees {
        uuid id PK
        uuid task_id FK
        uuid group_id FK
        uuid user_id FK
        uuid assigned_by_user_id FK
        timestamptz assigned_at
        timestamptz recorded_at
        timestamptz unassigned_at
    }
    labels {
        uuid id PK
        uuid owner_user_id FK
        uuid group_id FK
        text name
        text color
    }
    task_labels {
        uuid task_id PK "composite PK; FK to tasks"
        uuid label_id PK "composite PK; FK to labels"
        timestamptz created_at
    }
    task_dependencies {
        uuid task_id PK "composite PK; FK to tasks"
        uuid depends_on_task_id PK "composite PK; FK to tasks"
        timestamptz created_at
    }
    task_checklists {
        uuid id PK
        uuid task_id FK
        text title
        int position
    }
    task_checklist_items {
        uuid id PK
        uuid checklist_id FK
        text title
        int position
        boolean is_completed
        uuid completed_by_user_id FK
    }
    task_comments {
        uuid id PK
        uuid task_id FK
        uuid author_user_id FK
        text body
        timestamptz deleted_at
    }
    attachments {
        uuid id PK
        uuid task_id FK
        uuid comment_id FK
        uuid uploaded_by_user_id FK
        text storage_key UK
        text content_type
        bigint size_bytes
    }
    activity_logs {
        uuid id PK
        uuid scope_owner_user_id FK
        uuid group_id FK
        uuid actor_user_id FK
        text event_type
        text target_type
        uuid target_id
        jsonb metadata
        timestamptz created_at
    }
    notifications {
        uuid id PK
        uuid recipient_user_id FK
        uuid group_id FK
        text type
        text target_type
        uuid target_id
        jsonb payload
        timestamptz read_at
        timestamptz processed_at
        uuid invitation_id FK
    }
    notification_preferences {
        uuid user_id PK "composite PK; FK to users"
        text event_type PK "composite PK"
        text channel PK "composite PK"
        boolean enabled
    }
    password_reset_tokens {
        uuid id PK
        uuid user_id FK
        bytes token_hash UK
        timestamptz expires_at
        timestamptz consumed_at
    }
    email_verification_tokens {
        uuid id PK
        uuid user_id FK
        bytes token_hash UK
        text new_email
        timestamptz expires_at
        timestamptz consumed_at
    }
```

**Ghi chú đọc sơ đồ**

- `owner_user_id` và `group_id` ở project/task/label là hai scope loại trừ nhau; CHECK XOR đã triển khai ở project/task/label.
- Project membership và task assignee được ràng buộc với membership nhóm qua composite FK.
- Task-label, dependency cùng scope/không chu trình, active project membership/assignee, owner invariants và rời nhóm được bảo vệ bằng migration constraints/triggers. Các thao tác API vẫn phải kiểm tra authorization.
- `activity_logs.target_type/target_id` là tham chiếu polymorphic, không phải FK thật.
- ERD không hiển thị `pgmigrations`, vì đây là bảng kỹ thuật.
- `tasks.assignee_user_id` legacy vẫn còn trong `tasks` cho giai đoạn expand/contract; các ứng dụng chưa được xác minh đã cut over sang `task_assignees`.
