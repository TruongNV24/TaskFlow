import OpenAI from 'openai'
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import type { Request, RequestHandler, Response } from 'express'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import type { AuthService } from './auth.js'
import { createRequireAuth } from './auth-routes.js'

export interface AiChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface AiChatRequest {
  message: string
  history: AiChatMessage[]
}

export type AiChatCompletion = (input: AiChatRequest) => Promise<string>

export interface AiChatOptions {
  apiKey?: string
  model?: string
  rateLimitMax?: number
  complete?: AiChatCompletion
}

const maxMessageLength = 4000
const maxHistoryMessages = 12
const maxHistoryItemLength = 2000
const maxHistoryLength = 8000
const systemInstruction = `You are TaskFlow AI, a helpful productivity assistant. Help users with task management, project planning, breaking work into actionable steps, prioritization, and writing clear reports. Respond in the language the user uses, including Vietnamese or English. Be practical, concise, and encouraging. You do not have access to the user's TaskFlow account, tasks, projects, or other private data. You cannot create, edit, delete, or otherwise change tasks or projects. Never execute or provide database operations, SQL, or instructions to access TaskFlow's database.`

function asyncRoute(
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

function parseChatRequest(body: unknown): AiChatRequest | null {
  if (!body || typeof body !== 'object') {
    return null
  }

  const input = body as Record<string, unknown>
  if (
    typeof input.message !== 'string' ||
    input.message.trim().length === 0 ||
    input.message.length > maxMessageLength ||
    !Array.isArray(input.history) ||
    input.history.length > maxHistoryMessages
  ) {
    return null
  }

  const history: AiChatMessage[] = []
  let historyLength = 0
  for (const item of input.history) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('role' in item) ||
      !('content' in item) ||
      (item.role !== 'user' && item.role !== 'assistant') ||
      typeof item.content !== 'string' ||
      item.content.length === 0 ||
      item.content.length > maxHistoryItemLength
    ) {
      return null
    }

    historyLength += item.content.length
    if (historyLength > maxHistoryLength) {
      return null
    }
    history.push({ role: item.role, content: item.content })
  }

  return { message: input.message.trim(), history }
}

export function createAiChatRouter(
  authService: AuthService,
  cookieOptions: {
    httpOnly: boolean
    secure: boolean
    sameSite: 'lax'
    path: string
  },
  options: AiChatOptions = {},
) {
  const router = Router()
  const requireAuth = createRequireAuth(authService, cookieOptions)
  const client =
    options.complete || !options.apiKey
      ? undefined
      : new OpenAI({ apiKey: options.apiKey })
  const model = options.model?.trim() || 'gpt-4o-mini'

  const complete: AiChatCompletion | undefined =
    options.complete ??
    (client
      ? async ({ message, history }) => {
          const messages: ChatCompletionMessageParam[] = [
            { role: 'system', content: systemInstruction },
            ...history.map(({ role, content }) => ({ role, content })),
            { role: 'user', content: message },
          ]
          const result = await client.chat.completions.create({
            model,
            messages,
          })
          return result.choices[0]?.message.content ?? ''
        }
      : undefined)

  router.use(requireAuth)
  router.post(
    '/chat',
    rateLimit({
      windowMs: 60 * 1000,
      limit: options.rateLimitMax ?? 10,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: {
        error: 'too_many_requests',
        message: 'Bạn đã gửi quá nhiều tin nhắn. Vui lòng thử lại sau.',
      },
    }),
    asyncRoute(async (request, response) => {
      const input = parseChatRequest(request.body)
      if (!input) {
        response.status(400).json({
          error: 'invalid_request',
          message: 'Tin nhắn hoặc lịch sử trò chuyện không hợp lệ.',
        })
        return
      }

      if (!complete) {
        response.status(503).json({
          error: 'ai_unavailable',
          message: 'Trợ lý AI hiện chưa được cấu hình.',
        })
        return
      }

      try {
        const reply = await complete(input)
        if (!reply.trim()) {
          response.status(502).json({
            error: 'ai_empty_response',
            message: 'Trợ lý chưa thể tạo câu trả lời. Vui lòng thử lại.',
          })
          return
        }

        response.json({ reply })
      } catch (error) {
        const errorName = error instanceof Error ? error.name : 'UnknownError'
        console.error(`OpenAI chat completion failed (${errorName}).`)
        response.status(502).json({
          error: 'ai_request_failed',
          message: 'Không thể nhận câu trả lời lúc này. Vui lòng thử lại sau.',
        })
      }
    }),
  )

  return router
}
