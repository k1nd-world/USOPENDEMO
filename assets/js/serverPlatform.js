import { commitSocialSnapshot, getLegacySocialPreferences, hydrateServerIdentity, hydrateServerPlatform, getProfile, useCurrentUser } from "./store.js?v=4.24.1.brand1";
import { clearMemberSafetyCache, replaceMemberReportCache } from "./lib/memberSafety.js";
import { setStaffAccessConfig } from "./lib/staffAccess.js";
import { setOwnerAccess } from "./lib/ownerAccess.js";
import { setSafetyVisibility } from "./lib/safetyVisibility.js";

let session = { authenticated:false, user:null, csrfToken:null, expiresAt:null };

export function getServerSession() { return session; }
export function getCsrfToken() { return session.csrfToken || ""; }

export function syncCurrentAvatar(userId, avatarUrl) {
  if (!session.authenticated || session.user?.id !== userId || useCurrentUser().id !== userId || typeof avatarUrl !== "string") return;
  session.user.avatarUrl = avatarUrl;
  const profile = getProfile(userId);
  if (profile) profile.avatarUrl = avatarUrl;
}

export async function serverRequest(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.method && options.method !== "GET" && session.csrfToken && path !== "/api/auth/login") {
    headers.set("X-K1ND-CSRF", session.csrfToken);
  }
  let response;
  try {
    response = await fetch(path, { credentials:"same-origin", ...options, headers });
  } catch (error) {
    throw new Error("The K1ND.WORLD application service is unavailable. Open the hosted web-service address, not a static-file or Netlify upload.");
  }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404 && !payload.error && path.startsWith("/api/")) {
    throw new Error("This address is serving only the website files. K1ND.WORLD requires its hosted application service for sign-in and moderation.");
  }
  if (!response.ok || !payload.ok) {
    const error = new Error(payload.error || `Server request failed (${response.status})`);
    error.code = payload.code;
    error.status = response.status;
    const retryAfter = Number(payload.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
    throw error;
  }
  return payload;
}

export async function bootstrapServerPlatform() {
  const payload = await serverRequest("/api/platform/bootstrap");
  setStaffAccessConfig(payload);
  session = payload.session || session;
  setOwnerAccess(payload.ownerAccess, session.user);
  replaceMemberReportCache(session.user?.id, payload.myReports);
  setSafetyVisibility(session.user?.id, payload.myReports, payload.mySafetyHidden);
  hydrateServerPlatform(payload);
  hydrateServerIdentity(session.authenticated ? session.user : null);
  if (session.authenticated && payload.social) await restoreDeviceSocialPreferences();
  return payload;
}

export function updateSocialPreference(kind, targetId, active) {
  return serverRequest("/api/social/preferences", { method:"POST", headers:{ "Content-Type":"application/json" },
    body:JSON.stringify({ kind, targetId, active }) });
}

async function restoreDeviceSocialPreferences() {
  const auth = session;
  const actor = auth.user.id;
  const key = `k1nd.social-import.v1:${actor}`;
  try { if (globalThis.localStorage?.getItem(key)) return; } catch (_) { /* Idempotent on the server. */ }
  const preferences = getLegacySocialPreferences(actor);
  if (!preferences.likedPostIds.length && !preferences.followedProfileIds.length) return;
  try {
    const payload = await serverRequest("/api/social/import", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(preferences) });
    if (session !== auth) return;
    commitSocialSnapshot(payload.social, actor);
    globalThis.localStorage?.setItem(key, "1");
  } catch (_) { /* Sign-in still works and migration can retry later. */ }
}

export async function loginServerSession(userId, pin, phoneCode) {
  const payload = await serverRequest("/api/auth/login", {
    method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ userId, pin, phoneCode }),
  });
  return acceptSession(payload);
}

export async function signInWithPasskey(credential, signal) {
  const payload = await serverRequest("/api/auth/passkeys/finish", {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({credential}), signal,
  });
  return acceptSession(payload);
}

async function acceptSession(payload) {
  const auth = { authenticated:true, user:payload.user, csrfToken:payload.csrfToken, expiresAt:payload.expiresAt };
  session = auth;
  setOwnerAccess(payload.ownerAccess, payload.user);
  replaceMemberReportCache(payload.user.id, payload.myReports);
  setSafetyVisibility(payload.user.id, payload.myReports, payload.mySafetyHidden);
  // The guest feed may include either side of a block. Replace that projection
  // before rendering the newly signed-in identity, even if the refresh fails.
  const projection = await serverRequest("/api/platform/bootstrap", {signal:globalThis.AbortSignal?.timeout?.(5000)}).catch(() => null);
  if (session !== auth) return payload;
  const matching = projection?.session?.user?.id === payload.user.id;
  hydrateServerPlatform(matching ? projection : { profiles:[], posts:[], comments:[], feedCursor:null }, false);
  hydrateServerIdentity(payload.user, matching ? projection.social : payload.social);
  if (payload.social) await restoreDeviceSocialPreferences();
  return payload;
}

