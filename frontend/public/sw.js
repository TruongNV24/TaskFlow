self.addEventListener('push', (event) => {
  console.info('[TaskFlow push] received', { hasPayload: Boolean(event.data) })
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    console.warn('[TaskFlow push] payload was not valid JSON')
    payload = { title: 'TaskFlow', body: 'Bạn có thông báo mới.' }
  }

  const title = typeof payload.title === 'string' ? payload.title : 'TaskFlow'
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'Bạn có thông báo mới.',
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    data: { url: typeof payload.url === 'string' ? payload.url : '/' },
  }
  event.waitUntil(
    self.registration.showNotification(title, options)
      .then(() => {
        console.info('[TaskFlow push] showNotification succeeded')
      })
      .catch((error) => {
        console.error('[TaskFlow push] showNotification failed', {
          errorName: typeof error?.name === 'string' ? error.name : 'Error',
        })
      }),
  )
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
    }).catch((error) => {
      console.error('[TaskFlow push] notification click navigation failed', {
        errorName: typeof error?.name === 'string' ? error.name : 'Error',
      })
    }),
  )
})
