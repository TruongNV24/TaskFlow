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
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response
}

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
