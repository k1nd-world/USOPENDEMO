import { getServerSession, serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

const ENDPOINT = "/api/notifications/push";

export function deviceNotificationsHtml() {
  return `<section class="device-notifications card card-pad stack" aria-labelledby="device-notifications-title" data-device-notifications>
    <h2 id="device-notifications-title">Device notifications</h2>
    <p role="status" data-device-notification-status>Checking this device…</p>
    <button class="btn btn-ghost" type="button" data-device-notification-toggle hidden></button>
  </section>`;
}

function needsHomeScreen() {
  const appleMobile = /iPhone|iPad|iPod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return appleMobile && !navigator.standalone && !window.matchMedia?.("(display-mode: standalone)").matches;
}

function vapidKey(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{87}$/.test(value)) return null;
  const key = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/") + "="), character => character.charCodeAt(0));
  return key[0] === 4 ? key : null;
}

async function registerPushWorker() {
  const registration = await navigator.serviceWorker.register("/push-sw.js", {scope:"/"});
  if (registration.active) return registration;
  let timer;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Device setup took too long.")), 10000); }),
    ]);
  } finally { clearTimeout(timer); }
}

export function mountDeviceNotifications(section, session) {
  const panel = section.querySelector("[data-device-notifications]");
  if (!panel) return;
  const status = panel.querySelector("[data-device-notification-status]");
  const button = panel.querySelector("[data-device-notification-toggle]");
  const signedIn = () => getServerSession() === session;
  const active = () => panel.isConnected && signedIn();
  let registration, subscription, publicKey;
  let subscribed = false;
  let busy = false;
  let action = null;

  function paint(message, nextAction = null, label = "") {
    if (!active()) return;
    status.textContent = message;
    action = nextAction;
    button.hidden = !nextAction;
    button.disabled = busy;
    button.textContent = label;
  }

  function paintPreference(message) {
    if (subscribed) {
      return paint(message || "On for this device. Alert previews keep your activity private.", "disable", "Turn off device notifications");
    }
    if (Notification.permission === "denied") return paint("Notifications are blocked here. Allow them in your browser or system settings, then reopen this page.");
    if (!publicKey || !registration) return paint(message || "Device notifications are unavailable right now.");
    paint(message || "Get an alert when you have unread activity. Details stay inside K1ND.WORLD.", "enable", "Turn on device notifications");
  }

  async function load() {
    if (busy || !active()) return;
    if (needsHomeScreen()) return paint("On iPhone or iPad, use Add to Home Screen, then open K1ND.WORLD from its app icon.");
    if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
      return paint("This browser doesn’t support device notifications. Your notifications still appear here.");
    }
    busy = true;
    paint("Checking this device…");
    try {
      const settings = await serverRequest(ENDPOINT);
      if (!active()) return;
      publicKey = settings.available ? vapidKey(settings.publicKey) : null;
      if (publicKey || settings.subscribed === true) {
        registration = await registerPushWorker();
        subscription = await registration.pushManager.getSubscription();
      }
      subscribed = settings.subscribed === true;
      paintPreference(subscribed && !subscription
        ? "This device no longer has a browser subscription. Turn off its saved setting to set it up again."
        : "");
    } catch {
      paint("We couldn’t check device notifications. Try again.", "load", "Try again");
    } finally {
      busy = false;
      if (active()) button.disabled = false;
    }
  }

  async function enable() {
    // Safari requires subscribe() to run directly during the user’s tap.
    const result = subscription || await registration.pushManager.subscribe({
      userVisibleOnly:true, applicationServerKey:publicKey,
    });
    if (!signedIn()) return;
    subscription = result;
    const saved = await changePreference("subscribe", {subscription:result.toJSON()});
    if (saved.subscribed !== true) throw new Error("Subscription was not confirmed.");
    subscribed = true;
    paintPreference("Device notifications are on. Alert previews keep your activity private.");
  }

  async function disable() {
    const saved = await changePreference("unsubscribe", subscription ? {endpoint:subscription.endpoint} : {});
    if (saved.subscribed !== false) throw new Error("Unsubscription was not confirmed.");
    subscribed = false;
    if (subscription) {
      try { await subscription.unsubscribe(); subscription = null; } catch { /* The server already stopped delivery. */ }
    }
    paintPreference("Device notifications are off.");
  }

  function changePreference(operation, payload) {
    return serverRequest(`${ENDPOINT}/${operation}`, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(payload),
    });
  }

  button.addEventListener("click", async () => {
    if (busy || !active()) return;
    if (action === "load") { await load(); return; }
    if (!action) return;
    busy = true;
    button.disabled = true;
    const enabling = action === "enable";
    status.textContent = enabling ? "Turning on device notifications…" : "Turning off device notifications…";
    try {
      await (enabling ? enable() : disable());
    } catch {
      paintPreference(enabling ? "Device notifications couldn’t be turned on. Try again." : "Device notifications couldn’t be turned off. Try again.");
    } finally {
      busy = false;
      if (active()) button.disabled = false;
    }
  });
  void load();
}
