export type AppTheme = 'light' | 'dark' | 'system'

export function applyAppTheme(theme: AppTheme) {
  if (theme === 'system') {
    delete document.documentElement.dataset.theme
    return
  }
  document.documentElement.dataset.theme = theme
}
