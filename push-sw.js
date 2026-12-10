/* Push contains an inbox category. Recheck the opted-in device before displaying its current unread badge. */
const ORIGIN = self.location.origin;
const BADGE = new URL("/api/notifications/push/badge", ORIGIN).href;
const INBOXES = {
  notifications:{path:"/notifications", tag:"k1nd-activity"},
  messages:{path:"/messages", tag:"k1nd-messages"},
};
let accountRevision = 0;
let updates = Promise.resolve();

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

function enqueue(operation) {
  const pending = updates.then(operation);
  updates = pending.catch(() => {});
  return pending;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

async function updateBadge(unread) {
  if (!safeCount(unread)) return;
  try {
    if (unread) await self.navigator.setAppBadge?.(Math.min(unread, 99));
    else await self.navigator.clearAppBadge?.();
  } catch {
    // The operating system may hide or decline app badges.
  }
}

async function currentCounts() {
  try {
    const response = await fetch(BADGE, {credentials:"same-origin", cache:"no-store", redirect:"error"});
    if (!response.ok) return null;
    const counts = await response.json();
    if (counts.ok && safeCount(counts.unreadCount) && safeCount(counts.notificationsUnread) && safeCount(counts.messagesUnread)) {
      return counts;
    }
  } catch { /* A delayed or failed check carries no authoritative badge count. */ }
  return null;
}

self.addEventListener("push", event => {
  let kind = "notifications";
  try { if (event.data?.json()?.kind === "messages") kind = "messages"; } catch { /* Legacy pushes use Notifications. */ }
  const revision = accountRevision;
  // WebKit requires immediate visible presentation for a delivered push.
  const alert = self.registration.showNotification("K1ND.WORLD", {
    body:"Open K1ND.WORLD for an update.",
    icon:"/assets/images/k1nd-icon-192.png",
    badge:"/assets/images/k1nd-notification-badge.png",
    tag:INBOXES[kind].tag,
  });
  const badge = enqueue(async () => {
    await alert.catch(() => {});
    if (revision !== accountRevision) return;
    const counts = await currentCounts();
    if (!counts || revision !== accountRevision) return;
    await updateBadge(counts.unreadCount);
  });
  event.waitUntil(Promise.allSettled([alert, badge]));
});

self.addEventListener("notificationclick", event => {
  const inbox = Object.values(INBOXES).find(item => item.tag === event.notification.tag);
  if (!inbox) return;
  event.notification.close();
  const url = new URL(inbox.path, ORIGIN).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
    const open = windows.find(client => client.url === url);
    if (open) await open.focus();
    else await self.clients.openWindow(url);
  })());
});

self.addEventListener("message", event => {
  if (event.data?.type === "paint-account-badge" && safeCount(event.data.unread)) {
    accountRevision += 1;
    event.waitUntil(enqueue(() => updateBadge(event.data.unread)));
  }
  if (event.data?.type === "clear-account-notifications") {
    accountRevision += 1;
    event.waitUntil(enqueue(async () => {
      for (const {tag} of Object.values(INBOXES)) {
        const notifications = await self.registration.getNotifications({tag});
        notifications.forEach(notification => notification.close());
      }
    }));
  }
});
