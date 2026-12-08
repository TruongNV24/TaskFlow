import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, Bell, Search } from 'lucide-react'

interface WorkspaceTopbarProps {
  user: { displayName: string }
  searchText?: string
  onSearchTextChange?: (value: string) => void
  unreadNotificationCount: number
  onOpenNavigation: () => void
  onOpenNotifications: () => void
  onSearchTasks: (query: string) => void
  trailingAction?: ReactNode
}

export default function WorkspaceTopbar({
  user,
  searchText,
  onSearchTextChange,
  unreadNotificationCount,
  onOpenNavigation,
  onOpenNotifications,
  onSearchTasks,
  trailingAction,
}: WorkspaceTopbarProps) {
  const [uncontrolledSearchText, setUncontrolledSearchText] = useState('')
  const value = searchText ?? uncontrolledSearchText

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onSearchTasks(value.trim())
  }

  function updateSearchText(nextValue: string) {
    if (onSearchTextChange) {
      onSearchTextChange(nextValue)
    } else {
      setUncontrolledSearchText(nextValue)
    }
  }

  return (
    <header className="tasks-topbar workspace-topbar">
      <button
        className="icon-button mobile-menu-button"
        type="button"
        aria-label="Mở menu điều hướng"
        onClick={onOpenNavigation}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      <form className="dashboard-search" role="search" onSubmit={submitSearch}>
        <Search size={18} aria-hidden="true" />
        <input
          type="search"
          aria-label="Tìm công việc"
          placeholder="Tìm công việc của bạn..."
          value={value}
          onChange={(event) => updateSearchText(event.target.value)}
        />
        <button type="submit" aria-label="Tìm công việc">
          <ArrowRight size={17} />
        </button>
      </form>
      <div className="dashboard-header-actions">
        {trailingAction && <div className="workspace-topbar-action">{trailingAction}</div>}
        <button
          className="dashboard-header-icon"
          type="button"
          aria-label={
            unreadNotificationCount
              ? `Mở thông báo, ${unreadNotificationCount} thông báo chưa đọc`
              : 'Mở thông báo'
          }
          onClick={onOpenNotifications}
        >
          <Bell size={19} />
          {unreadNotificationCount > 0 && (
            <span className="dashboard-notification-count">{unreadNotificationCount}</span>
          )}
        </button>
        <div className="dashboard-profile">
          <div className="dashboard-profile-avatar" aria-hidden="true">
            {user.displayName.trim().slice(0, 1).toLocaleUpperCase('vi-VN')}
          </div>
          <div>
            <strong>{user.displayName}</strong>
            <span>Không gian cá nhân</span>
          </div>
        </div>
      </div>
    </header>
  )
}
