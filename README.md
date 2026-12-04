# TaskFlow – Task Management System

A web-based task management application designed to help individuals organize personal tasks and support team-based project management.

## 1. About The Project

**TaskFlow** is a task management web application developed to improve the way users organize, manage, and track their daily work.

The project focuses on providing a centralized workspace where users can manage personal tasks, monitor task progress, and access task-related information.

The system is developed using a modern web technology stack with React, TypeScript, Node.js, Express, and PostgreSQL.

### Project Objectives

- Provide a convenient platform for personal task management.
- Support user registration, authentication, and email verification.
- Help users organize and track their tasks.
- Provide an AI-powered assistant for task planning and productivity support.
- Establish a foundation for group and project management.

## 2. Technologies Used

### Frontend
- React
- TypeScript
- Vite
- CSS

### Backend
- Node.js
- Express.js
- TypeScript

### Database
- PostgreSQL
- node-postgres (`pg`)
- node-pg-migrate

### Development Tools
- Visual Studio Code
- Git
- GitHub
- npm

## 3. Main Features

### 3.1. User Authentication
- User registration.
- User login and logout.
- Email verification.
- Session-based authentication.
- Secure password hashing using bcrypt.

### 3.2. Personal Task Management
- Create and edit personal tasks.
- Start and track task progress.
- Complete and reopen tasks.
- Archive tasks.
- Search and filter tasks.
- Filter by status and priority.
- View tasks by due date.
- Sort and paginate task lists.

### 3.3. AI Assistant
- AI-powered task management assistance.
- Support for task planning and task breakdown.
- Task prioritization suggestions.
- Assistance with writing reports.
- Vietnamese and English conversations.

The AI assistant uses the Gemini API and operates independently of the application's task database.

### 3.4. Database Management
- PostgreSQL database integration.
- Database schema migrations.
- User and session data management.
- Personal task data management.
- Database connection and health checks.

**Note:** The repository documentation describes group and project management as part of the database foundation and planned development scope. The corresponding UI and features should be updated here as they are completed.

## 4. My Role & Contributions

**Role: Frontend Developer – UI Development**

As a member of the development team, I participated in developing the frontend interface of TaskFlow.

My contributions focused on:

- Working on the user interface of the application.
- Developing and modifying frontend interface components.
- Working on page layouts and visual presentation.
- Improving the consistency and usability of the interface.
- Collaborating with team members during the development process.

## 5. System Architecture

TaskFlow follows a client-server architecture consisting of three main components:

### Frontend
Built with React and TypeScript, providing the user interface and communicating with the backend through REST API requests.

### Backend
Built with Node.js, Express, and TypeScript, handling authentication, business logic, API requests, and database operations.

### Database
PostgreSQL is used to store user information, sessions, and task-related data.

```text
                USER
                  |
                  v
          FRONTEND (React)
                  |
               REST API
                  |
                  v
          BACKEND (Express)
                  |
                  v
           DATABASE
           (PostgreSQL)

          AI Assistant
                  |
             Gemini API
```

## 6. Repository Structure

```text
TaskFlow/
├── backend/
│   ├── migrations/
│   ├── src/
│   ├── test/
│   ├── .env.example
│   └── migrate.config.mjs
│
├── frontend/
│   ├── src/
│   └── vite.config.ts
│
├── .github/
├── docs/
├── .gitignore
└── README.md
```

## 7. Installation & Setup

### 7.1. Prerequisites

Make sure the following tools are installed:

- Node.js LTS and npm.
- Git.
- PostgreSQL 14 or later.
- Visual Studio Code (optional).

### 7.2. Clone the Repository

```bash
git clone https://github.com/TruongNV24/TaskFlow.git
cd TaskFlow
```

### 7.3. Create the Database

Install and start PostgreSQL.

Create a database named `taskflow` using PostgreSQL or the following PowerShell commands:

```powershell
$databaseExists = psql -h localhost -p 5432 -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'taskflow'"

if ($LASTEXITCODE -ne 0) {
    throw "Could not connect to PostgreSQL."
}

if ([string]$databaseExists -ne "1") {
    createdb -h localhost -p 5432 -U postgres taskflow
}
```

### 7.4. Configure the Backend

Open a terminal:

```bash
cd backend
npm install
```

Create the environment configuration file:

```powershell
Copy-Item .env.example .env
```

Open `.env` and configure the following values:

- `DB_HOST`
- `DB_PORT`
- `DB_NAME`
- `DB_USER`
- `DB_PASSWORD`
- `SESSION_SECRET`
- `FRONTEND_ORIGIN`
- `GEMINI_API_KEY`
- `GEMINI_MODEL`

Use your own local PostgreSQL credentials.

Generate a secure session secret:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Keep `.env` private. Never commit database passwords, API keys, or session secrets to GitHub.

### 7.5. Configure the Frontend

Open another terminal:

```bash
cd frontend
npm install
```

## 8. Database Migration

After configuring PostgreSQL and the backend environment, run:

```bash
cd backend
npm run migrate
```

This command applies pending database migrations.

The project uses `node-pg-migrate` to manage database schema changes.

## 9. Run The Application

Open two separate terminals.

**Terminal 1 – Start Backend**

```bash
cd backend
npm run dev
```

The backend API runs at:

`http://localhost:3000`

**Terminal 2 – Start Frontend**

```bash
cd frontend
npm run dev
```

The frontend usually runs at:

`http://localhost:5173`

Open the frontend URL in your browser to access TaskFlow.

## 10. API Overview

### Authentication API

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/register` | Register an account |
| POST | `/api/auth/login` | Log in |
| POST | `/api/auth/logout` | Log out |
| GET | `/api/auth/me` | Get current user |
| POST | `/api/auth/verify-email` | Verify email |

### Task Management API

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/tasks` | Get personal tasks |
| GET | `/api/tasks/:taskId` | Get task details |
| POST | `/api/tasks` | Create a task |
| PATCH | `/api/tasks/:taskId` | Update a task |
| DELETE | `/api/tasks/:taskId` | Archive a task |

### Health Check API

| Method | Endpoint | Description |
|---|---|---|
| GET | `/api/health` | Check backend status |
| GET | `/api/health/db` | Check database connection |

## 11. Testing & Build

### Backend

```bash
cd backend
npm test
npm run typecheck
npm run build
```

### Frontend

```bash
cd frontend
npm run build
npm run lint
```

## 12. Security & Configuration Notes

- Passwords are stored using bcrypt hashing.
- Authentication uses server-side sessions.
- Session data is stored in PostgreSQL.
- Session cookies use HttpOnly and SameSite protections.
- API requests are restricted by configured frontend origin.
- Environment variables are used for sensitive configuration.
- Gemini API credentials are kept on the backend.

Never upload `.env` files or other sensitive credentials to the repository.

## 13. Future Improvements

Potential areas for further development include:

- Expanding group and project management features.
- Improving the user interface and user experience.
- Enhancing task collaboration.
- Adding more task management and reporting capabilities.
- Improving automated testing and deployment.

## 14. Project Information

**Project Name:** TaskFlow

**Project Type:** Web Application / Team Project

**My Role:** Frontend Developer – UI Development

**Frontend:** React, TypeScript, Vite

**Backend:** Node.js, Express, TypeScript

**Database:** PostgreSQL

**Repository:** https://github.com/TruongNV24/TaskFlow

---

*Developed as a collaborative software engineering project.*
