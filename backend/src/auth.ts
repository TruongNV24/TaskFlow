import bcrypt from 'bcryptjs'
import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'

export interface AuthenticatedUser {
  id: string
  email: string
  displayName: string
}

interface UserRow {
  id: string
  email: string
  display_name: string
  password_hash: string
}

export interface AuthService {
  authenticate(email: string, password: string): Promise<AuthenticatedUser | null>
  findActiveUser(userId: string): Promise<AuthenticatedUser | null>
  register(
    input: RegistrationInput,
    options?: { returnVerificationLink?: boolean },
  ): Promise<RegistrationResult>
  verifyEmail(token: string): Promise<boolean>
}

export interface RegistrationResult {
  status: 'created' | 'exists'
  verificationUrl?: string
}

export interface RegistrationInput {
  email: string
  displayName: string
  password: string
}

export interface VerificationEmailSender {
  send(email: string, displayName: string, verificationUrl: string): Promise<void>
}

function toAuthenticatedUser(user: Pick<UserRow, 'id' | 'email' | 'display_name'>) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
  }
}

export function createAuthService(
  pool: Pool,
  verificationEmailSender: VerificationEmailSender,
  frontendOrigin: string,
): AuthService {
  return {
    async authenticate(email, password) {
      const result = await pool.query<UserRow>(
        `SELECT id, email, display_name, password_hash
         FROM users
         WHERE lower(email) = $1
           AND status = 'active'
           AND deleted_at IS NULL
         LIMIT 1`,
        [email],
      )
      const user = result.rows[0]

      if (!user || !/^\$2[aby]\$\d{2}\$/.test(user.password_hash)) {
        return null
      }

      if (!(await bcrypt.compare(password, user.password_hash))) {
        return null
      }

      return toAuthenticatedUser(user)
    },

    async findActiveUser(userId) {
      const result = await pool.query<
        Pick<UserRow, 'id' | 'email' | 'display_name'>
      >(
        `SELECT id, email, display_name
         FROM users
         WHERE id = $1
           AND status = 'active'
           AND deleted_at IS NULL
         LIMIT 1`,
        [userId],
      )

      const user = result.rows[0]
      return user ? toAuthenticatedUser(user) : null
    },

    async register(
      { email, displayName, password },
      options = {},
    ): Promise<RegistrationResult> {
      const passwordHash = await bcrypt.hash(password, 12)
      const token = randomBytes(32).toString('base64url')
      const tokenHash = createHash('sha256').update(token).digest()
      const client = await pool.connect()

      try {
        await client.query('BEGIN')
        const inserted = await client.query<{
          id: string
        }>(
          `INSERT INTO users (email, display_name, password_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (lower(email)) DO NOTHING
           RETURNING id`,
          [email, displayName, passwordHash],
        )
        const createdUser = inserted.rows[0]

        if (!createdUser) {
          await client.query('COMMIT')
          return { status: 'exists' }
        }

        await client.query(
          `INSERT INTO user_settings (user_id)
           VALUES ($1)`,
          [createdUser.id],
        )
        await client.query(
          `INSERT INTO email_verification_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, now() + interval '24 hours')`,
          [createdUser.id, tokenHash],
        )

        const verificationUrl = new URL('/', frontendOrigin)
        verificationUrl.hash = new URLSearchParams({
          verifyToken: token,
        }).toString()
        if (options.returnVerificationLink) {
          await client.query('COMMIT')
          return {
            status: 'created',
            verificationUrl: verificationUrl.toString(),
          }
        }

        await verificationEmailSender.send(email, displayName, verificationUrl.toString())
        await client.query('COMMIT')
        return { status: 'created' }
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },

    async verifyEmail(token) {
      const tokenHash = createHash('sha256').update(token).digest()
      const client = await pool.connect()

      try {
        await client.query('BEGIN')
        const result = await client.query<{
          id: string
          user_id: string
        }>(
          `SELECT id, user_id
           FROM email_verification_tokens
           WHERE token_hash = $1
             AND consumed_at IS NULL
             AND expires_at > now()
           FOR UPDATE`,
          [tokenHash],
        )
        const verification = result.rows[0]

        if (!verification) {
          await client.query('ROLLBACK')
          return false
        }

        const activated = await client.query(
          `UPDATE users
           SET status = 'active',
               email_verified_at = now(),
               updated_at = now()
           WHERE id = $1
             AND status = 'pending_verification'
             AND deleted_at IS NULL`,
          [verification.user_id],
        )

        if (activated.rowCount !== 1) {
          await client.query('ROLLBACK')
          return false
        }

        await client.query(
          `UPDATE email_verification_tokens
           SET consumed_at = now()
           WHERE user_id = $1
             AND consumed_at IS NULL`,
          [verification.user_id],
        )
        await client.query('COMMIT')
        return true
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
}

export function isValidLoginInput(
  body: unknown,
): body is { email: string; password: string } {
  if (!body || typeof body !== 'object') {
    return false
  }

  const input = body as Record<string, unknown>

  return (
    typeof input.email === 'string' &&
    input.email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()) &&
    typeof input.password === 'string' &&
    input.password.length > 0 &&
    input.password.length <= 1024
  )
}

export function isValidRegistrationInput(
  body: unknown,
): body is { email: string; displayName: string; password: string } {
  if (!body || typeof body !== 'object') {
    return false
  }

  const input = body as Record<string, unknown>

  return (
    typeof input.email === 'string' &&
    input.email.length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim()) &&
    typeof input.displayName === 'string' &&
    input.displayName.trim().length > 0 &&
    input.displayName.trim().length <= 100 &&
    !/[\u0000-\u001f\u007f]/.test(input.displayName) &&
    typeof input.password === 'string' &&
    input.password.length >= 12 &&
    Buffer.byteLength(input.password, 'utf8') <= 72
  )
}

export function isValidVerificationToken(
  body: unknown,
): body is { token: string } {
  if (!body || typeof body !== 'object') {
    return false
  }

  const token = (body as Record<string, unknown>).token
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
}
