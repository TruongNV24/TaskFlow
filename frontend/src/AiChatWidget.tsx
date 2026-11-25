import { useEffect, useRef, useState } from 'react'
import './AiChatWidget.css'

type MessageRole = 'user' | 'assistant'

interface ChatMessage {
  role: MessageRole
  content: string
}

interface ApiError {
  message?: string
}

const greeting: ChatMessage = {
  role: 'assistant',
  content:
    'Hello! Xin chào! I can help with task management, project planning, breaking work into steps, prioritizing, and writing reports. Bạn muốn bắt đầu từ đâu?',
}

async function getApiError(response: Response, fallback: string) {
  const result = (await response.json().catch(() => ({}))) as ApiError
  return typeof result.message === 'string' ? result.message : fallback
}

export default function AiChatWidget() {
  const [isOpen, setIsOpen] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([greeting])
  const [draft, setDraft] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [error, setError] = useState('')
  const messageListRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (isOpen && messageListRef.current) {
      messageListRef.current.scrollTop = messageListRef.current.scrollHeight
    }
  }, [isOpen, messages, isSending])

  async function sendMessage() {
    const message = draft.trim()
    if (!message || isSending) {
      return
    }

    const history = messages.slice(-12)
    setMessages((current) => [...current, { role: 'user', content: message }])
    setDraft('')
    setError('')
    setIsSending(true)

    try {
      const response = await fetch('/api/ai/chat', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, history }),
      })

      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể gửi tin nhắn. Vui lòng thử lại.'),
        )
      }

      const result: { reply: string } = await response.json()
      if (typeof result.reply !== 'string' || !result.reply.trim()) {
        throw new Error('Trợ lý chưa thể tạo câu trả lời. Vui lòng thử lại.')
      }
      setMessages((current) => [
        ...current,
        { role: 'assistant', content: result.reply },
      ])
    } catch (sendError) {
      setError(
        sendError instanceof Error
          ? sendError.message
          : 'Không thể kết nối máy chủ. Vui lòng thử lại.',
      )
    } finally {
      setIsSending(false)
    }
  }

  function handleInputKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  return (
    <div className="ai-chat">
      {isOpen && (
        <section
          className="ai-chat-panel"
          role="dialog"
          aria-label="TaskFlow AI Assistant"
          aria-modal="false"
        >
          <header className="ai-chat-header">
            <div className="ai-chat-brand">
              <span className="ai-chat-avatar" aria-hidden="true">T</span>
              <div>
                <strong>TaskFlow AI</strong>
                <span>Trợ lý năng suất</span>
              </div>
            </div>
            <button
              className="ai-chat-close"
              type="button"
              aria-label="Đóng trợ lý AI"
              onClick={() => setIsOpen(false)}
            >
              ×
            </button>
          </header>

          <div
            className="ai-chat-messages"
            ref={messageListRef}
            aria-live="polite"
            aria-relevant="additions"
          >
            {messages.map((item, index) => (
              <div
                className={`ai-chat-message ai-chat-message--${item.role}`}
                key={`${index}-${item.role}`}
              >
                <p>{item.content}</p>
              </div>
            ))}
            {isSending && (
              <div className="ai-chat-message ai-chat-message--assistant">
                <p className="ai-chat-typing" role="status">
                  <span />
                  <span />
                  <span />
                  <span className="ai-chat-visually-hidden">Đang trả lời…</span>
                </p>
              </div>
            )}
          </div>

          <form
            className="ai-chat-composer"
            onSubmit={(event) => {
              event.preventDefault()
              void sendMessage()
            }}
          >
            {error && <p className="ai-chat-error" role="alert">{error}</p>}
            <div className="ai-chat-input-row">
              <textarea
                aria-label="Tin nhắn"
                placeholder="Hỏi TaskFlow AI..."
                rows={1}
                maxLength={4000}
                value={draft}
                disabled={isSending}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={handleInputKeyDown}
              />
              <button
                type="submit"
                aria-label="Gửi tin nhắn"
                disabled={isSending || !draft.trim()}
              >
                ↑
              </button>
            </div>
            <span className="ai-chat-hint">Enter để gửi · Shift+Enter xuống dòng</span>
          </form>
        </section>
      )}

      <button
        className="ai-chat-launcher"
        type="button"
        aria-label={isOpen ? 'Đóng TaskFlow AI' : 'Mở TaskFlow AI'}
        aria-expanded={isOpen}
        onClick={() => setIsOpen((open) => !open)}
      >
        {isOpen ? '×' : <><span aria-hidden="true">✦</span><span>AI</span></>}
      </button>
    </div>
  )
}
