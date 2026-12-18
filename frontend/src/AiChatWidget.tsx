import { useCallback, useEffect, useRef, useState } from 'react'
import aiMascot from '../../IconAI.png'
import './AiChatWidget.css'

type MessageRole = 'user' | 'assistant'

interface ChatMessage {
  role: MessageRole
  content: string
  preview?: TaskPreview
  createdTask?: CreatedTask
  cancelled?: boolean
}

interface TaskPreview {
  actionType: 'CREATE_PERSONAL_TASK'
  title: string
  description: string | null
  dueAt: string | null
  priority: 'low' | 'medium' | 'high' | 'urgent'
  scope: 'personal'
  validationStatus: 'valid' | 'missing_title' | 'invalid'
  confirmationRequired: boolean
  confirmationToken: string
  validationMessages: string[]
}

interface CreatedTask {
  id: string
  title: string
  description: string | null
  due_at: string | null
  priority: string
  status: string
}

interface ApiError {
  message?: string
}

interface AiNotificationPreview {
  id: string
  title: string
  body: string
}

const greeting: ChatMessage = {
  role: 'assistant',
  content:
    'Xin chào! Hôm nay bạn cần mình hỗ trợ gì?',
}

const suggestedPrompts = [
  'Lên kế hoạch hôm nay',
  'Chia nhỏ một dự án',
  'Giúp mình ưu tiên công việc',
]

async function getApiError(response: Response, fallback: string) {
  const result = (await response.json().catch(() => ({}))) as ApiError
  return typeof result.message === 'string' ? result.message : fallback
}

