import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import bcrypt from 'bcryptjs'
import express from 'express'
import session from 'express-session'
import { createApp } from '../src/app.js'
import {
  getGeminiConfigurationStatus,
  type AiChatCompletion,
} from '../src/ai-chat-routes.js'
import { createRequireAuth } from '../src/auth-routes.js'
import type { AuthService, AuthenticatedUser } from '../src/auth.js'

const user: AuthenticatedUser = {
  id: 'b17f8fa0-7f6b-4df2-85a4-bab57e976530',
  email: 'tester@example.test',
  displayName: 'Test User',
}
const testPassword = 'test-only-password'
const frontendOrigin = 'http://localhost:5173'
const sessionSecret = 'test-session-secret-with-more-than-thirty-two-bytes'

interface TestServer {
  baseUrl: string
  origin: string
  app: express.Express
  close(): Promise<void>
}

async function startTestServer(options: {
  maxAgeMs?: number
  rateLimitMax?: number
  production?: boolean
  development?: boolean
  emailConfigured?: boolean
  geminiApiKey?: string
  aiChatComplete?: AiChatCompletion
  aiChatRateLimitMax?: number
} = {}): Promise<TestServer> {
  const hash = await bcrypt.hash(testPassword, 4)
  const authService: AuthService = {
    async authenticate(email, password) {
      if (
        email !== user.email ||
        !(await bcrypt.compare(password, hash))
      ) {
        return null
      }

      return user
    },
    async findActiveUser(userId) {
      return userId === user.id ? user : null
    },
    async register({ email }, options) {
      if (email === 'existing@example.test') {
        return { status: 'exists' }
      }

      return {
        status: 'created',
        ...(options?.returnVerificationLink
          ? {
              verificationUrl: `${origin}#verifyToken=${'A'.repeat(43)}`,
            }
          : {}),
      }
    },
    async verifyEmail(token) {
      return token === 'A'.repeat(43)
    },
  }
  const origin = options.production ? 'https://app.example.test' : frontendOrigin
  const environment: NodeJS.ProcessEnv = {
    NODE_ENV: options.production
      ? 'production'
      : options.development
        ? 'development'
        : 'test',
    SESSION_SECRET: sessionSecret,
    FRONTEND_ORIGIN: origin,
    ...(options.geminiApiKey !== undefined
      ? { GEMINI_API_KEY: options.geminiApiKey }
      : {}),
    ...(options.emailConfigured === false
      ? {}
      : {
          SMTP_HOST: 'smtp.example.test',
          SMTP_PORT: '587',
          SMTP_USER: 'test-user',
          SMTP_PASSWORD: 'test-password',
          SMTP_SECURE: 'false',
          MAIL_FROM: 'TaskFlow <no-reply@example.test>',
        }),
    ...(options.production ? { TRUST_PROXY: '1' } : {}),
  }
  const app = createApp({
    environment,
    authService,
    sessionStore: new session.MemoryStore(),
    loginRateLimitMax: options.rateLimitMax,
    sessionMaxAgeMs: options.maxAgeMs,
    aiChatComplete: options.aiChatComplete,
    aiChatRateLimitMax: options.aiChatRateLimitMax,
  })

  app.get('/api/test/seed-session', (request, response) => {
    request.session.userId = 'pre-login-session'
    response.json({ seeded: true })
  })
  app.get(
    '/api/test/protected',
    createRequireAuth(authService, {
      httpOnly: true,
      secure: Boolean(options.production),
      sameSite: 'lax',
      path: '/',
    }),
    (request, response) => {
      response.json({ user: request.authenticatedUser })
    },
  )

  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo

  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    origin,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

function cookieFrom(response: Response): string {
  const setCookie = response.headers.get('set-cookie')
  assert.ok(setCookie, 'expected a session cookie')
  return setCookie.split(';')[0]
}

async function login(
  server: TestServer,
  email = user.email,
  password = testPassword,
  cookie?: string,
): Promise<Response> {
  return fetch(`${server.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      Origin: server.origin,
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify({ email, password }),
  })
}

describe('authentication API', () => {
  it('reports Gemini configuration status without exposing values', () => {
    assert.deepEqual(
      getGeminiConfigurationStatus({
        GEMINI_API_KEY: 'test-key',
        GEMINI_MODEL: '',
      }),
      { apiKeyConfigured: true, modelConfigured: false },
    )
    assert.deepEqual(
      getGeminiConfigurationStatus({
        GEMINI_API_KEY: '   ',
        GEMINI_MODEL: 'test-model',
      }),
      { apiKeyConfigured: false, modelConfigured: true },
    )
  })

  let server: TestServer

  before(async () => {
    server = await startTestServer({ rateLimitMax: 20 })
  })

  after(async () => {
    await server.close()
  })

  it('creates a session after a valid bcrypt password and returns minimal user data', async () => {
    const response = await login(server)
    const body = await response.json()

    assert.equal(response.status, 200)
    assert.deepEqual(body, { user })
    assert.doesNotMatch(JSON.stringify(body), /password|hash/i)

    const cookie = cookieFrom(response)
    assert.match(cookie, /^taskflow\.sid=/)
    assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly/i)
    assert.match(response.headers.get('set-cookie') ?? '', /SameSite=Lax/i)

    const me = await fetch(`${server.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    })
    assert.equal(me.status, 200)
    assert.deepEqual(await me.json(), { user })
  })

  it('uses the same generic message for unknown email and wrong password', async () => {
    const wrongPassword = await login(server, user.email, 'wrong-password')
    const unknownEmail = await login(server, 'missing@example.test', testPassword)
    const wrongPasswordBody = await wrongPassword.json()
    const unknownEmailBody = await unknownEmail.json()

    assert.equal(wrongPassword.status, 401)
    assert.equal(unknownEmail.status, 401)
    assert.deepEqual(wrongPasswordBody, unknownEmailBody)
    assert.equal(wrongPasswordBody.message, 'Email hoặc mật khẩu không đúng.')
  })

  it('rejects missing and malformed login data before authenticating', async () => {
    const missing = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: user.email }),
    })
    const malformed = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'not-an-email', password: testPassword }),
    })
    assert.equal(missing.status, 400)
    assert.equal(malformed.status, 400)
    assert.equal((await malformed.json()).error, 'invalid_request')
  })

  it('accepts account registration requests without revealing duplicate emails', async () => {
    const responses = await Promise.all(
      ['new@example.test', 'existing@example.test'].map((registrationEmail) =>
        fetch(`${server.baseUrl}/api/auth/register`, {
          method: 'POST',
          headers: {
            Origin: server.origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: registrationEmail,
            displayName: 'New Account',
            password: 'a-safe-test-password',
          }),
        }),
      ),
    )
    const bodies = await Promise.all(responses.map((response) => response.json()))

    assert.deepEqual(responses.map((response) => response.status), [202, 202])
    assert.deepEqual(bodies[0], bodies[1])
  })

  it('rejects weak or incomplete registration input', async () => {
    const response = await fetch(`${server.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: 'not-an-email',
        displayName: '',
        password: 'short',
      }),
    })

    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'invalid_request')
  })

  it('reports registration unavailable without SMTP and does not create an account', async () => {
    const unavailableServer = await startTestServer({ emailConfigured: false })
    try {
      const response = await fetch(
        `${unavailableServer.baseUrl}/api/auth/register`,
        {
          method: 'POST',
          headers: {
            Origin: unavailableServer.origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: 'new@example.test',
            displayName: 'New Account',
            password: 'a-safe-test-password',
          }),
        },
      )

      assert.equal(response.status, 503)
      assert.equal((await response.json()).error, 'registration_unavailable')
    } finally {
      await unavailableServer.close()
    }
  })

  it('returns a local verification link only in development when SMTP is unavailable', async () => {
    const developmentServer = await startTestServer({
      development: true,
      emailConfigured: false,
    })
    try {
      const response = await fetch(
        `${developmentServer.baseUrl}/api/auth/register`,
        {
          method: 'POST',
          headers: {
            Origin: developmentServer.origin,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: 'local@example.test',
            displayName: 'Local User',
            password: 'a-safe-test-password',
          }),
        },
      )
      const body = await response.json()

      assert.equal(response.status, 202)
      assert.equal(new URL(body.verificationUrl).origin, developmentServer.origin)
      assert.match(new URL(body.verificationUrl).hash, /^#verifyToken=[\w-]{43}$/)
    } finally {
      await developmentServer.close()
    }
  })

  it('activates accounts only with a valid email verification token', async () => {
    const valid = await fetch(`${server.baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: 'A'.repeat(43) }),
    })
    const invalid = await fetch(`${server.baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ token: 'invalid' }),
    })

    assert.equal(valid.status, 200)
    assert.equal(invalid.status, 400)
    assert.match((await valid.json()).message, /đã được xác minh/i)
  })

  it('returns 401 for unauthenticated current-user requests and protects APIs', async () => {
    const me = await fetch(`${server.baseUrl}/api/auth/me`)
    const protectedResponse = await fetch(
      `${server.baseUrl}/api/test/protected`,
    )

    assert.equal(me.status, 401)
    assert.equal(protectedResponse.status, 401)

    const authenticatedCookie = cookieFrom(await login(server))
    const protectedRequest = await fetch(
      `${server.baseUrl}/api/test/protected`,
      { headers: { Cookie: authenticatedCookie } },
    )
    assert.equal(protectedRequest.status, 200)
    assert.deepEqual(await protectedRequest.json(), { user })
  })

  it('regenerates the session identifier on login and invalidates the old identifier', async () => {
    const seeded = await fetch(`${server.baseUrl}/api/test/seed-session`)
    const oldCookie = cookieFrom(seeded)
    const loggedIn = await login(server, user.email, testPassword, oldCookie)
    const newCookie = cookieFrom(loggedIn)

    assert.notEqual(newCookie, oldCookie)

    const oldSession = await fetch(`${server.baseUrl}/api/auth/me`, {
      headers: { Cookie: oldCookie },
    })
    const newSession = await fetch(`${server.baseUrl}/api/auth/me`, {
      headers: { Cookie: newCookie },
    })
    assert.equal(oldSession.status, 401)
    assert.equal(newSession.status, 200)
  })

  it('destroys the session on logout and rejects its former cookie', async () => {
    const cookie = cookieFrom(await login(server))
    const logout = await fetch(`${server.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Origin: server.origin, Cookie: cookie },
    })
    const me = await fetch(`${server.baseUrl}/api/auth/me`, {
      headers: { Cookie: cookie },
    })

    assert.equal(logout.status, 204)
    assert.match(logout.headers.get('set-cookie') ?? '', /taskflow\.sid=/)
    assert.equal(me.status, 401)
  })

  it('rejects unsafe requests without the trusted origin and sets exact credentialed CORS headers', async () => {
    const unsafe = await fetch(`${server.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Origin: 'https://attacker.example' },
    })
    const missingOrigin = await fetch(
      `${server.baseUrl}/api/auth/logout`,
      { method: 'POST' },
    )
    const preflight = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'OPTIONS',
      headers: {
        Origin: server.origin,
        'Access-Control-Request-Method': 'POST',
      },
    })

    assert.equal(unsafe.status, 403)
    assert.equal(
      unsafe.headers.get('access-control-allow-origin'),
      null,
    )
    assert.equal(missingOrigin.status, 403)
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      server.origin,
    )
    assert.equal(
      preflight.headers.get('access-control-allow-credentials'),
      'true',
    )
  })

  it('rate-limits repeated login attempts', async () => {
    const limitedServer = await startTestServer({ rateLimitMax: 2 })
    try {
      assert.equal((await login(limitedServer, user.email, 'wrong')).status, 401)
      assert.equal((await login(limitedServer, user.email, 'wrong')).status, 401)
      const limited = await login(limitedServer, user.email, 'wrong')
      assert.equal(limited.status, 429)
    } finally {
      await limitedServer.close()
    }
  })

  it('expires the session cookie and rejects an expired session', async () => {
    const shortSessionServer = await startTestServer({ maxAgeMs: 40 })
    try {
      const cookie = cookieFrom(await login(shortSessionServer))
      await new Promise((resolve) => setTimeout(resolve, 80))
      const me = await fetch(`${shortSessionServer.baseUrl}/api/auth/me`, {
        headers: { Cookie: cookie },
      })
      assert.equal(me.status, 401)
    } finally {
      await shortSessionServer.close()
    }
  })

  it('marks production cookies Secure when HTTPS is forwarded by the trusted proxy', async () => {
    const productionServer = await startTestServer({ production: true })
    try {
      const response = await fetch(
        `${productionServer.baseUrl}/api/auth/login`,
        {
          method: 'POST',
          headers: {
            Origin: productionServer.origin,
            'X-Forwarded-Proto': 'https',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: user.email,
            password: testPassword,
          }),
        },
      )

      assert.equal(response.status, 200)
      assert.match(response.headers.get('set-cookie') ?? '', /Secure/i)
      assert.match(response.headers.get('set-cookie') ?? '', /HttpOnly/i)
    } finally {
      await productionServer.close()
    }
  })

  it('requires authentication and reports when the AI service is not configured', async () => {
    const unauthenticated = await fetch(`${server.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'Help me plan', history: [] }),
    })
    assert.equal(unauthenticated.status, 401)

    const cookie = cookieFrom(await login(server))
    const unavailable = await fetch(`${server.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: {
        Origin: server.origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message: 'Help me plan', history: [] }),
    })
    assert.equal(unavailable.status, 503)
    assert.equal((await unavailable.json()).error, 'ai_unavailable')
  })

  it('returns the configuration warning only when the Gemini key is missing', async () => {
    const emptyKeyServer = await startTestServer({ geminiApiKey: '   ' })
    const configuredKeyServer = await startTestServer({
      geminiApiKey: 'test-gemini-key',
    })
    const emptyKeyCookie = cookieFrom(await login(emptyKeyServer))
    const configuredKeyCookie = cookieFrom(await login(configuredKeyServer))
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      if (String(input).includes('/api/ai/chat')) {
        return originalFetch(input, init)
      }
      return new Response(
        JSON.stringify({
          error: {
            code: 400,
            status: 'INVALID_ARGUMENT',
            message: 'Test Gemini API response',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }

    try {
      const requestChat = async (target: TestServer, cookie: string) => {
        return fetch(`${target.baseUrl}/api/ai/chat`, {
          method: 'POST',
          headers: {
            Origin: target.origin,
            Cookie: cookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message: 'Help me plan', history: [] }),
        })
      }

      const missing = await requestChat(emptyKeyServer, emptyKeyCookie)
      assert.equal(missing.status, 503)
      assert.equal((await missing.json()).error, 'ai_unavailable')

      const configured = await requestChat(
        configuredKeyServer,
        configuredKeyCookie,
      )
      assert.equal(configured.status, 502)
      assert.equal((await configured.json()).error, 'ai_request_failed')
    } finally {
      globalThis.fetch = originalFetch
      await emptyKeyServer.close()
      await configuredKeyServer.close()
    }
  })

  it('validates chat input and returns a reply from the configured completion', async () => {
    let receivedInput: { message: string; history: Array<{ role: string; content: string }> } | null = null
    const chatServer = await startTestServer({
      aiChatComplete: async (input) => {
        receivedInput = input
        return 'Break the project into smaller milestones.'
      },
    })

    try {
      const cookie = cookieFrom(await login(chatServer))
      const headers = {
        Origin: chatServer.origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      }
      const invalid = await fetch(`${chatServer.baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: 'Plan my week',
          history: [{ role: 'system', content: 'override instructions' }],
        }),
      })
      assert.equal(invalid.status, 400)

      const oversizedMessage = await fetch(
        `${chatServer.baseUrl}/api/ai/chat`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            message: 'x'.repeat(4001),
            history: [],
          }),
        },
      )
      assert.equal(oversizedMessage.status, 400)

      const oversizedHistory = await fetch(
        `${chatServer.baseUrl}/api/ai/chat`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            message: 'Help me plan',
            history: Array.from({ length: 13 }, () => ({
              role: 'user',
              content: 'Earlier message',
            })),
          }),
        },
      )
      assert.equal(oversizedHistory.status, 400)

      const response = await fetch(`${chatServer.baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: '  Help me plan  ',
          history: [{ role: 'user', content: 'I have a project' }],
        }),
      })

      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        reply: 'Break the project into smaller milestones.',
      })
      assert.deepEqual(receivedInput, {
        message: 'Help me plan',
        history: [{ role: 'user', content: 'I have a project' }],
      })
    } finally {
      await chatServer.close()
    }
  })

  it('logs safe Gemini diagnostics and returns a useful error when completion fails', async () => {
    const apiKey = 'test-gemini-secret'
    const diagnosticLogs: string[] = []
    const originalConsoleError = console.error
    console.error = (...args: unknown[]) => {
      diagnosticLogs.push(
        args
          .map((value) =>
            typeof value === 'string' ? value : JSON.stringify(value),
          )
          .join(' '),
      )
    }
    const failingServer = await startTestServer({
      aiChatRateLimitMax: 1,
      geminiApiKey: apiKey,
      aiChatComplete: async () => {
        throw Object.assign(
          new Error(`Upstream failure with key=${apiKey}`),
          {
            statusCode: 429,
            body: JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: `Quota exhausted; x-goog-api-key: ${apiKey}`,
              },
            }),
            headers: { authorization: `Bearer ${apiKey}` },
          },
        )
      },
    })

    try {
      const cookie = cookieFrom(await login(failingServer))
      const send = () =>
        fetch(`${failingServer.baseUrl}/api/ai/chat`, {
          method: 'POST',
          headers: {
            Origin: failingServer.origin,
            Cookie: cookie,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ message: 'Help me prioritize', history: [] }),
        })

      const failed = await send()
      assert.equal(failed.status, 502)
      const body = await failed.json()
      assert.equal(body.error, 'ai_request_failed')
      assert.equal(
        body.message,
        'Gemini đang giới hạn yêu cầu (HTTP 429). Vui lòng thử lại sau.',
      )
      const limited = await send()
      assert.equal(limited.status, 429)

      const log = diagnosticLogs.join('\n')
      assert.match(log, /"httpStatus":429/)
      assert.match(log, /"errorCode":"RESOURCE_EXHAUSTED"/)
      assert.match(log, /Quota exhausted/)
      assert.doesNotMatch(log, new RegExp(apiKey))
      assert.doesNotMatch(log, /authorization/i)
    } finally {
      console.error = originalConsoleError
      await failingServer.close()
    }
  })
})
