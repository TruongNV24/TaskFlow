import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import type { Request, RequestHandler, Response } from 'express'
import type { AuthService } from './auth.js'
import {
  isValidLoginInput,
  isValidRegistrationInput,
  isValidVerificationToken,
} from './auth.js'
import { EmailDeliveryError } from './email.js'

const sessionCookieName = 'taskflow.sid'

function asyncSessionAction(
  action: (request: Request, response: Response) => Promise<void>,
): RequestHandler {
  return async (request, response, next) => {
    try {
      await action(request, response)
    } catch (error) {
      next(error)
    }
  }
}

function sessionAction(
  operation: (callback: (error?: Error) => void) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    operation((error) => {
      if (error) {
        reject(error)
        return
      }

      resolve()
    })
  })
}

export function createRequireAuth(
  authService: AuthService,
  cookieOptions: {
    httpOnly: boolean
    secure: boolean
    sameSite: 'lax'
    path: string
  },
): RequestHandler {
  return async (request, response, next) => {
    try {
      const userId = request.session.userId

      if (!userId) {
        response.status(401).json({
          error: 'unauthorized',
          message: 'Vui lòng đăng nhập để tiếp tục.',
        })
        return
      }

      const user = await authService.findActiveUser(userId)

      if (!user) {
        await sessionAction((callback) =>
          request.session.destroy(callback),
        )
        response.clearCookie(sessionCookieName, cookieOptions)
        response.status(401).json({
          error: 'unauthorized',
          message: 'Phiên đăng nhập không còn hợp lệ.',
        })
        return
      }

      request.authenticatedUser = user
      next()
    } catch (error) {
      next(error)
    }
  }
}

export function createAuthRouter(
  authService: AuthService,
  cookieOptions: {
    httpOnly: boolean
    secure: boolean
    sameSite: 'lax'
    path: string
  },
  loginRateLimitMax = 10,
  registrationOptions: {
    available: boolean
    returnVerificationLink: boolean
  } = { available: true, returnVerificationLink: false },
): Router {
  const router = Router()
  const requireAuth = createRequireAuth(authService, cookieOptions)

  router.post(
    '/register',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 5,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: {
        error: 'too_many_attempts',
        message: 'Quá nhiều yêu cầu đăng ký. Vui lòng thử lại sau.',
      },
    }),
    asyncSessionAction(async (request, response) => {
      if (!registrationOptions.available) {
        response.status(503).json({
          error: 'registration_unavailable',
          message: 'Chức năng đăng ký tạm thời chưa khả dụng.',
        })
        return
      }

      if (!isValidRegistrationInput(request.body)) {
        response.status(400).json({
          error: 'invalid_request',
          message:
            'Vui lòng nhập tên hiển thị, email hợp lệ và mật khẩu từ 12 ký tự.',
        })
        return
      }

      let registration
      try {
        registration = await authService.register(
          {
            email: request.body.email.trim().toLowerCase(),
            displayName: request.body.displayName.trim(),
            password: request.body.password,
          },
          {
            returnVerificationLink: registrationOptions.returnVerificationLink,
          },
        )
      } catch (error) {
        if (!(error instanceof EmailDeliveryError)) {
          throw error
        }

        response.status(503).json({
          error: 'email_delivery_unavailable',
          message: 'Chưa thể gửi email xác minh. Vui lòng thử lại sau.',
        })
        return
      }

      response.status(202).json({
        message: registrationOptions.returnVerificationLink
          ? 'Nếu email có thể đăng ký, tài khoản đã được tạo. Hãy mở liên kết xác minh bên dưới.'
          : 'Nếu email có thể đăng ký, hướng dẫn xác minh sẽ được gửi đến địa chỉ đó.',
        ...(registration.verificationUrl
          ? { verificationUrl: registration.verificationUrl }
          : {}),
      })
    }),
  )

  router.post(
    '/verify-email',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 10,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
    }),
    asyncSessionAction(async (request, response) => {
      if (!isValidVerificationToken(request.body)) {
        response.status(400).json({
          error: 'invalid_verification_link',
          message: 'Liên kết xác minh không hợp lệ hoặc đã hết hạn.',
        })
        return
      }

      const verified = await authService.verifyEmail(request.body.token)
      if (!verified) {
        response.status(400).json({
          error: 'invalid_verification_link',
          message: 'Liên kết xác minh không hợp lệ hoặc đã hết hạn.',
        })
        return
      }

      response.json({
        message: 'Email đã được xác minh. Bạn có thể đăng nhập.',
      })
    }),
  )

  router.post(
    '/login',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: loginRateLimitMax,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: {
        error: 'too_many_attempts',
        message: 'Quá nhiều lần thử đăng nhập. Vui lòng thử lại sau.',
      },
    }),
    asyncSessionAction(async (request, response) => {
      if (!isValidLoginInput(request.body)) {
        response.status(400).json({
          error: 'invalid_request',
          message: 'Vui lòng nhập email hợp lệ và mật khẩu.',
        })
        return
      }

      const user = await authService.authenticate(
        request.body.email.trim().toLowerCase(),
        request.body.password,
      )

      if (!user) {
        response.status(401).json({
          error: 'invalid_credentials',
          message: 'Email hoặc mật khẩu không đúng.',
        })
        return
      }

      await sessionAction((callback) =>
        request.session.regenerate(callback),
      )
      request.session.userId = user.id
      await sessionAction((callback) => request.session.save(callback))
      response.json({ user })
    }),
  )

  router.post(
    '/logout',
    asyncSessionAction(async (request, response) => {
      await sessionAction((callback) =>
        request.session.destroy(callback),
      )
      response.clearCookie(sessionCookieName, cookieOptions)
      response.status(204).end()
    }),
  )

  router.get('/me', requireAuth, (request, response) => {
    const user = request.authenticatedUser
    if (!user) {
      response.status(401).json({
        error: 'unauthorized',
        message: 'Vui lòng đăng nhập để tiếp tục.',
      })
      return
    }

    response.json({ user })
  })

  return router
}
