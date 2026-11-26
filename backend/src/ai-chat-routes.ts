import { GoogleGenAI, type Content } from '@google/genai'
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import type { Request, RequestHandler, Response } from 'express'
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

export function getGeminiConfigurationStatus(
  environment: {
    GEMINI_API_KEY?: string
    GEMINI_MODEL?: string
  } = process.env,
) {
  return {
    apiKeyConfigured: Boolean(environment.GEMINI_API_KEY?.trim()),
    modelConfigured: Boolean(environment.GEMINI_MODEL?.trim()),
  }
}

const maxMessageLength = 4000
const maxHistoryMessages = 12
const maxHistoryItemLength = 2000
const maxHistoryLength = 8000
const defaultModel = 'gemini-3.5-flash-lite'
const systemInstruction = `You are TaskFlow AI, a helpful productivity assistant. Help users with task management, project planning, breaking work into actionable steps, prioritization, and writing clear reports. Respond in the language the user uses, including Vietnamese or English. Be practical, concise, and encouraging. You do not have access to the user's TaskFlow account, tasks, projects, or other private data. You cannot create, edit, delete, or otherwise change tasks or projects. Never execute or provide database operations, SQL, or instructions to access TaskFlow's database.`

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined
}

function getGeminiErrorPayload(
  error: unknown,
): Record<string, unknown> | undefined {
  const record = asRecord(error)
  const directPayload = asRecord(record?.error)
  if (directPayload) {
    return directPayload
  }
  if (typeof record?.body !== 'string' || !record.body) {
    return undefined
  }

  try {
    return asRecord(asRecord(JSON.parse(record.body))?.error)
  } catch {
    return undefined
  }
}

function getGeminiErrorDetails(error: unknown) {
  const record = asRecord(error)
  const responseError = getGeminiErrorPayload(error)
  const httpStatus = [
    record?.status,
    record?.statusCode,
    record?.httpStatus,
    responseError?.code,
  ].find(
    (value): value is number =>
      typeof value === 'number' && value >= 100 && value <= 599,
  )
  const errorCode =
    responseError?.status ??
    responseError?.code ??
    record?.code ??
    'unknown'
  const message =
    (typeof responseError?.message === 'string' &&
      responseError.message) ||
    (error instanceof Error && error.message) ||
    (typeof error === 'string' && error) ||
    'Unknown Gemini API error'

  return { httpStatus, errorCode, message }
}

function redactSensitiveText(value: string, apiKey?: string): string {
  const withKeyRedacted = apiKey
    ? value.replaceAll(apiKey, '[REDACTED]')
    : value

  return withKeyRedacted
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(
      /(authorization|x-goog-api-key|api[_-]?key)\s*[:=]\s*["']?[^,\s;"']+/gi,
      '$1=[REDACTED]',
    )
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:key|api_key)=)[^&\s]+/gi, '$1[REDACTED]')
}

function getPublicErrorMessage(httpStatus?: number): string {
  if (httpStatus === 401 || httpStatus === 403) {
    return `Gemini không cho phép yêu cầu (HTTP ${httpStatus}). Vui lòng kiểm tra GEMINI_API_KEY và quyền truy cập.`
  }
  if (httpStatus === 400 || httpStatus === 404) {
    return `Gemini từ chối yêu cầu (HTTP ${httpStatus}). Vui lòng kiểm tra GEMINI_MODEL và cấu hình.`
  }
  if (httpStatus === 429) {
    return 'Gemini đang giới hạn yêu cầu (HTTP 429). Vui lòng thử lại sau.'
  }
  if (httpStatus && httpStatus >= 500) {
    return `Gemini tạm thời gặp sự cố (HTTP ${httpStatus}). Vui lòng thử lại sau.`
  }
  return 'Không thể nhận câu trả lời từ Gemini lúc này. Vui lòng thử lại sau.'
}

function createGeminiContents(
  history: AiChatMessage[],
  message: string,
): Content[] {
  const firstUserMessage = history.findIndex(({ role }) => role === 'user')
  const conversation =
    firstUserMessage === -1 ? [] : history.slice(firstUserMessage)
  const contents: Content[] = conversation.map(({ role, content }) => ({
    role: role === 'assistant' ? 'model' : 'user',
    parts: [{ text: content }],
  }))

  const lastContent = contents.at(-1)
  if (lastContent?.role === 'user') {
    lastContent.parts?.push({ text: message })
  } else {
    contents.push({ role: 'user', parts: [{ text: message }] })
  }

  return contents
}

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
  const apiKey = options.apiKey?.trim()
  const client =
    options.complete || !apiKey
      ? undefined
      : new GoogleGenAI({ apiKey })
  const model = options.model?.trim() || defaultModel

  const complete: AiChatCompletion | undefined =
    options.complete ??
    (client
      ? async ({ message, history }) => {
          const result = await client.models.generateContent({
            model,
            contents: createGeminiContents(history, message),
            config: { systemInstruction },
          })
          return result.text ?? ''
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
        const details = getGeminiErrorDetails(error)
        const safeMessage = redactSensitiveText(
          details.message,
          apiKey,
        )
        console.error('Gemini chat completion failed.', {
          httpStatus: details.httpStatus ?? 'unknown',
          errorCode: redactSensitiveText(
            String(details.errorCode),
            apiKey,
          ),
          message: safeMessage,
        })
        response.status(502).json({
          error: 'ai_request_failed',
          message: getPublicErrorMessage(details.httpStatus),
        })
      }
    }),
  )

  return router
}
