// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AiChatWidget from './AiChatWidget.js'

const preview = {
  actionType: 'DELETE_PERSONAL_TASK',
  taskId: 'task-1',
  title: 'Test Agent 1',
  description: 'Task description',
  dueAt: '2027-01-05T05:00:00.000Z',
  priority: 'high',
  status: 'todo',
  childCount: 0,
  warning: 'The task will be archived.',
  confirmationRequired: true,
  confirmationToken: 'delete-token',
}

function response(body: unknown): Response {
  return responseWithStatus(body, 200)
}

function responseWithStatus(body: unknown, status: number): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

const createPreview = {
  actionType: 'CREATE_PERSONAL_TASK',
  title: 'task flow 1',
  description: null,
  dueAt: '2027-01-05T05:00:00.000Z',
  priority: 'medium',
  scope: 'personal',
  validationStatus: 'valid',
  confirmationRequired: true,
  confirmationToken: 'create-token',
  validationMessages: [],
} as const

async function openChatAndPrepareDeletion(fetchMock: ReturnType<typeof vi.fn>) {
  render(<AiChatWidget />)
  fireEvent.click(screen.getByRole('button', { name: 'Mở TaskFlow AI' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Tin nhắn' }), {
    target: { value: 'Xóa công việc Test Agent 1.' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }))
  await screen.findByRole('button', { name: 'Xác nhận xóa' })
  expect(fetchMock).toHaveBeenCalledOnce()
}

async function openChatAndPrepareCreation(fetchMock: ReturnType<typeof vi.fn>) {
  render(<AiChatWidget />)
  fireEvent.click(screen.getByRole('button', { name: 'Mở TaskFlow AI' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Tin nhắn' }), {
    target: {
      value: 'tạo công việc cá nhân tên là task flow 1, hạn là ngày mai',
    },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }))
  await screen.findByRole('button', { name: 'Xác nhận' })
  expect(fetchMock).toHaveBeenCalledOnce()
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AiChatWidget deletion workflow', () => {
  it('confirms a deletion preview, displays backend success, and refreshes My Tasks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Review the deletion preview.',
          intent: 'DELETE_PERSONAL_TASK',
          preview,
          pendingActionToken: preview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(
        response({
          reply: 'Deleted Test Agent 1.',
          deletedTask: {
            id: preview.taskId,
            title: preview.title,
            description: preview.description,
            due_at: preview.dueAt,
            priority: preview.priority,
            status: preview.status,
          },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const refresh = vi.fn()
    window.addEventListener('taskflow-tasks-changed', refresh)

    await openChatAndPrepareDeletion(fetchMock)
    expect(screen.getByText('Task description')).toBeTruthy()
    expect(screen.getByText('The task will be archived.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sửa' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận xóa' }))
    await screen.findByText('Đã xóa: Test Agent 1')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/ai/confirm')
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.queryByRole('link', { name: 'Mở công việc của tôi' })).toBeNull()
    window.removeEventListener('taskflow-tasks-changed', refresh)
  })

  it('cancels the deletion without displaying a success result', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Review the deletion preview.',
          intent: 'DELETE_PERSONAL_TASK',
          preview,
          pendingActionToken: preview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(response({ cancelled: true }))
    vi.stubGlobal('fetch', fetchMock)

    await openChatAndPrepareDeletion(fetchMock)
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }))

    expect(await screen.findByText(/Đã hủy yêu cầu xóa/)).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/ai/cancel')
    expect(screen.queryByText('Đã xóa: Test Agent 1')).toBeNull()
  })

  it('selects all conditional matches and confirms their bulk deletion', async () => {
    const tasks = [
      {
        id: 'task-1',
        title: 'Overdue one',
        description: null,
        dueAt: '2020-01-01T00:00:00.000Z',
        priority: 'high',
        status: 'todo',
        childCount: 0,
      },
      {
        id: 'task-2',
        title: 'Overdue two',
        description: null,
        dueAt: '2020-01-02T00:00:00.000Z',
        priority: 'low',
        status: 'in_progress',
        childCount: 0,
      },
    ]
    const bulkPreview = {
      actionType: 'DELETE_PERSONAL_TASKS',
      filter: 'overdue',
      filterLabel: 'Quá hạn',
      title: '2 công việc cá nhân được chọn',
      totalMatching: 2,
      selectedTasks: tasks,
      warning: 'The selected tasks will be archived.',
      confirmationRequired: true,
      confirmationToken: 'bulk-delete-token',
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Choose tasks to delete.',
          selection: {
            actionType: 'SELECT_PERSONAL_TASKS_FOR_DELETION',
            filter: 'overdue',
            filterLabel: 'Quá hạn',
            total: 2,
            tasks,
            selectionToken: 'selection-token',
          },
          pendingActionToken: 'selection-token',
        }),
      )
      .mockResolvedValueOnce(
        response({
          reply: 'Review the selected tasks.',
          preview: bulkPreview,
          pendingActionToken: bulkPreview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(
        response({
          reply: 'Archived two tasks.',
          deletedTasks: tasks.map(({ id, title, description, dueAt, ...rest }) => ({
            id,
            title,
            description,
            due_at: dueAt,
            ...rest,
          })),
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const refresh = vi.fn()
    window.addEventListener('taskflow-tasks-changed', refresh)

    render(<AiChatWidget />)
    fireEvent.click(screen.getByRole('button', { name: 'Mở TaskFlow AI' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Tin nhắn' }), {
      target: { value: 'Xóa công việc đang quá hạn cho tôi.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Gửi tin nhắn' }))
    await screen.findByRole('checkbox', {
      name: 'Chọn tất cả công việc phù hợp',
    })
    expect(screen.getByText('2 công việc phù hợp · Quá hạn')).toBeTruthy()

    fireEvent.click(
      screen.getByRole('checkbox', {
        name: 'Chọn tất cả công việc phù hợp',
      }),
    )
    fireEvent.click(
      screen.getByRole('button', { name: 'Xem trước xóa (2)' }),
    )
    await screen.findByRole('button', { name: 'Xác nhận xóa đã chọn' })

    const prepareBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))
    expect(prepareBody.selectedTaskIds).toEqual(['task-1', 'task-2'])
    expect(screen.getByText(/Đã chọn 2 \/ 2 công việc phù hợp/)).toBeTruthy()

    fireEvent.click(
      screen.getByRole('button', { name: 'Xác nhận xóa đã chọn' }),
    )
    expect(await screen.findByText('Đã xóa 2 công việc:')).toBeTruthy()
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/ai/confirm')
    expect(refresh).toHaveBeenCalledOnce()
    window.removeEventListener('taskflow-tasks-changed', refresh)
  })
})

describe('AiChatWidget creation confirmation workflow', () => {
  it('recognizes the created task returned by the backend', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Review the creation preview.',
          preview: createPreview,
          pendingActionToken: createPreview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(
        response({
          reply: 'Đã tạo công việc cá nhân "task flow 1".',
          intent: 'CREATE_PERSONAL_TASK',
          task: {
            id: 'task-created-1',
            title: 'task flow 1',
            description: null,
            due_at: createPreview.dueAt,
            priority: 'medium',
            status: 'todo',
          },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const refresh = vi.fn()
    window.addEventListener('taskflow-tasks-changed', refresh)

    await openChatAndPrepareCreation(fetchMock)
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }))
    expect(await screen.findByText('Đã tạo: task flow 1')).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.queryByText(/Máy chủ chưa xác nhận/)).toBeNull()
    window.removeEventListener('taskflow-tasks-changed', refresh)
  })

  it('does not report success when the backend rejects task creation', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Review the creation preview.',
          preview: createPreview,
          pendingActionToken: createPreview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(
        responseWithStatus(
          { message: 'Không thể tạo công việc lúc này.' },
          500,
        ),
      )
    vi.stubGlobal('fetch', fetchMock)

    await openChatAndPrepareCreation(fetchMock)
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }))
    expect(
      await screen.findByText('Không thể tạo công việc lúc này.'),
    ).toBeTruthy()
    expect(screen.queryByText('Đã tạo: task flow 1')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('requests a fresh preview after the confirmation token expires', async () => {
    const freshPreview = {
      ...createPreview,
      confirmationToken: 'fresh-create-token',
    }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({
          reply: 'Review the creation preview.',
          preview: createPreview,
          pendingActionToken: createPreview.confirmationToken,
        }),
      )
      .mockResolvedValueOnce(
        responseWithStatus(
          {
            error: 'confirmation_expired',
            message: 'Phiên xác nhận đã hết hạn. Vui lòng xem trước lại.',
          },
          410,
        ),
      )
      .mockResolvedValueOnce(
        response({
          reply: 'A fresh preview is ready.',
          preview: freshPreview,
          pendingActionToken: freshPreview.confirmationToken,
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await openChatAndPrepareCreation(fetchMock)
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }))
    expect(
      await screen.findByText('A fresh preview is ready.'),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Xác nhận' })).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/ai/confirm')
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/ai/chat')
    expect(
      JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body)).message,
    ).toBe('tạo công việc cá nhân tên là task flow 1, hạn là ngày mai')
    expect(screen.queryByText('Đã tạo: task flow 1')).toBeNull()
  })
})
