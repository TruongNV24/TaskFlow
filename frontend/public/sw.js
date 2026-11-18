self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { title: 'TaskFlow', body: 'Bạn có thông báo mới.' }
  }

  const title = typeof payload.title === 'string' ? payload.title : 'TaskFlow'
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'Bạn có thông báo mới.',
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    data: { url: typeof payload.url === 'string' ? payload.url : '/' },
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = event.notification.data?.url || '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(url)
          return client.focus()
        }
      }
      return self.clients.openWindow(url)
    }),
  )
})
