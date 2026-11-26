# TaskFlow

TaskFlow is a task management application for personal and group work. The current phase provides PostgreSQL foundations, session-based login, account registration with email verification, and a personal task-management page. Password recovery and group-management UI are not implemented yet.

## Technology

- Frontend: React, TypeScript, Vite, and CSS.
- Backend: Node.js, Express, and TypeScript.
- Database: PostgreSQL, using `pg` and `node-pg-migrate`.

## Windows prerequisites

- Node.js LTS and npm.
- Git.
- PostgreSQL 14 or later installed locally. Install PostgreSQL 17 with WinGet (or use the official installer linked below):
- Visual Studio Code is optional.

Install PostgreSQL 17 with WinGet:

```powershell
winget install --id PostgreSQL.PostgreSQL.17 --exact --source winget --interactive
```

In the installer, include the PostgreSQL command-line tools and remember the password chosen for the local `postgres` account. If you prefer a different version or WinGet is unavailable, use the installer at [postgresql.org](https://www.postgresql.org/download/windows/).

Check the tools and PostgreSQL service in PowerShell:

```powershell
node --version
npm --version
git --version
Get-Service *postgres*
```

If the service is stopped, start the service name shown by `Get-Service` (the version suffix may differ):

```powershell
Start-Service postgresql-x64-17
```

If `psql` is not on `PATH`, add the installed command-line tools for this PowerShell session; replace `17` with the installed version:

```powershell
$env:Path += ";C:\Program Files\PostgreSQL\17\bin"
psql --version
```

## Create the local database

Run these commands in PowerShell. The database is created only if it does not already exist. `psql` may prompt for the local `postgres` account password.

```powershell
$databaseExists = psql -h localhost -p 5432 -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'taskflow'"
if ($LASTEXITCODE -ne 0) { throw "Could not connect to PostgreSQL. Check that the service is running and the postgres password is correct." }
if ([string]$databaseExists -ne "1") {
  createdb -h localhost -p 5432 -U postgres taskflow
  if ($LASTEXITCODE -ne 0) { throw "Could not create the taskflow database." }
}
```

## Install and configure

From the repository root (`E:\TaskFlow`), install backend and frontend dependencies and create the local backend environment file:

```powershell
cd E:\TaskFlow\backend
npm install
Copy-Item .env.example .env
notepad .env
```

Set `DB_HOST`, `DB_PORT`, `DB_NAME`, and `DB_USER` to the local values shown in `.env.example`; set `DB_PASSWORD` to the password for your local PostgreSQL account. Generate a unique session secret locally and set `SESSION_SECRET` to the generated value:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Keep `DB_SSL=false` for local PostgreSQL. `FRONTEND_ORIGIN` must exactly match the browser origin (the default Vite origin is `http://localhost:5173`). Leave `TRUST_PROXY` empty for local development; in production, set it only to the verified proxy hop count when the API is behind a trusted TLS-terminating proxy. The real `backend\.env` is ignored by Git; never commit passwords, session secrets, or connection credentials.

Then install frontend dependencies:

```powershell
cd E:\TaskFlow\frontend
npm install
```

## Run database migrations

After PostgreSQL is running, the `taskflow` database exists, and `backend\.env` has been configured, run:

```powershell
cd E:\TaskFlow\backend
npm run migrate
```

`node-pg-migrate` records applied migrations in `pgmigrations`; running the command again is safe and applies only pending migrations. Migration `20261027000800_user_sessions` adds `user_sessions`, a dedicated PostgreSQL session store table with an expiry index; migration `20261030000100_task_start_tracking` adds the planned `start_date` and actual `started_at` fields. Expired sessions are pruned by the session store every 15 minutes. The initial migration creates users, groups, memberships, group-scoped projects, and personal or group-scoped tasks. Foreign keys use `RESTRICT` to prevent deleting users, groups, memberships, or projects that still have dependent data. Personal tasks have no group/project/assignee; group tasks require a group, and group creators and assignees must be members. The initial migration is intentionally irreversible to protect data. Do not manually edit the database schema.

## Start the backend and frontend

Open two PowerShell windows.

**Window 1 — backend:**

```powershell
cd E:\TaskFlow\backend
npm run dev
```

The API listens on `http://localhost:3000`.

**Window 2 — frontend:**

```powershell
cd E:\TaskFlow\frontend
npm run dev
```

Vite prints the frontend URL (usually `http://localhost:5173`) and proxies `/api` to the backend on port 3000. `/api/health` remains independent of database availability; authenticated features require PostgreSQL and the session migration.

## Verify service and database

In PowerShell:

```powershell
Invoke-RestMethod http://localhost:3000/api/health
Invoke-RestMethod http://localhost:3000/api/health/db
```

The first endpoint keeps its existing response, `{ "status": "ok" }`. The database endpoint returns `{ "status": "ok", "database": "ready" }` only when PostgreSQL is reachable and the required schema tables, including `user_sessions`, exist. It returns HTTP 503 with a generic status if the connection or schema is not ready; credentials and internal database errors are not returned.

The frontend development proxy can also be checked with:

```powershell
Invoke-RestMethod http://localhost:5173/api/health
Invoke-RestMethod http://localhost:5173/api/health/db
```

## Login API

- `POST /api/auth/login` verifies an active account with a bcrypt password hash and starts a server-side session.
- `POST /api/auth/logout` destroys the current server session and clears its cookie.
- `GET /api/auth/me` returns the current user's ID, email, and display name, or HTTP 401.

The browser receives only an `HttpOnly`, `SameSite=Lax` session cookie; the session ID is not stored in browser storage. The cookie is `Secure` in production. Unsafe requests require the exact configured `FRONTEND_ORIGIN`, and CORS allows credentials only for that origin. Keep the frontend and API on the same site in deployments using `SameSite=Lax`. The login endpoint is rate-limited per client IP in each backend process; use a shared rate-limit store before deploying multiple API instances.

The existing local database initially has no user accounts. Registration and email verification are implemented, but no default account or password is created.

## TaskFlow AI Assistant

The signed-in workspace includes a floating AI assistant for task management, project planning, task breakdown, prioritization, and report writing in Vietnamese or English. It answers from the conversation only; it cannot access or change TaskFlow tasks, projects, or databases. Conversation history stays in the browser's memory and is cleared when the page is reloaded.

Configure these values in `backend\.env` to enable responses:

- `GEMINI_API_KEY`: API key for the Gemini Developer API. Keep this value only on the backend; it is never sent to the frontend.
- `GEMINI_MODEL`: Gemini model name. Defaults to `gemini-3.5-flash-lite` if omitted.

`POST /api/ai/chat` accepts `{ "message": "...", "history": [] }` and returns `{ "reply": "..." }`. It requires an active TaskFlow session and is rate-limited per client IP in each backend process. Requests with invalid or oversized message/history input are rejected. No database or task mutations are performed.

## Personal task page

After signing in, the home page shows **Công việc của tôi**. It supports creating, editing, starting, completing/reopening, and archiving personal tasks, with server-side search, status/priority filters, due-date views, sorting, pagination, and counts. Personal task queries are scoped to the current session owner and exclude group tasks; the API does not accept a client-supplied owner ID. The today view uses the browser's local timezone. Archiving sets `archived_at` and preserves related task history. Planned `start_date` is a date-only value, while `started_at` records the actual start time; `due_at` remains the existing completion deadline. Starting a task records `started_at`, completing records `completed_at`, and reopening preserves the previous completion timestamp.

Authenticated task endpoints:

- `GET /api/tasks` lists personal tasks. Query options: `view` (`all`, `today`, `upcoming`, `overdue`, `completed`), `status`, `priority`, `search`, `sort` (`due`, `priority`, `created`), `page`, and `pageSize` (maximum 50). The today view also requires ISO `dayStart` and `dayEnd` values.
- `GET /api/tasks/:taskId` reads one personal task.
- `POST /api/tasks` creates a personal task from `title`, optional `description`, `status`, `priority`, `startDate` (`YYYY-MM-DD`), and `dueAt`.
- `PATCH /api/tasks/:taskId` updates those task fields, including direct status transitions (`todo`, `in_progress`, `done`).
- `DELETE /api/tasks/:taskId` archives the task rather than physically deleting it.

The endpoints use the existing session authentication and PostgreSQL schema. Apply migrations after updating the code to add `start_date` and `started_at`:

```powershell
cd E:\TaskFlow\backend
npm run migrate
```

## Create an account and verify email

The login card also provides account registration. `POST /api/auth/register` accepts `displayName`, `email`, and a password of 12 or more characters (up to bcrypt's 72-byte limit). It creates the user as `pending_verification`, creates default `user_settings`, and sends a 24-hour verification link. Email verification activates the account; only then can it log in. `POST /api/auth/verify-email` consumes the single-use token. Repeated registration requests get the same generic response whether or not an email is already registered.

For local development, registration works without SMTP by returning a verification link in the form response. This development-only behavior is enabled by `DEV_EMAIL_MODE=link` (the default) and is restricted to a loopback frontend origin; the link is not returned in production. Set `DEV_EMAIL_MODE=disabled` to turn off this local shortcut. For Internet deployments, configure SMTP delivery in `backend\.env`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_SECURE`, and `MAIL_FROM` must all be set. `SMTP_SECURE=true` uses direct TLS; set it to `false` for SMTP submission with required STARTTLS. Use credentials for a mail provider or development SMTP capture service. If SMTP is not configured outside local development, registration responds that it is unavailable. Verification tokens are random and only their SHA-256 hashes are stored in PostgreSQL. The verification token is placed in the URL fragment so it is not sent in normal HTTP requests or referrer headers.

The `backend\.env.example` includes the required variable names: `SESSION_SECRET`, `FRONTEND_ORIGIN`, `TRUST_PROXY`, `NODE_ENV`, `DEV_EMAIL_MODE`, `GEMINI_API_KEY`, `GEMINI_MODEL`, the existing `PORT` / `DB_*` settings, and SMTP settings. Never include secret values in logs or source control.

## Tests and builds

```powershell
cd E:\TaskFlow\backend
npm test
npm run typecheck
npm run build

cd E:\TaskFlow\frontend
npm run build
npm run lint
```

## Troubleshooting

- **Connection refused / timeout:** confirm the PostgreSQL Windows service is running (`Get-Service *postgres*`), the host and port are correct (`localhost:5432` by default), and local firewall settings allow the connection.
- **Password authentication failed:** verify `DB_USER` and `DB_PASSWORD` in `backend\.env`; do not put the password on the command line or in source control.
- **Database does not exist:** create `taskflow` using the commands above, then run `npm run migrate`.
- **Database endpoint returns `not_ready`:** apply pending migrations with `npm run migrate`, then retry.
- **Database endpoint returns `unavailable`:** check the service, credentials, and `DB_*` settings. The endpoint intentionally does not expose internal errors.
- **`psql` or `createdb` is not recognized:** add the installed PostgreSQL `bin` directory to the current PowerShell `PATH` as shown above.

For future production deployments, TaskFlow is expected to use Azure Database for PostgreSQL Flexible Server. Production connection settings will be supplied through environment variables, with `DB_SSL=true` to require certificate-verified TLS; this phase creates no Azure resources and requires no Azure subscription.

## Repository structure

```text
TaskFlow/
├── backend/
│   ├── migrations/          # Versioned PostgreSQL schema migrations
│   ├── src/                 # Express API and PostgreSQL connection module
│   ├── test/                # Database configuration tests
│   ├── .env.example         # Non-secret local settings template
│   └── migrate.config.mjs   # Migration connection configuration
├── frontend/
│   ├── src/                 # React UI and API calls
│   └── vite.config.ts       # Local API proxy
├── .gitignore
└── README.md
```