export default function AiChatWidget() {
  const [isOpen, setIsOpen] = useState(false)
  const [panelMounted, setPanelMounted] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([greeting])
  const [draft, setDraft] = useState('')
  const [isSending, setIsSending] = useState(false)
  const [isActionExecuting, setIsActionExecuting] = useState(false)
  const [editingConfirmationToken, setEditingConfirmationToken] = useState('')
  const [pendingActionToken, setPendingActionToken] = useState('')
  const [isMinimized, setIsMinimized] = useState(false)
  const [greetingVisible, setGreetingVisible] = useState(
    () => sessionStorage.getItem('taskflow-ai-greeting-seen') !== 'true',
  )
  const [notificationPreview, setNotificationPreview] =
    useState<AiNotificationPreview | null>(null)
  const [error, setError] = useState('')
  const messageListRef = useRef<HTMLDivElement>(null)
  const seenNotificationIds = useRef(new Set<string>())
  const closeTimer = useRef<number | null>(null)
  const timezoneOffsetMinutes = useRef(0)

  useEffect(() => {
    timezoneOffsetMinutes.current = new Date().getTimezoneOffset()
  }, [])

  useEffect(() => {
    if (!greetingVisible) {
      return
    }

    sessionStorage.setItem('taskflow-ai-greeting-seen', 'true')
    const timer = window.setTimeout(() => setGreetingVisible(false), 7000)
    return () => window.clearTimeout(timer)
  }, [greetingVisible])

  useEffect(() => {
    function handleNotification(event: Event) {
      const notification = (event as CustomEvent<AiNotificationPreview>).detail
      if (
        !notification ||
        typeof notification.id !== 'string' ||
        !notification.id ||
        typeof notification.title !== 'string' ||
        seenNotificationIds.current.has(notification.id)
      ) {
        return
      }

      seenNotificationIds.current.add(notification.id)
      setNotificationPreview({
        id: notification.id,
        title: notification.title,
        body: typeof notification.body === 'string' ? notification.body : '',
      })
    }

    function handleNotificationsRead(event: Event) {
      const detail = (
        event as CustomEvent<{ notificationIds?: string[] }>
      ).detail
      if (!Array.isArray(detail?.notificationIds)) {
        return
      }

      setNotificationPreview((current) =>
        current && detail.notificationIds?.includes(current.id) ? null : current,
      )
    }

    window.addEventListener('taskflow-ai-notification', handleNotification)
    window.addEventListener(
      'taskflow-ai-notifications-read',
      handleNotificationsRead,
    )
    return () => {
      window.removeEventListener(
        'taskflow-ai-notification',
        handleNotification,
      )
      window.removeEventListener(
        'taskflow-ai-notifications-read',
        handleNotificationsRead,
      )
    }
  }, [])

  useEffect(() => {
    if (!notificationPreview) {
      return
    }

    const timer = window.setTimeout(() => {
      setNotificationPreview((current) =>
        current?.id === notificationPreview.id ? null : current,
      )
    }, 9000)
    return () => window.clearTimeout(timer)
  }, [notificationPreview])

  useEffect(() => {
    if (isOpen && messageListRef.current) {
      messageListRef.current.scrollTop = messageListRef.current.scrollHeight
    }
  }, [isOpen, messages, isSending])

  const openChat = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
    setPanelMounted(true)
    setIsOpen(true)
    setIsMinimized(false)
    setGreetingVisible(false)
    setNotificationPreview(null)
  }, [])

  useEffect(() => {
    window.addEventListener('taskflow-open-ai', openChat)
    return () => window.removeEventListener('taskflow-open-ai', openChat)
  }, [openChat])

  function closeChat() {
    setIsOpen(false)
    setIsMinimized(false)
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
    }
    closeTimer.current = window.setTimeout(() => {
      setPanelMounted(false)
      closeTimer.current = null
    }, 220)
  }

  function toggleChat() {
    if (!isOpen) {
      openChat()
    } else if (isMinimized) {
      setIsMinimized(false)
    } else {
      closeChat()
    }
  }

  useEffect(
    () => () => {
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current)
      }
    },
    [],
  )

  async function sendMessage(suggestedMessage?: string) {
    const message = (suggestedMessage ?? draft).trim()
    if (!message || isSending) {
      return
    }

    const history = messages.slice(-12)
    setMessages((current) => [...current, { role: 'user', content: message }])
    setDraft('')
    setError('')
    setIsSending(true)

    try {
      const endpoint =
        editingConfirmationToken ? '/api/ai/prepare' : '/api/ai/chat'
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          editingConfirmationToken
            ? {
                message,
                pendingActionToken: editingConfirmationToken,
                timezoneOffsetMinutes: timezoneOffsetMinutes.current,
              }
            : {
                message,
                history,
                pendingActionToken: pendingActionToken || undefined,
                timezoneOffsetMinutes: timezoneOffsetMinutes.current,
              },
        ),
      })
      setEditingConfirmationToken('')

      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể gửi tin nhắn. Vui lòng thử lại.'),
        )
      }

      const result: {
        reply: string
        preview?: TaskPreview
        pendingActionToken?: string
        cancelled?: boolean
        intent?: string
      } = await response.json()
      if (typeof result.reply !== 'string' || !result.reply.trim()) {
        throw new Error('Trợ lý chưa thể tạo câu trả lời. Vui lòng thử lại.')
      }
      const updatedToken =
        editingConfirmationToken ||
        (result.intent === 'EDIT_PENDING_PERSONAL_TASK'
          ? pendingActionToken
          : '')
      setMessages((current) => [
        ...current.map((item) =>
          updatedToken &&
          item.preview?.confirmationToken === updatedToken
            ? {
                ...item,
                content: 'Bản xem trước cũ đã hết hiệu lực. Hãy dùng bản cập nhật bên dưới.',
                preview: undefined,
              }
            : item,
        ),
        {
          role: 'assistant',
          content: result.reply,
          preview: result.preview?.confirmationToken ? result.preview : undefined,
        },
      ])
      if (result.cancelled) {
        setPendingActionToken('')
      } else if (result.pendingActionToken) {
        setPendingActionToken(result.pendingActionToken)
      } else if (result.preview?.confirmationToken) {
        setPendingActionToken(result.preview.confirmationToken)
      }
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

  async function confirmPreview(preview: TaskPreview) {
    if (isActionExecuting) return
    setIsActionExecuting(true)
    setError('')
    try {
      const response = await fetch('/api/ai/confirm', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmationToken: preview.confirmationToken }),
      })
      const result = (await response.json().catch(() => ({}))) as {
        reply?: string
        task?: CreatedTask
        message?: string
      }
      if (!response.ok) throw new Error(result.message ?? 'Không thể tạo công việc.')
      if (!result.task) throw new Error('Máy chủ chưa xác nhận công việc đã được tạo.')
      setMessages((current) =>
        current.map((message) =>
          message.preview?.confirmationToken === preview.confirmationToken
            ? { role: 'assistant', content: result.reply ?? 'Đã tạo công việc.', createdTask: result.task, preview: undefined }
            : message,
        ),
      )
      window.dispatchEvent(new CustomEvent('taskflow-tasks-changed'))
      setPendingActionToken('')
    } catch (confirmError) {
      setError(
        confirmError instanceof Error
          ? confirmError.message
          : 'Không thể tạo công việc.',
      )
    } finally {
      setIsActionExecuting(false)
    }
  }

  async function cancelPreview(preview: TaskPreview) {
    if (isActionExecuting) return
    try {
      const response = await fetch('/api/ai/cancel', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmationToken: preview.confirmationToken }),
      })
      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể hủy tác vụ lúc này.'),
        )
      }
      setMessages((current) =>
        current.map((message) =>
          message.preview?.confirmationToken === preview.confirmationToken
            ? { role: 'assistant', content: 'Đã hủy. Công việc chưa được tạo.', cancelled: true, preview: undefined }
            : message,
        ),
      )
      setPendingActionToken('')
    } catch {
      setError('Không thể hủy tác vụ lúc này.')
    }
  }

  function editPreview(preview: TaskPreview) {
    setDraft('Change the pending task: ')
    setEditingConfirmationToken(preview.confirmationToken)
    setError('')
    setMessages((current) => [
      ...current,
      {
        role: 'assistant',
        content: `Hãy nhập thông tin cần sửa cho công việc "${preview.title}".`,
      },
    ])
  }

  function handleInputKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendMessage()
    }
  }

  return (
    <div className="ai-chat">
      {panelMounted && (
        <section
          className={`ai-chat-panel${isOpen ? '' : ' ai-chat-panel--closing'}${isMinimized ? ' ai-chat-panel--minimized' : ''}`}
          role="dialog"
          aria-label="TaskFlow AI Assistant"
          aria-modal="false"
          aria-hidden={!isOpen}
          inert={!isOpen}
        >
          <header className="ai-chat-header">
            <div className="ai-chat-brand">
              <img className="ai-chat-avatar" src={aiMascot} alt="" />
              <div>
                <strong>TaskFlow AI</strong>
                <span className="ai-chat-online">
                  <i aria-hidden="true" />
                  Đang sẵn sàng
                </span>
              </div>
            </div>
            <div className="ai-chat-header-actions">
              <button
                className="ai-chat-control"
                type="button"
                aria-label="Thu nhỏ trợ lý AI"
                onClick={() => setIsMinimized(true)}
              >
                −
              </button>
              <button
                className="ai-chat-control"
                type="button"
                aria-label="Đóng trợ lý AI"
                onClick={closeChat}
              >
                ×
              </button>
            </div>
          </header>

          {!isMinimized && (
            <>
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
                    {item.role === 'assistant' && (
                      <img className="ai-chat-message-avatar" src={aiMascot} alt="" />
                    )}
                    <p>{item.content}</p>
                    {item.preview && (
                      <div className="ai-chat-task-preview">
                        <span className="ai-chat-task-preview__scope">Công việc cá nhân</span>
                        <strong>{item.preview.title || 'Chưa có tên công việc'}</strong>
                        {item.preview.description && <span>{item.preview.description}</span>}
                        <dl>
                          <div><dt>Hạn</dt><dd>{item.preview.dueAt ?? 'Không có'}</dd></div>
                          <div><dt>Ưu tiên</dt><dd>{item.preview.priority}</dd></div>
                        </dl>
                        {item.preview.validationMessages.length > 0 && (
                          <div className="ai-chat-task-preview__errors">
                            {item.preview.validationMessages.map((message) => (
                              <p key={message}>{message}</p>
                            ))}
                          </div>
                        )}
                        <div className="ai-chat-task-preview__actions">
                          {item.preview.validationStatus === 'valid' && (
                            <button type="button" disabled={isActionExecuting} onClick={() => void confirmPreview(item.preview!)}>
                              {isActionExecuting ? 'Đang tạo…' : 'Xác nhận'}
                            </button>
                          )}
                          <button type="button" disabled={isActionExecuting} onClick={() => editPreview(item.preview!)}>Sửa</button>
                          <button type="button" disabled={isActionExecuting} onClick={() => void cancelPreview(item.preview!)}>Hủy</button>
                        </div>
                      </div>
                    )}
                    {item.createdTask && (
                      <div className="ai-chat-task-created">
                        <strong>Đã tạo: {item.createdTask.title}</strong>
                        <a href="/my-tasks">Mở công việc của tôi</a>
                      </div>
                    )}
                  </div>
                ))}
                {!messages.some((item) => item.role === 'user') && (
                  <div className="ai-chat-suggestions">
                    <span>Bạn có thể hỏi mình:</span>
                    <div>
                      {suggestedPrompts.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={isSending}
                          onClick={() => void sendMessage(prompt)}
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {isSending && (
                  <div className="ai-chat-message ai-chat-message--assistant">
                    <img className="ai-chat-message-avatar" src={aiMascot} alt="" />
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
                <span className="ai-chat-hint">
                  Enter để gửi · Shift+Enter xuống dòng
                </span>
              </form>
            </>
          )}
        </section>
      )}

      {greetingVisible && !notificationPreview && !isOpen && (
        <div className="ai-chat-popover ai-chat-greeting" role="status">
          <span>{greeting.content}</span>
          <button
            type="button"
            aria-label="Đóng lời chào"
            onClick={() => setGreetingVisible(false)}
          >
            ×
          </button>
        </div>
      )}

      {notificationPreview && !isOpen && (
        <div className="ai-chat-popover ai-chat-notification">
          <button
            className="ai-chat-notification-content"
            type="button"
            onClick={openChat}
            aria-label={`Mở trợ lý AI về thông báo: ${notificationPreview.title}`}
          >
            <strong>{notificationPreview.title}</strong>
            {notificationPreview.body && <span>{notificationPreview.body}</span>}
          </button>
          <button
            className="ai-chat-popover-dismiss"
            type="button"
            aria-label="Đóng thông báo"
            onClick={() => setNotificationPreview(null)}
          >
            ×
          </button>
        </div>
      )}

      <button
        className="ai-chat-launcher"
        type="button"
        aria-label={
          isOpen
            ? isMinimized
              ? 'Mở rộng TaskFlow AI'
              : 'Đóng TaskFlow AI'
            : 'Mở TaskFlow AI'
        }
        aria-expanded={isOpen}
        onClick={toggleChat}
      >
        <img src={aiMascot} alt="" />
        {notificationPreview && !isOpen && (
          <span className="ai-chat-notification-indicator" aria-label="Thông báo mới" />
        )}
      </button>
    </div>
  )
}
