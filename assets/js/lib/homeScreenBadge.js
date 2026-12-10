let state;
let desired = null;
let badgeWrites = Promise.resolve();
let checkedWorker = false;

function tellWorker(message) {
  try { globalThis.navigator?.serviceWorker?.controller?.postMessage(message); }
  catch { /* The worker may have stopped between checks. */ }
}

function queueBadge(unread, force = false) {
  const count = Math.min(unread, 99);
  if (desired === count && !force) return;
  desired = count;
  tellWorker({type:"paint-account-badge", unread:count});
  badgeWrites = badgeWrites.then(async () => {
    if (desired !== count) return;
    try {
      if (count) await globalThis.navigator?.setAppBadge?.(count);
      else await globalThis.navigator?.clearAppBadge?.();
    } catch {
      if (desired === count) desired = null;
    }
  });
}

export function observeBadgeAccount(session) {
  const worker = globalThis.navigator?.serviceWorker;
  if (!checkedWorker && worker?.controller && worker.getRegistration) {
    checkedWorker = true;
    void worker.getRegistration().then(registration => registration?.update()).catch(() => {});
  }
  if (state?.session === session) return;
  const account = session.authenticated && session.user?.personalProfile ? session.user.id : null;
  if (!account || (state?.account && state.account !== account)) {
    tellWorker({type:"clear-account-notifications"});
    queueBadge(0, true);
  }
  state = {session, account, notifications:null, messages:null};
}

export function applyHomeScreenCount(session, category, unread) {
  if (state?.session !== session || !state.account || !Number.isSafeInteger(unread) || unread < 0) return;
  state[category] = unread;
  if (state.notifications !== null && state.messages !== null) {
    queueBadge(Math.min(99, state.notifications) + Math.min(99, state.messages));
  }
}
