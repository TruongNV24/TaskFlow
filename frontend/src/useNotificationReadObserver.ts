import { useEffect, useRef } from 'react'

export function useNotificationReadObserver(
  notificationIds: string[],
  onRead: (ids: string[]) => Promise<void>,
) {
  const markedRef = useRef(new Set<string>())
  const pendingRef = useRef(new Set<string>())

  useEffect(() => {
    if (!('IntersectionObserver' in window)) return

    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const element = entry.target as HTMLElement
          const id = element.dataset.notificationId
          if (!id || markedRef.current.has(id) || pendingRef.current.has(id)) continue

          if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
            if (!timers.has(id)) {
              timers.set(id, setTimeout(() => {
                timers.delete(id)
                pendingRef.current.add(id)
                void onRead([id]).finally(() => pendingRef.current.delete(id))
                markedRef.current.add(id)
              }, 800))
            }
          } else if (timers.has(id)) {
            clearTimeout(timers.get(id))
            timers.delete(id)
          }
        }
      },
      { threshold: [0, 0.6, 1] },
    )

    for (const id of notificationIds) {
      const element = document.querySelector<HTMLElement>(
        `[data-notification-id="${CSS.escape(id)}"]`,
      )
      if (element) observer.observe(element)
    }

    return () => {
      observer.disconnect()
      for (const timer of timers.values()) clearTimeout(timer)
    }
  }, [notificationIds, onRead])
}
