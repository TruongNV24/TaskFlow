import connectPgSimple from 'connect-pg-simple'
import cors from 'cors'
import express from 'express'
import session from 'express-session'
import type { Store } from 'express-session'
import type { Pool } from 'pg'
import { createAuthRouter } from './auth-routes.js'
import { createAuthService, type AuthService } from './auth.js'
import {
  createAiChatRouter,
  type AiChatCompletion,
} from './ai-chat-routes.js'
import {
  checkDatabaseReadiness,
  getCurrentDatabaseName,
  getDatabasePool,
  isApprovedE2EDatabaseName,
} from './database.js'
import { createDashboardRouter } from './dashboard-routes.js'
import { createVerificationEmailSender } from './email.js'
import { createGroupRouter } from './group-routes.js'
import { createNotificationRouter } from './notification-routes.js'
import { createProjectRouter } from './project-routes.js'
import { createSettingsRouter } from './settings-routes.js'
import { createTaskRouter } from './task-routes.js'

const sessionCookieName = 'taskflow.sid'
const sessionMaxAgeMs = 8 * 60 * 60 * 1000

export interface AppOptions {
  environment?: NodeJS.ProcessEnv
  authService?: AuthService
  sessionStore?: Store
  pool?: Pool
  loginRateLimitMax?: number
  sessionMaxAgeMs?: number
  aiChatComplete?: AiChatCompletion
  aiChatRateLimitMax?: number
}

function getFrontendOrigin(environment: NodeJS.ProcessEnv): string {
  const configuredOrigin =
    environment.FRONTEND_ORIGIN ??
    (environment.NODE_ENV === 'production'
      ? undefined
      : 'http://localhost:5173')

  if (!configuredOrigin) {
    throw new Error('FRONTEND_ORIGIN must be configured.')
  }

  let url: URL
  try {
    url = new URL(configuredOrigin)
  } catch {
    throw new Error('FRONTEND_ORIGIN must be a valid origin URL.')
  }

  if (
    url.origin !== configuredOrigin ||
    (environment.NODE_ENV === 'production' && url.protocol !== 'https:')
  ) {
    throw new Error(
      'FRONTEND_ORIGIN must be an origin without a path and use HTTPS in production.',
    )
  }

  return configuredOrigin
}

function requireDatabasePool(pool: Pool | undefined): Pool {
  if (!pool) {
    throw new Error('A PostgreSQL connection pool is required.')
  }

  return pool
}

