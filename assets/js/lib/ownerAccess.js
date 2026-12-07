const EMPTY = Object.freeze({ eligible:false, unlocked:false, expiresAt:null });
let access = { ...EMPTY }, actorKey = null, expiryTimer = null, requestVersion = 0;
const listeners = new Set();

function key(actor) { return actor?.id ? String(actor.id) + ":" + String(actor.handle || "").replace(/^@/, "").toLowerCase() : null; }
export function isOwnerActor(actor) { return !!actor?.id && String(actor.handle || "").replace(/^@/, "").toLowerCase() === "n1m"; }
function expired() { return !!access.expiresAt && Date.parse(access.expiresAt) <= Date.now(); }
function notify() { listeners.forEach(listener => { try { listener({ ...access }); } catch (_) {} }); }
function expire() {
  expiryTimer = null;
  if (access.unlocked && expired()) { access = { ...access, unlocked:false }; notify(); }
}
function apply(status, actor) {
  const nextKey = key(actor);
  const expiresAt = typeof status?.expiresAt === "string" && Number.isFinite(Date.parse(status.expiresAt)) ? status.expiresAt : null;
  const eligible = isOwnerActor(actor) && status?.eligible === true;
  const next = { eligible, unlocked:eligible && status?.unlocked === true && !!expiresAt && Date.parse(expiresAt) > Date.now(), expiresAt:eligible ? expiresAt : null };
  const changed = actorKey !== nextKey || JSON.stringify(access) !== JSON.stringify(next);
  actorKey = nextKey; access = next;
  if (expiryTimer !== null) clearTimeout(expiryTimer);
  expiryTimer = null;
  if (access.unlocked) {
    expiryTimer = setTimeout(expire, Math.min(2147483647, Math.max(0, Date.parse(access.expiresAt) - Date.now())));
    expiryTimer?.unref?.();
  }
  if (changed) notify();
}

// Root session hydration supplies the authenticated actor; changing accounts
// invalidates pending responses. No credentials or grants are persisted here.
export function setOwnerAccess(status, actor = null) { requestVersion++; apply(status, actor); }
export function getOwnerAccess(actor) {
  if (actor && key(actor) !== actorKey) return { ...EMPTY };
  if (access.unlocked && expired()) return { ...access, unlocked:false };
  return { ...access };
}
export function subscribeOwnerAccess(listener) { listeners.add(listener); return () => listeners.delete(listener); }

async function requestAccess(actor, path, payload) {
  if (!isOwnerActor(actor) || (actorKey !== null && actorKey !== key(actor))) throw new Error("Sign in with @n1m to use Owner controls.");
  if (actorKey === null) apply(null, actor);
  const version = ++requestVersion, expectedActor = key(actor);
  // Session hydration imports this module too; defer the request dependency
  // until an action so profile display does not introduce a session cycle.
  const { serverRequest } = await import("../serverPlatform.js?v=4.24.1.brand1");
  if (version !== requestVersion || actorKey !== expectedActor) throw new Error("The signed-in account or owner session changed. Open Owner controls again.");
  const result = await serverRequest(path, payload === undefined ? {} : {
    method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload),
  });
  if (version !== requestVersion || actorKey !== expectedActor) {
    const error = new Error("The signed-in account or owner session changed. Open Owner controls again.");
    error.code = "owner_access_changed";
    throw error;
  }
  if (!result.ownerAccess || typeof result.ownerAccess.eligible !== "boolean" || typeof result.ownerAccess.unlocked !== "boolean")
    throw new Error("The server did not confirm owner access. Try again.");
  apply(result.ownerAccess, actor);
  return getOwnerAccess(actor);
}

export function refreshOwnerAccess(actor) { return requestAccess(actor, "/api/owner/status"); }
export function unlockOwnerAccess(actor, password) {
  if (typeof password !== "string" || !password || password.length > 128) return Promise.reject(new Error("Enter your moderator password."));
  return requestAccess(actor, "/api/owner/unlock", { password });
}
export function lockOwnerAccess(actor) { return requestAccess(actor, "/api/owner/lock", {}); }
