/* Background notifications carry no case, person, or contribution details. */
const INBOX = new URL("/notifications", self.location.origin).href;
const TAG = "k1nd-activity";

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

async function updateBadge(unread) {
  if (!Number.isSafeInteger(unread) || unread < 0) return;
  try {
    if (unread) await self.navigator.setAppBadge?.(Math.min(unread, 99));
    else await self.navigator.clearAppBadge?.();
  } catch {
    // The operating system may hide or decline app badges.
  }
}

self.addEventListener("push", event => {
  let unread;
  try { unread = event.data?.json()?.unreadCount; } catch { /* Invalid data cannot set a badge. */ }
  event.waitUntil(Promise.all([
    self.registration.showNotification("K1ND.WORLD", {
      body: "Open K1ND.WORLD to check your notifications.",
      icon: "/assets/images/k1nd-icon-192.png",
      badge: "/assets/images/k1nd-notification-badge.png",
      tag: TAG,
    }),
    updateBadge(unread),
  ]));
});

self.addEventListener("notificationclick", event => {
  if (event.notification.tag !== TAG) return;
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
    const inbox = windows.find(client => client.url === INBOX);
    if (inbox) await inbox.focus();
    else await self.clients.openWindow(INBOX);
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type !== "clear-account-notifications") return;
  event.waitUntil((async () => {
    const notifications = await self.registration.getNotifications({tag:TAG});
    notifications.forEach(notification => notification.close());
  })());
});
