// Runtime validation coverage for dashboard search and navigation actions.
// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AiChatWidget from './AiChatWidget.js'
import Dashboard from './Dashboard.js'

const overview = {
  generatedAt: 0,
  user: { id: 'user-1', displayName: 'Mai Nguyễn' },
  taskStats: { total: 4, todo: 1, in_progress: 2, done: 1, overdue: 0 },
  importantTasks: [],
  monthlyActivity: [],
  projects: [
    {
      id: 'project-1',
      name: 'Kế hoạch quý',
      status: 'active' as const,
      start_date: null,
      due_at: null,
      group_id: null,
      group_name: null,
      project_type: 'personal' as const,
      active_task_count: 2,
      progress: 50,
    },
  ],
  projectTotal: 1,
  projectPage: 1,
  projectPageSize: 6,
  recentActivities: [],
}

function renderDashboard() {
  const callbacks = {
    onOpenTasks: vi.fn(),
    onOpenProjects: vi.fn(),
    onOpenNotifications: vi.fn(),
    onOpenGroup: vi.fn(),
    onOpenNavigation: vi.fn(),
    onSearchTasks: vi.fn(),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => overview,
    }),
  )

  render(
    <Dashboard
      user={{ id: 'user-1', email: 'mai@example.com', displayName: 'Mai Nguyễn' }}
      unreadNotificationCount={2}
      {...callbacks}
    />,
  )

  return callbacks
}

afterEach(() => {
  cleanup()
  window.sessionStorage.clear()
  vi.unstubAllGlobals()
})

describe('Dashboard', () => {
  it('submits a trimmed task search and exposes the project and notification actions', async () => {
    const callbacks = renderDashboard()

    await screen.findByRole('button', { name: /tạo dự án mới/i })
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm công việc' }), {
      target: { value: '  kế hoạch  ' },
    })
    fireEvent.submit(screen.getByRole('search'))
    fireEvent.click(screen.getByRole('button', { name: /2 thông báo chưa đọc/i }))
    fireEvent.click(screen.getByRole('button', { name: /tạo dự án mới/i }))

    expect(callbacks.onSearchTasks).toHaveBeenCalledWith('kế hoạch')
    expect(callbacks.onOpenNotifications).toHaveBeenCalledOnce()
    expect(callbacks.onOpenProjects).toHaveBeenCalledOnce()
  })

  it('opens the existing AI assistant through its dashboard action', async () => {
    renderDashboard()
    render(<AiChatWidget />)
    await screen.findByRole('button', { name: /trò chuyện ngay/i })

    fireEvent.click(screen.getByRole('button', { name: /trò chuyện ngay/i }))
    expect(await screen.findByRole('dialog', { name: 'TaskFlow AI Assistant' })).toBeTruthy()
  })
})