export async function createPersonalProfile(invitation, handle, password, profile, photo) {
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(Object.assign(
      new Error("We couldn’t read this photo. Choose it again."), {code:"signup_photo"}));
    reader.readAsDataURL(photo);
  });
  const payload = await serverRequest("/api/profile/create", {
    method:"POST", headers:{ "Content-Type":"application/json", "X-K1ND-Profile-Form":"invitation" },
    body:JSON.stringify({ invitation, handle, password, profile, avatar:{type:photo.type, data:dataUrl.split(",", 2)[1]} }),
  });
  return acceptSession(payload);
}

export async function savePersonalProfile(profile) {
  const payload = await serverRequest("/api/profile/save", {
    method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(profile),
  });
  session.user = payload.user;
  hydrateServerIdentity(payload.user);
  return payload.user;
}

function clearClientSession(social = null) {
  session = { authenticated:false, user:null, csrfToken:null, expiresAt:null };
  setOwnerAccess(null, null);
  clearMemberSafetyCache();
  setSafetyVisibility(null);
  hydrateServerIdentity(null, social);
}

async function restorePublicFeed() {
  const guest = session;
  try {
    const payload = await serverRequest("/api/platform/bootstrap");
    if (session === guest && payload.session?.authenticated === false) hydrateServerPlatform(payload);
  } catch {
    // Sign-out has already completed. A later visit can reload the public feed.
  }
}

// Password recovery revokes target sessions on the server. Clear only a matching
// current personal identity; an issuer recovering someone else stays signed in.
export function clearRecoveredSession(handle) {
  const normalized = value => String(value || "").trim().replace(/^@/, "").toLowerCase();
  if (!session.authenticated || !session.user?.personalProfile || useCurrentUser()?.id !== session.user.id || normalized(session.user.handle) !== normalized(handle)) return false;
  clearClientSession();
  void restorePublicFeed();
  return true;
}

export async function logoutServerSession() {
  const payload = await serverRequest("/api/auth/logout", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
  clearClientSession(payload.social);
  await restorePublicFeed();
  return payload;
}

export function getModerationCases() { return serverRequest("/api/cases"); }
export function getEvaluationSummary() { return serverRequest("/api/evaluations/summary"); }
export function updateModerationCase(payload) {
  return serverRequest("/api/cases/update", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}

export function getPilotIntelligence() { return serverRequest("/api/intelligence/summary"); }
export function getSafeguardingSummary() { return serverRequest("/api/safeguarding/summary"); }
export function getPilotEvaluationSummary() { return serverRequest("/api/pilot-evaluations/summary"); }
export function getLearningSummary() { return serverRequest("/api/learning/summary"); }
export function getModelStatus() { return serverRequest("/api/models/status"); }
export function updateSafeguardingIncident(payload) {
  return serverRequest("/api/incidents/update", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function authorizePartnerNotification(payload) {
  return serverRequest("/api/partner-notifications/authorize", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function runPilotEvaluation() {
  return serverRequest("/api/pilot-evaluations/run", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
}
export function createLearningCandidate(payload) {
  return serverRequest("/api/learning/candidates", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function advanceLearningCandidate(payload) {
  return serverRequest("/api/learning/advance", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}

export function getEventCommandSummary() { return serverRequest("/api/event-command/summary"); }
export function updateEventControls(payload) {
  return serverRequest("/api/event-command/controls", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function updateProtectedPerson(payload) {
  return serverRequest("/api/event-command/protection", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function runSecurityRouteDrill(payload) {
  return serverRequest("/api/event-command/delivery-drill", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function requestRestrictedEvidence(payload) {
  return serverRequest("/api/event-command/evidence-access", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function approveRestrictedEvidence(payload) {
  return serverRequest("/api/event-command/evidence-approve", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function runEventReadiness() {
  return serverRequest("/api/event-command/readiness-run", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
}

export function getSafetyIntelligenceSummary() { return serverRequest("/api/safety-intelligence/summary"); }
export function inspectSafetyIntelligence(payload) {
  return serverRequest("/api/safety-intelligence/inspect", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function runSafetyAdversarialGate() {
  return serverRequest("/api/safety-intelligence/adversarial-run", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
}

export function getEventSafetyTwinSummary() { return serverRequest("/api/event-safety-twin/summary"); }
export function runEventSafetyTwin(scenario="match_point_surge") {
  return serverRequest("/api/event-safety-twin/run", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ scenario }) });
}
export function resetEventSafetyTwin() {
  return serverRequest("/api/event-safety-twin/reset", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
}
export function updateEventSafetyTwinControls(payload) {
  return serverRequest("/api/event-safety-twin/controls", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function authorizeEventSafetyTwinPacket(packetId) {
  return serverRequest("/api/event-safety-twin/escalation-authorize", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ packetId }) });
}

export function getLiveMatchRoom() { return serverRequest("/api/live-match-room/summary"); }
export function sendLiveMatchMessage(text, sourceKind="fan_message") {
  return serverRequest("/api/live-match-room/message", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify({ text, sourceKind }) });
}
export function updateLiveMatchPreferences(payload) {
  return serverRequest("/api/live-match-room/preferences", { method:"POST", headers:{ "Content-Type":"application/json" }, body:JSON.stringify(payload) });
}
export function resetLiveMatchRoom() {
  return serverRequest("/api/live-match-room/reset", { method:"POST", headers:{ "Content-Type":"application/json" }, body:"{}" });
}