export function createApp(options: AppOptions = {}) {
  const environment = options.environment ?? process.env
  const sessionSecret = environment.SESSION_SECRET

  if (!sessionSecret || Buffer.byteLength(sessionSecret) < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 bytes.')
  }

  const frontendOrigin = getFrontendOrigin(environment)
  const production = environment.NODE_ENV === 'production'
  const developmentEmailMode = environment.DEV_EMAIL_MODE ?? 'link'

  if (
    developmentEmailMode !== 'link' &&
    developmentEmailMode !== 'disabled'
  ) {
    throw new Error('DEV_EMAIL_MODE must be either link or disabled.')
  }

  const frontendHostname = new URL(frontendOrigin).hostname
  const isLoopbackFrontend = [
    'localhost',
    '127.0.0.1',
    '[::1]',
  ].includes(frontendHostname)
  const returnVerificationLink =
    environment.NODE_ENV === 'development' &&
    developmentEmailMode === 'link' &&
    isLoopbackFrontend
  const email = createVerificationEmailSender(environment)
  const pool =
    options.pool ??
    (options.authService && options.sessionStore ? undefined : getDatabasePool())
  const e2eMode = environment.TASKFLOW_E2E_MODE === 'true'
  if (e2eMode && !pool) {
    throw new Error('E2E mode requires a PostgreSQL connection pool.')
  }
  const authService =
    options.authService ??
    createAuthService(requireDatabasePool(pool), email.sender, frontendOrigin)
  const PgSession = connectPgSimple(session)
  const store =
    options.sessionStore ??
    new PgSession({
      pool: requireDatabasePool(pool),
      schemaName: 'public',
      tableName: 'user_sessions',
      createTableIfMissing: false,
      pruneSessionInterval: 15 * 60,
    })
  const cookieOptions = {
    httpOnly: true,
    secure: production,
    sameSite: 'lax' as const,
    path: '/',
  }

  const app = express()
  if (environment.TRUST_PROXY) {
    const proxyHops = Number(environment.TRUST_PROXY)

    if (!Number.isInteger(proxyHops) || proxyHops < 1) {
      throw new Error('TRUST_PROXY must be a positive proxy hop count.')
    }

    app.set('trust proxy', proxyHops)
  }

  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, origin === frontendOrigin ? frontendOrigin : false)
      },
      credentials: true,
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type'],
    }),
  )
  app.use((request, response, next) => {
    const origin = request.get('Origin')
    const isSafeMethod = ['GET', 'HEAD', 'OPTIONS'].includes(request.method)

    if (
      !isSafeMethod &&
      (!origin || origin !== frontendOrigin)
    ) {
      response.status(403).json({
        error: 'untrusted_origin',
        message: 'Yêu cầu không được chấp nhận.',
      })
      return
    }

    next()
  })
  app.use(async (_request, response, next) => {
    if (!e2eMode) {
      next()
      return
    }

    try {
      const databaseName = await getCurrentDatabaseName(requireDatabasePool(pool))
      if (!isApprovedE2EDatabaseName(databaseName)) {
        response.status(503).json({
          error: 'e2e_database_guard',
          message: 'E2E request blocked because the approved test database is not connected.',
        })
        return
      }
      next()
    } catch {
      response.status(503).json({
        error: 'e2e_database_unverified',
        message: 'E2E request blocked because the connected database could not be verified.',
      })
    }
  })
  app.use(express.json({ limit: '16kb' }))
  app.use(
    session({
      name: sessionCookieName,
      secret: sessionSecret,
      store,
      resave: false,
      saveUninitialized: false,
      rolling: false,
      cookie: {
        ...cookieOptions,
        maxAge: options.sessionMaxAgeMs ?? sessionMaxAgeMs,
      },
    }),
  )

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok' })
  })

  app.get('/api/health/db', async (_request, response) => {
    try {
      if (!pool || !(await checkDatabaseReadiness(pool))) {
        response.status(503).json({ status: 'not_ready' })
        return
      }

      response.json({ status: 'ok', database: 'ready' })
    } catch {
      console.error(
        'Database readiness check failed. Verify PostgreSQL is running and DB_* settings are correct.',
      )
      response.status(503).json({ status: 'unavailable' })
    }
  })

  app.use(
    '/api/auth',
    createAuthRouter(
      authService,
      cookieOptions,
      options.loginRateLimitMax,
      {
        available: email.configured || returnVerificationLink,
        returnVerificationLink,
      },
    ),
  )

  app.use(
    '/api/ai',
    createAiChatRouter(authService, cookieOptions, {
      apiKey: environment.GEMINI_API_KEY,
      model: environment.GEMINI_MODEL,
      complete: options.aiChatComplete,
      rateLimitMax: options.aiChatRateLimitMax,
      pool,
    }),
  )

  if (pool) {
    app.use(
      '/api/dashboard',
      createDashboardRouter(pool, authService, cookieOptions),
    )
    app.use(
      '/api/projects',
      createProjectRouter(pool, authService, cookieOptions),
    )
    app.use(
      '/api/groups',
      createGroupRouter(pool, authService, cookieOptions, {
        frontendOrigin,
        emailConfigured: email.configured,
        sendInvitationEmail: email.invitationSender.send,
      }),
    )
    app.use(
      '/api/notifications',
      createNotificationRouter(pool, authService, cookieOptions),
    )
    app.use(
      '/api/settings',
      createSettingsRouter(pool, authService, cookieOptions),
    )
    app.use(
      '/api/tasks',
      createTaskRouter(pool, authService, cookieOptions),
    )
  }

  app.use(
    (
      error: unknown,
      _request: express.Request,
      response: express.Response,
      _next: express.NextFunction,
    ) => {
      if (error instanceof SyntaxError && 'body' in error) {
        response.status(400).json({
          error: 'invalid_json',
          message: 'Dữ liệu JSON không hợp lệ.',
        })
        return
      }

      if (
        error &&
        typeof error === 'object' &&
        'type' in error &&
        error.type === 'entity.too.large'
      ) {
        response.status(413).json({
          error: 'request_too_large',
          message: 'Dữ liệu gửi lên vượt quá giới hạn cho phép.',
        })
        return
      }

      const errorName = error instanceof Error ? error.name : 'UnknownError'
      const errorMessage = error instanceof Error ? error.message : String(error)
      console.error(`Unhandled API request error (${errorName}): ${errorMessage}`)
      response.status(500).json({
        error: 'internal_error',
        message: 'Đã xảy ra lỗi máy chủ. Vui lòng thử lại sau.',
      })
    },
  )

  return app
}
