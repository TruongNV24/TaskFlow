import { useCallback, useEffect, useRef, useState } from 'react'
import aiMascot from '../../IconAI.png'
import './AiChatWidget.css'

type MessageRole = 'user' | 'assistant'

interface ChatMessage {
  role: MessageRole
  content: string
  sourceMessage?: string
  preview?: TaskPreview
  selection?: DeleteTaskSelection
  createdTask?: CreatedTask
  deletedTasks?: CreatedTask[]
  completedAction?: 'created' | 'updated' | 'deleted'
  cancelled?: boolean
}

interface PersonalTaskValues {
  title: string
  description: string | null
  dueAt: string | null
  priority: 'low' | 'medium' | 'high' | 'urgent'
}

interface CreateTaskPreview {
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

interface UpdateTaskPreview {
  actionType: 'UPDATE_PERSONAL_TASK'
  taskId: string
  currentValues: PersonalTaskValues
  proposedValues: PersonalTaskValues
  changedFields: Array<keyof PersonalTaskValues>
  confirmationRequired: true
  confirmationToken: string
}

interface DeleteTaskPreview {
  actionType: 'DELETE_PERSONAL_TASK'
  taskId: string
  title: string
  description: string | null
  dueAt: string | null
  priority: 'low' | 'medium' | 'high' | 'urgent'
  status: string
  childCount: number
  warning: string
  confirmationRequired: true
  confirmationToken: string
}

interface DeleteTaskSelection {
  actionType: 'SELECT_PERSONAL_TASKS_FOR_DELETION'
  filter: 'overdue' | 'completed' | 'not_started' | 'priority_low'
  filterLabel: string
  total: number
  tasks: Array<{
    id: string
    title: string
    description: string | null
    dueAt: string | null
    priority: string
    status: string
    childCount: number
  }>
  selectionToken: string
  refreshed?: boolean
}

interface BulkDeleteTaskPreview {
  actionType: 'DELETE_PERSONAL_TASKS'
  filter: 'overdue' | 'completed' | 'not_started' | 'priority_low'
  filterLabel: string
  title: string
  totalMatching: number
  selectedTasks: DeleteTaskSelection['tasks']
  warning: string
  confirmationRequired: true
  confirmationToken: string
}

type TaskPreview =
  | CreateTaskPreview
  | UpdateTaskPreview
  | DeleteTaskPreview
  | BulkDeleteTaskPreview

const taskStatusLabels: Record<string, string> = {
  todo: 'Chưa bắt đầu',
  in_progress: 'Đang thực hiện',
  done: 'Hoàn thành',
  cancelled: 'Đã hủy',
}

function formatDueAt(value: string | null): string {
  if (!value) return 'Không có'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(date)
}

function UpdatePreviewChanges({
  preview,
}: {
  preview: UpdateTaskPreview
}) {
  const labels: Record<keyof PersonalTaskValues, string> = {
    title: 'Tiêu đề',
    description: 'Mô tả',
    dueAt: 'Hạn',
    priority: 'Ưu tiên',
  }
  return (
    <dl>
      {(['title', 'description', 'dueAt', 'priority'] as const).map((field) => (
        <div key={field}>
          <dt>
            {labels[field]}
            {preview.changedFields.includes(field) ? ' (sẽ thay đổi)' : ''}
          </dt>
          <dd>
            {`Hiện tại: ${field === 'dueAt' ? formatDueAt(preview.currentValues[field]) : preview.currentValues[field] ?? 'Không có'} · Đề xuất: ${field === 'dueAt' ? formatDueAt(preview.proposedValues[field]) : preview.proposedValues[field] ?? 'Không có'}`}
          </dd>
        </div>
      ))}
    </dl>
  )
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
  const [selectedTaskIdsByToken, setSelectedTaskIdsByToken] = useState<
    Record<string, string[]>
  >({})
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
    if (!message || isSending || isActionExecuting) {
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
        selection?: DeleteTaskSelection
        deletedTasks?: CreatedTask[]
        deletedTask?: CreatedTask
        pendingActionToken?: string
        cancelled?: boolean
        intent?: string
      } = await response.json()
      if (typeof result.reply !== 'string' || !result.reply.trim()) {
        throw new Error('Trợ lý chưa thể tạo câu trả lời. Vui lòng thử lại.')
      }
      const nextPendingToken =
        result.pendingActionToken ??
        result.preview?.confirmationToken ??
        result.selection?.selectionToken
      const supersededToken =
        editingConfirmationToken ||
        (pendingActionToken &&
        (result.cancelled ||
          result.deletedTask ||
          result.deletedTasks ||
          result.intent === 'EDIT_PENDING_PERSONAL_TASK' ||
          (nextPendingToken && nextPendingToken !== pendingActionToken))
          ? pendingActionToken
          : '')
      const completedToken = supersededToken
      setMessages((current) => [
        ...current.map((item) => {
          if (
            !completedToken ||
            (item.preview?.confirmationToken !== completedToken &&
              item.selection?.selectionToken !== completedToken)
          ) {
            return item
          }
          return {
            ...item,
            content: result.deletedTask || result.deletedTasks
              ? 'Yêu cầu xóa đã được xác nhận.'
              : result.cancelled
                ? 'Yêu cầu đang chờ đã được hủy.'
                : 'Bản xem trước cũ đã hết hiệu lực. Hãy dùng bản cập nhật bên dưới.',
            preview: undefined,
                selection: undefined,
            ...(result.cancelled ? { cancelled: true } : {}),
          }
        }),
        {
          role: 'assistant',
          content: result.reply,
          ...((result.preview || result.selection)
            ? { sourceMessage: message }
            : {}),
          preview: result.preview?.confirmationToken ? result.preview : undefined,
          selection: result.selection,
          ...(result.deletedTask
            ? {
                createdTask: result.deletedTask,
                completedAction: 'deleted' as const,
              }
            : {}),
          ...(result.deletedTasks
            ? {
                deletedTasks: result.deletedTasks,
                completedAction: 'deleted' as const,
              }
            : {}),
        },
      ])
      if (result.deletedTask || result.deletedTasks) {
        window.dispatchEvent(new CustomEvent('taskflow-tasks-changed'))
      }
      if (result.selection) {
        setSelectedTaskIdsByToken((current) => ({
          ...current,
          [result.selection!.selectionToken]: [],
        }))
      }
      if (result.cancelled) {
        setPendingActionToken('')
      } else if (result.deletedTask || result.deletedTasks) {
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
    if (isActionExecuting || isSending) return
    setIsActionExecuting(true)
    setError('')
    let invalidatePreview = false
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
        deletedTask?: CreatedTask
        deletedTasks?: CreatedTask[]
        message?: string
        error?: string
      }
      const updating = preview.actionType === 'UPDATE_PERSONAL_TASK'
      const bulkDeleting = preview.actionType === 'DELETE_PERSONAL_TASKS'
      const deleting =
        bulkDeleting || preview.actionType === 'DELETE_PERSONAL_TASK'
      const actionLabel = deleting ? 'xóa' : updating ? 'cập nhật' : 'tạo'
      if (!response.ok) {
        const sourceMessage = messages.find(
          (message) =>
            message.preview?.confirmationToken === preview.confirmationToken,
        )?.sourceMessage
        if (
          response.status === 410 &&
          ['confirmation_expired', 'confirmation_not_found'].includes(
            result.error ?? '',
          ) &&
          sourceMessage
        ) {
          const refreshResponse = await fetch('/api/ai/chat', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              message: sourceMessage,
              history: [],
              timezoneOffsetMinutes: timezoneOffsetMinutes.current,
            }),
          })
          const refreshed = (await refreshResponse.json().catch(() => ({}))) as {
            reply?: string
            preview?: TaskPreview
            selection?: DeleteTaskSelection
            pendingActionToken?: string
            message?: string
          }
          if (!refreshResponse.ok) {
            throw new Error(
              refreshed.message ??
                'Bản xem trước đã hết hạn và không thể tạo bản mới.',
            )
          }
          if (typeof refreshed.reply !== 'string' || !refreshed.reply.trim()) {
            throw new Error('Máy chủ chưa thể tạo bản xem trước mới.')
          }
          setMessages((current) =>
            current.map((message) =>
              message.preview?.confirmationToken === preview.confirmationToken
                ? {
                    ...message,
                    content: refreshed.reply!,
                    sourceMessage,
                    preview: refreshed.preview?.confirmationToken
                      ? refreshed.preview
                      : undefined,
                    selection: refreshed.selection,
                  }
                : message,
            ),
          )
          setPendingActionToken(
            refreshed.pendingActionToken ??
              refreshed.preview?.confirmationToken ??
              refreshed.selection?.selectionToken ??
              '',
          )
          return
        }
        invalidatePreview = [403, 404, 409, 410].includes(response.status)
        throw new Error(result.message ?? `Không thể ${actionLabel} công việc.`)
      }
      const completedTask = updating
        ? result.task
        : deleting && !bulkDeleting
          ? result.deletedTask
          : deleting
            ? undefined
            : result.task
      const completedTasks = bulkDeleting ? result.deletedTasks : undefined
      if (!completedTask && (!completedTasks || completedTasks.length === 0)) {
        invalidatePreview = true
        throw new Error(
          `Máy chủ chưa xác nhận công việc đã được ${actionLabel}.`,
        )
      }
      setMessages((current) =>
        current.map((message) =>
          message.preview?.confirmationToken === preview.confirmationToken
            ? {
                role: 'assistant',
                content:
                  result.reply ??
                  (deleting
                    ? 'Đã xóa công việc.'
                    : updating
                      ? 'Đã cập nhật công việc.'
                      : 'Đã tạo công việc.'),
                ...(completedTask ? { createdTask: completedTask } : {}),
                ...(completedTasks ? { deletedTasks: completedTasks } : {}),
                completedAction: deleting
                  ? 'deleted'
                  : updating
                    ? 'updated'
                    : 'created',
                preview: undefined,
              }
            : message,
        ),
      )
      window.dispatchEvent(new CustomEvent('taskflow-tasks-changed'))
      setPendingActionToken('')
    } catch (confirmError) {
      if (
        preview.actionType === 'UPDATE_PERSONAL_TASK' ||
        ((preview.actionType === 'DELETE_PERSONAL_TASK' ||
          preview.actionType === 'DELETE_PERSONAL_TASKS') &&
          invalidatePreview)
      ) {
        setMessages((current) =>
          current.map((message) =>
            message.preview?.confirmationToken === preview.confirmationToken
              ? {
                  ...message,
                  content:
                    preview.actionType === 'DELETE_PERSONAL_TASK' ||
                    preview.actionType === 'DELETE_PERSONAL_TASKS'
                      ? 'Không thể xóa. Bản xem trước đã hết hiệu lực; hãy chuẩn bị lại trước khi thử lần nữa.'
                      : 'Không thể cập nhật. Bản xem trước đã hết hiệu lực; hãy chuẩn bị lại trước khi thử lần nữa.',
                  preview: undefined,
                }
              : message,
          ),
        )
        setPendingActionToken('')
      }
      setError(
        confirmError instanceof Error
          ? confirmError.message
        : 'Không thể xác nhận thao tác công việc.',
      )
    } finally {
      setIsActionExecuting(false)
    }
  }

  async function prepareSelectedDeletion(selection: DeleteTaskSelection) {
    if (isActionExecuting || isSending) return
    const selectedTaskIds = selectedTaskIdsByToken[selection.selectionToken] ?? []
    if (selectedTaskIds.length === 0) return
    setIsActionExecuting(true)
    setError('')
    try {
      const response = await fetch('/api/ai/prepare', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: 'Prepare the selected personal tasks for deletion.',
          pendingActionToken: selection.selectionToken,
          selectedTaskIds,
        }),
      })
      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể chuẩn bị thao tác xóa.'),
        )
      }
      const result = (await response.json()) as {
        reply?: string
        preview?: TaskPreview
        selection?: DeleteTaskSelection
        pendingActionToken?: string
      }
      if (typeof result.reply !== 'string' || !result.reply.trim()) {
        throw new Error('Máy chủ chưa trả về kết quả chọn công việc.')
      }
      setMessages((current) =>
        current.map((message) =>
          message.selection?.selectionToken === selection.selectionToken
            ? {
                ...message,
                content: result.reply!,
                selection: result.selection,
                preview: result.preview,
              }
            : message,
        ),
      )
      if (result.selection) {
        setSelectedTaskIdsByToken((current) => ({
          ...current,
          [result.selection!.selectionToken]: [],
        }))
      }
      setPendingActionToken(
        result.pendingActionToken ??
          result.preview?.confirmationToken ??
          result.selection?.selectionToken ??
          '',
      )
    } catch (selectionError) {
      setError(
        selectionError instanceof Error
          ? selectionError.message
          : 'Không thể chuẩn bị thao tác xóa.',
      )
    } finally {
      setIsActionExecuting(false)
    }
  }

  async function cancelSelection(selection: DeleteTaskSelection) {
    if (isActionExecuting || isSending) return
    setIsActionExecuting(true)
    setError('')
    try {
      const response = await fetch('/api/ai/cancel', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirmationToken: selection.selectionToken,
        }),
      })
      if (!response.ok) {
        throw new Error(
          await getApiError(response, 'Không thể hủy lựa chọn lúc này.'),
        )
      }
      setMessages((current) =>
        current.map((message) =>
          message.selection?.selectionToken === selection.selectionToken
            ? {
                ...message,
                content: 'Đã hủy lựa chọn. Không có công việc nào bị xóa.',
                selection: undefined,
                cancelled: true,
              }
            : message,
        ),
      )
      setPendingActionToken('')
    } catch (cancelError) {
      setError(
        cancelError instanceof Error
          ? cancelError.message
          : 'Không thể hủy lựa chọn lúc này.',
      )
    } finally {
      setIsActionExecuting(false)
    }
  }

  async function cancelPreview(preview: TaskPreview) {
    if (isActionExecuting || isSending) return
    setIsActionExecuting(true)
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
            ? {
                role: 'assistant',
                content:
                  preview.actionType === 'DELETE_PERSONAL_TASK' ||
                  preview.actionType === 'DELETE_PERSONAL_TASKS'
                    ? 'Đã hủy yêu cầu xóa. Công việc chưa bị thay đổi.'
                    : preview.actionType === 'UPDATE_PERSONAL_TASK'
                      ? 'Đã hủy cập nhật. Công việc chưa được thay đổi.'
                      : 'Đã hủy. Công việc chưa được tạo.',
                cancelled: true,
                preview: undefined,
              }
            : message,
        ),
      )
      setPendingActionToken('')
    } catch {
      setError('Không thể hủy tác vụ lúc này.')
    } finally {
      setIsActionExecuting(false)
    }
  }

  function editPreview(preview: TaskPreview) {
    const taskTitle =
      preview.actionType === 'CREATE_PERSONAL_TASK'
        ? preview.title
        : preview.actionType === 'UPDATE_PERSONAL_TASK'
          ? preview.currentValues.title
          : preview.title
    setDraft('Change the pending task: ')
    setEditingConfirmationToken(preview.confirmationToken)
    setError('')
    setMessages((current) => [
      ...current,
      {
        role: 'assistant',
        content: `Hãy nhập thông tin cần sửa cho công việc "${taskTitle}".`,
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
                    {item.selection && (
                      <div className="ai-chat-task-selection">
                        <span className="ai-chat-task-preview__scope">
                          Chọn công việc cá nhân
                        </span>
                        <strong>
                          {item.selection.total} công việc phù hợp ·{' '}
                          {item.selection.filterLabel}
                        </strong>
                        {item.selection.refreshed && (
                          <p role="status">
                            Danh sách đã thay đổi. Hãy xem lại và chọn lại.
                          </p>
                        )}
                        <label className="ai-chat-task-selection__all">
                          <input
                            type="checkbox"
                            aria-label="Chọn tất cả công việc phù hợp"
                            checked={
                              (selectedTaskIdsByToken[
                                item.selection.selectionToken
                              ] ?? []).length === item.selection.tasks.length
                            }
                            onChange={(event) =>
                              setSelectedTaskIdsByToken((current) => ({
                                ...current,
                                [item.selection!.selectionToken]: event.target
                                  .checked
                                  ? item.selection!.tasks.map(
                                      (task) => task.id,
                                    )
                                  : [],
                              }))
                            }
                          />
                          Chọn tất cả
                        </label>
                        <div className="ai-chat-task-selection__list">
                          {item.selection.tasks.map((task) => {
                            const selectedIds =
                              selectedTaskIdsByToken[
                                item.selection!.selectionToken
                              ] ?? []
                            return (
                              <label
                                className="ai-chat-task-selection__item"
                                key={task.id}
                              >
                                <input
                                  type="checkbox"
                                  aria-label={`Chọn ${task.title}`}
                                  checked={selectedIds.includes(task.id)}
                                  onChange={(event) =>
                                    setSelectedTaskIdsByToken((current) => {
                                      const currentIds =
                                        current[
                                          item.selection!.selectionToken
                                        ] ?? []
                                      return {
                                        ...current,
                                        [item.selection!.selectionToken]:
                                          event.target.checked
                                            ? [...currentIds, task.id]
                                            : currentIds.filter(
                                                (id) => id !== task.id,
                                              ),
                                      }
                                    })
                                  }
                                />
                                <span>
                                  <strong>{task.title}</strong>
                                  <small>
                                    ID: {task.id} · {task.status} ·{' '}
                                    {task.priority} ·{' '}
                                    {formatDueAt(task.dueAt)}
                                  </small>
                                </span>
                              </label>
                            )
                          })}
                        </div>
                        <div className="ai-chat-task-preview__actions">
                          <button
                            type="button"
                            disabled={
                              isActionExecuting ||
                              isSending ||
                              !(selectedTaskIdsByToken[
                                item.selection.selectionToken
                              ] ?? []).length
                            }
                            onClick={() =>
                              void prepareSelectedDeletion(item.selection!)
                            }
                          >
                            {isActionExecuting
                              ? 'Đang xử lý…'
                              : `Xem trước xóa (${(selectedTaskIdsByToken[item.selection.selectionToken] ?? []).length})`}
                          </button>
                          <button
                            type="button"
                            disabled={isActionExecuting || isSending}
                            onClick={() =>
                              void cancelSelection(item.selection!)
                            }
                          >
                            Hủy
                          </button>
                        </div>
                      </div>
                    )}
                    {item.preview && (
                      <div
                        className={`ai-chat-task-preview${item.preview.actionType === 'DELETE_PERSONAL_TASK' || item.preview.actionType === 'DELETE_PERSONAL_TASKS' ? ' ai-chat-task-preview--delete' : ''}`}
                      >
                        <span className="ai-chat-task-preview__scope">
                          {item.preview.actionType === 'CREATE_PERSONAL_TASK'
                            ? 'Tạo công việc cá nhân'
                            : item.preview.actionType === 'UPDATE_PERSONAL_TASK'
                              ? 'Cập nhật công việc cá nhân'
                              : item.preview.actionType === 'DELETE_PERSONAL_TASKS'
                                ? 'Xóa nhiều công việc cá nhân'
                              : 'Xóa công việc cá nhân'}
                        </span>
                        <strong>
                          {item.preview.actionType === 'CREATE_PERSONAL_TASK'
                            ? item.preview.title || 'Chưa có tên công việc'
                            : item.preview.actionType === 'UPDATE_PERSONAL_TASK'
                              ? item.preview.currentValues.title
                              : item.preview.title}
                        </strong>
                        {item.preview.actionType !== 'UPDATE_PERSONAL_TASK' &&
                          item.preview.actionType !== 'DELETE_PERSONAL_TASKS' &&
                          item.preview.description && (
                            <span>{item.preview.description}</span>
                          )}
                        {item.preview.actionType !== 'DELETE_PERSONAL_TASKS' && (
                        <dl>
                          <div>
                            <dt>Hạn</dt>
                            <dd>
                              {item.preview.actionType === 'CREATE_PERSONAL_TASK'
                                ? formatDueAt(item.preview.dueAt)
                                : item.preview.actionType === 'UPDATE_PERSONAL_TASK'
                                  ? formatDueAt(item.preview.proposedValues.dueAt)
                                  : formatDueAt(item.preview.dueAt)}
                            </dd>
                          </div>
                          <div>
                            <dt>Ưu tiên</dt>
                            <dd>
                              {item.preview.actionType === 'CREATE_PERSONAL_TASK'
                                ? item.preview.priority
                                : item.preview.actionType === 'UPDATE_PERSONAL_TASK'
                                  ? item.preview.proposedValues.priority
                                  : item.preview.priority}
                            </dd>
                          </div>
                          {item.preview.actionType === 'DELETE_PERSONAL_TASK' && (
                            <div>
                              <dt>Trạng thái hiện tại</dt>
                              <dd>
                                {taskStatusLabels[item.preview.status] ??
                                  item.preview.status}
                              </dd>
                            </div>
                          )}
                          {item.preview.actionType === 'DELETE_PERSONAL_TASK' &&
                            item.preview.childCount > 0 && (
                              <div>
                                <dt>Công việc con</dt>
                                <dd>{item.preview.childCount}</dd>
                              </div>
                            )}
                        </dl>
                        )}
                        {item.preview.actionType === 'DELETE_PERSONAL_TASKS' && (
                            <div className="ai-chat-task-preview__selected">
                              <span>
                                Đã chọn {item.preview.selectedTasks.length} /{' '}
                                {item.preview.totalMatching} công việc phù hợp
                              </span>
                              <ul>
                                {item.preview.selectedTasks.map((task) => (
                                  <li key={task.id}>
                                    {task.title} · {task.status} · {task.priority}
                                  </li>
                                ))}
                              </ul>
                            </div>
                        )}
                        {item.preview.actionType === 'UPDATE_PERSONAL_TASK' && (
                          <UpdatePreviewChanges preview={item.preview} />
                        )}
                        {(item.preview.actionType === 'DELETE_PERSONAL_TASK' ||
                          item.preview.actionType === 'DELETE_PERSONAL_TASKS') && (
                          <div className="ai-chat-task-preview__warning" role="alert">
                            <strong>Cảnh báo: thao tác xóa</strong>
                            <span>{item.preview.warning}</span>
                          </div>
                        )}
                        {item.preview.actionType === 'CREATE_PERSONAL_TASK' &&
                          item.preview.validationMessages.length > 0 && (
                            <div className="ai-chat-task-preview__errors">
                              {item.preview.validationMessages.map((message) => (
                                <p key={message}>{message}</p>
                              ))}
                            </div>
                          )}
                        <div className="ai-chat-task-preview__actions">
                          <button
                            type="button"
                            disabled={
                              isActionExecuting ||
                              isSending ||
                              (item.preview.actionType === 'CREATE_PERSONAL_TASK' &&
                                item.preview.validationStatus !== 'valid')
                            }
                            onClick={() => void confirmPreview(item.preview!)}
                          >
                            {isActionExecuting
                              ? 'Đang xử lý…'
                              : item.preview.actionType === 'UPDATE_PERSONAL_TASK'
                                ? 'Xác nhận cập nhật'
                                : item.preview.actionType === 'DELETE_PERSONAL_TASK'
                                  ? 'Xác nhận xóa'
                                  : item.preview.actionType === 'DELETE_PERSONAL_TASKS'
                                    ? 'Xác nhận xóa đã chọn'
                                    : 'Xác nhận'}
                          </button>
                          {item.preview.actionType !== 'DELETE_PERSONAL_TASK' &&
                            item.preview.actionType !== 'DELETE_PERSONAL_TASKS' && (
                            <button
                              type="button"
                              disabled={isActionExecuting || isSending}
                              onClick={() => editPreview(item.preview!)}
                            >
                              Sửa
                            </button>
                          )}
                          <button type="button" disabled={isActionExecuting || isSending} onClick={() => void cancelPreview(item.preview!)}>Hủy</button>
                        </div>
                      </div>
                    )}
                    {item.createdTask && (
                      <div className="ai-chat-task-created">
                        <strong>
                          {item.completedAction === 'deleted'
                            ? 'Đã xóa: '
                            : item.completedAction === 'updated'
                              ? 'Đã cập nhật: '
                              : 'Đã tạo: '}
                          {item.createdTask.title}
                        </strong>
                        {item.completedAction !== 'deleted' && (
                          <a href="/my-tasks">Mở công việc của tôi</a>
                        )}
                      </div>
                    )}
                    {item.deletedTasks && (
                      <div className="ai-chat-task-created">
                        <strong>Đã xóa {item.deletedTasks.length} công việc:</strong>
                        <ul>
                          {item.deletedTasks.map((task) => (
                            <li key={task.id}>{task.title}</li>
                          ))}
                        </ul>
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
