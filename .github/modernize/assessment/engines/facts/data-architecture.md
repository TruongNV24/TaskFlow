# Data Architecture & Persistence Layer

TaskFlow currently has 21 PostgreSQL business tables and one migration-history table in the verified local database. Persistence uses the `pg` connection pool and `node-pg-migrate`; no ORM entities or business repositories were found.

## Database Configuration

| Service/Module | DB Type | Profile | Driver | Connection | Migration Tool |
|---|---|---|---|---|---|
| Backend persistence | PostgreSQL 18, confirmed local | Local development | `pg` Node.js client | Environment variables loaded by dotenv; values intentionally omitted | node-pg-migrate |

No alternate database profile or seed data was found. The applied initial schema is `20261023000100_initial_schema`, followed by seven applied schema migrations. Verified schema details and implementation limits are in [database-design.md](../../../../../docs/database/database-design.md).

## Data Ownership per Service

| Service | Tables Owned | ORM Framework | Caching | Notes |
|---|---|---|---|---|
| Express backend | 21 business tables: `users`, `user_settings`, `groups`, `group_memberships`, `group_invitations`, `projects`, `project_memberships`, `tasks`, `task_assignees`, `labels`, `task_labels`, `task_dependencies`, `task_checklists`, `task_checklist_items`, `task_comments`, `attachments`, `activity_logs`, `notifications`, `notification_preferences`, `password_reset_tokens`, `email_verification_tokens`; migration metadata: `pgmigrations` | None identified; direct `pg` pool | None identified | Schema migrations applied locally; business handlers are not implied |
| React frontend | None | Not applicable | No data cache identified | Calls backend API; no direct database access |

## Entity Model

The deployed local database contains all 21 business tables plus `pgmigrations`. The ERD is documented in [erd.md](../../../../../docs/database/erd.md); the full field catalog, constraints, and indexes are in [database-design.md](../../../../../docs/database/database-design.md).

No ORM entity classes, repository interfaces, or transaction annotations were found. Database access is through `pg`; migrations are the schema source of truth.

The diagram shows the deployed local schema. Refer to the linked ERD for relationship and scope notes.

<!-- mermaid-checked: every attribute is `<type> <name> [<key>] ["<description>"]` with at most one of PK/FK/UK, no \n in descriptions, no {} in descriptions, every relationship label is double-quoted -->
```mermaid
erDiagram
    users ||--o| user_settings : "has settings"
    users ||--o{ groups : "creates"
    users ||--o{ group_memberships : "joins"
    groups ||--o{ group_memberships : "has members"
    users ||--o{ group_invitations : "sends"
    groups ||--o{ group_invitations : "receives"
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
        bytes token_hash UK
        timestamptz expires_at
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
        timestamptz due_at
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

## Key Repository Methods

| Service | Repository | Notable Methods | Purpose |
|---|---|---|---|
| Backend | No business repository found | None identified | Business persistence methods are not yet implemented |
| Backend | `checkDatabaseReadiness` in `backend/src/database.ts` | Queries table presence with `to_regclass` | Readiness check only; not a business repository |

## Caching Strategy

No application-level cache provider, TTL, or caching pattern was identified in the inspected source. The design does not propose a cache or precomputed dashboard table; dashboard queries should be measured before adding either.

## Data Ownership Boundaries

The local setup has one PostgreSQL database accessed by the backend. The frontend communicates through the backend and does not directly access PostgreSQL. The current code has no demonstrated cross-service database access, CQRS path, or repository aggregation methods. Group/project/task scopes are represented in the deployed schema; API-level authorization and CRUD handlers remain unimplemented. See [database-design.md](../../../../../docs/database/database-design.md).

### Data Classification & Sensitivity

| Entity | Sensitive Fields | Classification | Controls Identified |
|---|---|---|---|
| `users` | `email`, `display_name`, `password_hash` | PII and credential verifier | Password hash field exists; hash algorithm/policy, field-level encryption, masking, and authorization controls were not verified in inspected persistence code |
| `groups` | `name`, `description`, creator ID | User-linked business data | No field-level encryption or masking identified |
| `tasks` | title, description, due dates, owner/assignee IDs | User-linked business data | Backend authorization is planned; task CRUD and access controls are not implemented |
| `task_comments`, `attachments`, `activity_logs` | Comment content, filenames, storage references, actor IDs | Potential personal/business data | Tables are deployed; application authorization, upload controls, retention, and audit metadata allowlisting remain to be implemented |
| Payment card data | None identified | No PCI data identified | No payment data model found |
| Health records | None identified | No PHI data identified | No health data model found |

No explicit application-level encryption, masking, or field-level access controls were found in the inspected code. Database/platform encryption-at-rest configuration was not verified. Do not put credentials, reset tokens, or verification tokens in activity or notification payloads.
