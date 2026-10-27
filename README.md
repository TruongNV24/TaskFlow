# TaskFlow

TaskFlow is a task management application for personal and group work. Phase 2 establishes the PostgreSQL database foundation; registration, authentication, task workflows, and group-management UI are not implemented yet.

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

Set `DB_HOST`, `DB_PORT`, `DB_NAME`, and `DB_USER` to the local values shown in `.env.example`; set `DB_PASSWORD` to the password for your local PostgreSQL account. Keep `DB_SSL=false` for local PostgreSQL. The real `backend\.env` is ignored by Git; never commit passwords or connection credentials.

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

`node-pg-migrate` records applied migrations in `pgmigrations`; running the command again is safe and applies only pending migrations. The initial migration creates users, groups, memberships, group-scoped projects, and personal or group-scoped tasks. Foreign keys use `RESTRICT` to prevent deleting users, groups, memberships, or projects that still have dependent data. Personal tasks have no group/project/assignee; group tasks require a group, and group creators and assignees must be members. The initial migration is intentionally irreversible to protect data. Do not manually edit the database schema.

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

Vite prints the frontend URL (usually `http://localhost:5173`) and proxies `/api` to the backend on port 3000. The existing frontend calls `/api/health`; that endpoint remains independent of database availability.

## Verify service and database

In PowerShell:

```powershell
Invoke-RestMethod http://localhost:3000/api/health
Invoke-RestMethod http://localhost:3000/api/health/db
```

The first endpoint keeps its existing response, `{ "status": "ok" }`. The database endpoint returns `{ "status": "ok", "database": "ready" }` only when PostgreSQL is reachable and all initial schema tables exist. It returns HTTP 503 with a generic status if the connection or schema is not ready; credentials and internal database errors are not returned.

The frontend development proxy can also be checked with:

```powershell
Invoke-RestMethod http://localhost:5173/api/health
Invoke-RestMethod http://localhost:5173/api/health/db
```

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
