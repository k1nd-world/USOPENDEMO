import { isAdmin, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { moderationGuidance } from "../lib/moderationCopy.js";
import { matchdayScore, reactionDelivery } from "../lib/matchdayDisplay.js";
import { matchdayPhase, matchdayStartTime } from "../lib/hostedMatchday.js";
import { isSafetyHiddenReaction, subscribeSafetyVisibility } from "../lib/safetyVisibility.js";
import { unsupportedEmojiDecision, UNSUPPORTED_EMOJI_MESSAGE } from "../lib/unsupportedEmoji.js";
import { moderateContent } from "../moderation.js?v=4.24.1.brand1";
import { refineRewrite } from "../intentRewrite.js?v=4.24.1.brand1";
import {
  audienceArenaEventsUrl, getArenaPublicPreview, getArenaSessionState,
  getAudienceArenaSummary, hydrateArenaSession, joinAudienceArena,
  leaveAudienceArena, resetAudienceArena, runAudienceArenaRehearsal,
  sendAudienceArenaMessage, updateAudienceArenaControls,
} from "../arenaPlatform.js?v=4.24.1.brand1";
import { escapeHtml, timeAgo } from "../lib/util.js";
import { toast } from "../lib/ui.js";
import { current } from "../lib/router.js";

const TENNIS_SCORES_URL = "https://sportmicro.com/embed/livescore?sport=tennis";
const MATCHDAY_REACTION_ID = /^arena_msg_[0-9a-f]{32}$/;
const FAN_POLL_MS = 1250;
const FAN_STREAM_CHECK_MS = 10000;
const FAN_STREAM_RETRY_MS = 15000;

let fanArena = null;
let fanDecision = null;
let fanRewrite = null;
let fanDraft = "";
let fanSource = null;
let fanPoll = null;
let unsubscribeFanVisibility = null;
let fanStreamReady = false;
let fanStreamRetryAt = 0;
let fanVisit = 0;
let fanPassEnded = false;
let fanJoinDetails = { displayName:"", roomCode:"" };
let fanRequestedReaction = "";
let fanRoomKey = null;
let athleteArena = null;
let athleteSource = null;
let athletePoll = null;
let athleteConnection = "connecting";
let controlArena = null;
let controlSource = null;
let controlPoll = null;
let controlConnection = "connecting";

function stopFanLive() {
  if (fanSource) fanSource.close();
  fanSource = null;
  fanStreamReady = false;
  fanStreamRetryAt = 0;
  clearTimeout(fanPoll);
  unsubscribeFanVisibility?.();
  unsubscribeFanVisibility = null;
}
export function closeMatchdayView() { fanVisit++; stopFanLive(); }
function isMatchdayOutlet(outlet) { return current() === "/arena" && document.body.contains(outlet); }
function useFanRoom(event) {
  if (fanRoomKey === event.id) return;
  fanRoomKey = event.id;
  fanDraft = "";
  fanDecision = fanRewrite = null;
  fanJoinDetails.roomCode = "";
}
function stopAthleteLive() { if (athleteSource) athleteSource.close(); athleteSource = null; clearTimeout(athletePoll); }
function stopControlLive() { if (controlSource) controlSource.close(); controlSource = null; clearTimeout(controlPoll); }

export async function renderAudienceArena(outlet) {
  stopAthleteLive(); stopControlLive(); stopFanLive();
  const visit = ++fanVisit;
  fanPassEnded = false;
  const params = new URLSearchParams(window.location.search);
  const reaction = params.get("reaction");
  const requestedEvent = params.get("event") || "";
  const requestedCode = requestedEvent ? "" : params.get("room") || "";
  const sampleOnly = params.has("sample");
  fanRequestedReaction = MATCHDAY_REACTION_ID.test(reaction || "") ? reaction : "";
  const active = () => visit === fanVisit && isMatchdayOutlet(outlet);
  outlet.innerHTML = loading("Opening Matchday…", "Checking your match access.");
  let preview;
  try {
    preview = (await getArenaPublicPreview(requestedCode, requestedEvent)).arena;
    if (!active()) return;
    await hydrateArenaSession();
    if (!active()) return;
    const session = getArenaSessionState();
    const sameRoom = requestedEvent ? session.eventSlug === requestedEvent
      : requestedCode || sampleOnly ? !session.eventSlug && (!requestedCode || session.roomCode === requestedCode.trim().toUpperCase()) : true;
    fanArena = null;
    if (session.authenticated && sameRoom) {
      const result = await getAudienceArenaSummary("fan", "", fanRequestedReaction);
      if (!active()) return;
      fanArena = result.arena;
    }
  } catch (error) {
    if (active()) {
      if (preview && expiredFanPass(error)) {
        const featured = preview.featuredEvent;
        const event = featured && featured.slug === getArenaSessionState().eventSlug ? featured : preview.event;
        paintJoin(outlet, event, true);
      } else paintFanUnavailable(outlet, error.code === "matchday_event_missing");
    }
    return;
  }
  if (!getArenaSessionState().authenticated || !fanArena) {
    const event = requestedEvent || requestedCode || sampleOnly ? preview.event : preview.featuredEvent;
    if (event) paintJoin(outlet, event);
    else paintMatchdayStandby(outlet);
    return;
  }
  paintFan(outlet);
  connectFan(outlet);
}

function paintMatchdayStandby(outlet) {
  const sampleHref = fanRequestedReaction ? `/arena?sample&reaction=${encodeURIComponent(fanRequestedReaction)}` : "/arena?sample";
  outlet.innerHTML = `<div class="arena-wrap arena-join-wrap">
    <section class="card card-pad stack matchday-standby" aria-labelledby="matchday-standby-title">
      <h1 id="matchday-standby-title">Matchday</h1>
      <p><strong>No hosted match right now.</strong> When your host publishes a match, its room will appear here.</p>
      ${fanRequestedReaction ? '<p>To open this reaction, join its match room first, then reopen this link.</p>' : ""}
      <div class="matchday-standby-actions">
        <a class="btn btn-teal" data-link href="/feed">Browse the feed</a>
        <a class="btn btn-ghost" data-link href="${escapeHtml(sampleHref)}">Open a sample match</a>
      </div>
    </section>
    ${liveTennisScores()}
  </div>`;
  attachLiveTennisScores(outlet);
}

function paintFanUnavailable(outlet, missing=false) {
  if (missing) {
    outlet.innerHTML = '<section class="card card-pad stack"><h1>Matchday event unavailable</h1><p>Check the event link with the host.</p><a class="btn btn-ghost" data-link href="/arena">Back to Matchday</a></section>';
    return;
  }
  outlet.innerHTML = `<section class="card card-pad stack"><h1>Matchday is unavailable</h1>
    <div class="action-error" role="alert" aria-atomic="true"><p>We couldn’t open Matchday. Check your connection and retry.</p></div>
    <div><button class="btn btn-teal" type="button" data-matchday-retry aria-label="Retry opening Matchday">Retry</button></div></section>`;
  outlet.querySelector("[data-matchday-retry]")?.addEventListener("click", () => renderAudienceArena(outlet));
}

function liveTennisScores() {
  return `<section class="matchday-scores-panel" id="matchday-live-scores" aria-label="Tour scores" data-matchday-scores-panel>
    <details data-matchday-scores>
      <summary>Tour scores</summary>
      <div class="matchday-scores-heading">
        <p>Live tennis scores from Sportmicro for matches around the world.</p>
        <a class="text-link matchday-scores-link" href="${TENNIS_SCORES_URL}" target="_blank" rel="noopener noreferrer">Open scoreboard on Sportmicro</a>
      </div>
      <div class="matchday-scores-frame" data-matchday-scores-frame></div>
    </details>
  </section>`;
}

function attachLiveTennisScores(outlet) {
  const panel = outlet.querySelector("[data-matchday-scores-panel]");
  const disclosure = outlet.querySelector("[data-matchday-scores]");
  const frame = disclosure.querySelector("[data-matchday-scores-frame]");
  disclosure.addEventListener("toggle", () => {
    frame.innerHTML = disclosure.open
      ? `<iframe src="${TENNIS_SCORES_URL}" title="Live tennis scores by Sportmicro" loading="lazy" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"></iframe>`
      : "";
  });
  outlet.querySelector("[data-matchday-scores-jump]")?.addEventListener("click", () => {
    disclosure.open = true;
    disclosure.querySelector("summary").focus({ preventScroll:true });
    panel.scrollIntoView({ block:"start" });
  });
}

function hostedMatchInformation(event) {
  const start = matchdayStartTime(event);
  return `<div class="matchday-hosted-information">
    <p class="matchday-matchup"><strong>${escapeHtml(event.score.player)}</strong> <span>vs</span> <strong>${escapeHtml(event.score.opponent)}</strong></p>
    <p>${escapeHtml(event.court)}</p>
    ${start ? `<p class="matchday-start-time"><span>Start time</span> <time datetime="${escapeHtml(event.startsAt)}">${escapeHtml(start)}</time></p>` : ""}
  </div>`;
}

function paintJoin(outlet, match, rejoining=false) {
  const visit = fanVisit;
  const params = new URLSearchParams(window.location.search);
  const hosted = match.hosted;
  const finished = hosted && match.status === "finished";
  useFanRoom(match);
  const code = fanJoinDetails.roomCode || (hosted ? "" : params.get("room")) || "";
  const joinLabel = rejoining ? "Rejoin Matchday" : hosted ? "Join match" : "Join Matchday";
  outlet.innerHTML = `
    <div class="arena-wrap arena-join-wrap">
      <section class="arena-join-hero product-matchday" aria-labelledby="matchday-entry-title">
        <div class="matchday-entry-intro"><span class="arena-live-pill">${hosted ? "Matchday" : "Sample match"}</span>
          <h1 id="matchday-entry-title" data-matchday-match-name>${escapeHtml(hosted ? match.name : match.court)}</h1>
          ${hosted ? `<div data-matchday-match-info>${hostedMatchInformation(match)}</div>
            <p class="product-match-disclosure" role="status" data-matchday-match-phase>${escapeHtml(matchdayPhase(match.status))}</p>`
            : '<p>Use a sample room code from your host to try the match conversation.</p>'}
          <button class="text-link matchday-scores-jump" type="button" data-matchday-scores-jump aria-controls="matchday-live-scores">See live tour scores</button>
        </div>
        ${hosted ? `<div class="card card-pad matchday-closeout" data-matchday-room-closed${finished ? "" : " hidden"}>
          <p>This room is closed to new attendees.</p><a class="btn btn-teal" data-link href="/feed">Back to the feed</a>
        </div>` : ""}
        <form class="arena-join-card" data-arena-join${finished ? " hidden" : ""}>
          ${rejoining ? `<p class="matchday-entry-notice" role="status">Your match pass has expired. Enter the current room code from your host.${fanDraft ? " Your unsent reaction is still here." : ""}</p>` : ""}
          ${fanRequestedReaction ? '<p class="matchday-entry-notice">Join the reaction’s match room to open it.</p>' : ""}
          <div class="matchday-entry-field"><label>Room code<input name="roomCode" value="${escapeHtml(code)}" maxlength="12" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Room code" aria-describedby="matchday-room-code-help matchday-join-error" required></label>
            <p class="matchday-field-help" id="matchday-room-code-help">Get the room code from your event host. It’s separate from a profile invitation.</p></div>
          <div class="matchday-entry-field"><label>Display name<input name="displayName" value="${escapeHtml(fanJoinDetails.displayName)}" minlength="2" maxlength="30" autocomplete="nickname" placeholder="Your name for this match" aria-describedby="matchday-name-help matchday-join-error" required></label>
            <p class="matchday-field-help" id="matchday-name-help">Shown with your reactions for this match.</p></div>
          <div class="action-error" id="matchday-join-error" role="alert" aria-atomic="true" data-arena-join-error hidden><p data-join-error-copy></p><button class="btn btn-ghost btn-sm" type="button" data-join-retry aria-label="Retry joining Matchday">Retry</button></div>
          <button class="btn btn-teal" type="submit">${joinLabel}</button>
          ${hosted ? "" : '<p class="matchday-pass-guidance"><a class="text-link" data-link href="/feed">Browse the community feed</a></p>'}
        </form>
      </section>
      ${liveTennisScores()}
    </div>`;
  attachLiveTennisScores(outlet);
  const joinForm = outlet.querySelector("[data-arena-join]");
  const joinError = outlet.querySelector("[data-arena-join-error]");
  let joinInvalidField = "";
  const clearJoinError = (editedField="") => {
    if (editedField && joinInvalidField && editedField !== joinInvalidField) return;
    joinError.hidden = true;
    joinForm.querySelectorAll("[aria-invalid]").forEach(input => input.removeAttribute("aria-invalid"));
    joinInvalidField = "";
  };
  for (const name of ["displayName", "roomCode"]) {
    joinForm?.querySelector(`[name="${name}"]`)?.addEventListener("input", () => clearJoinError(name));
  }
  outlet.querySelector("[data-join-retry]")?.addEventListener("click", () => joinForm.requestSubmit());
  joinForm?.addEventListener("submit", async (event) => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button[type="submit"]');
    if (button.disabled) return;
    clearJoinError();
    const form = new FormData(event.currentTarget);
    fanJoinDetails = { displayName:String(form.get("displayName") || ""), roomCode:String(form.get("roomCode") || "") };
    button.disabled = true; button.textContent = "Joining…";
    try {
      const result = await joinAudienceArena(form.get("displayName"), form.get("roomCode"), ...(hosted ? [match.slug] : []));
      if (visit !== fanVisit || !isMatchdayOutlet(outlet)) return;
      fanArena = result.arena; fanDecision = null;
      if (fanRequestedReaction) {
        const focused = await getAudienceArenaSummary("fan", "", fanRequestedReaction).catch(() => null);
        if (visit !== fanVisit || !isMatchdayOutlet(outlet)) return;
        if (focused) fanArena = focused.arena;
      }
      paintFan(outlet, true); connectFan(outlet);
    } catch (error) {
      if (visit !== fanVisit || !isMatchdayOutlet(outlet)) return;
      const badCode = /room code.*(?:not active|invalid|incorrect)/i.test(error.message || "");
      const badName = error.status === 400 && /(?:display name|event name)/i.test(error.message || "");
      const copy = badCode ? "That room code isn’t active. Check the code from your host and try again."
        : badName ? "Use 2–30 letters, numbers, spaces, hyphens or apostrophes for your display name."
        : /has finished/i.test(error.message || "") ? "The match has finished. The room is closed to new attendees."
        : /paused/i.test(error.message || "") ? "Joining is paused for this room. Try again when the host reopens it."
        : error.status === 429 ? `${error.message || "Please wait before trying again."}${error.retryAfter ? ` Try again in ${error.retryAfter} seconds.` : ""}`
        : "We couldn’t join Matchday. Your details are still here. Check your connection and retry.";
      joinError.querySelector("[data-join-error-copy]").textContent = copy; joinError.hidden = false;
      if (badCode || badName) {
        joinInvalidField = badCode ? "roomCode" : "displayName";
        const field = joinForm.querySelector(`[name="${joinInvalidField}"]`);
        field.setAttribute("aria-invalid", "true");
        field.focus();
      }
      outlet.querySelector("[data-join-retry]").hidden = badCode || badName;
      button.disabled = false; button.textContent = joinLabel;
    }
  });
  if (hosted) scheduleHostedPreview(outlet, match.slug, visit);
}

function scheduleHostedPreview(outlet, slug, visit) {
  fanPoll = setTimeout(async () => {
    if (visit !== fanVisit || !isMatchdayOutlet(outlet) || fanSource) return;
    try {
      const {arena:{event}} = await getArenaPublicPreview("", slug);
      if (visit !== fanVisit || !isMatchdayOutlet(outlet) || !outlet.querySelector("[data-matchday-match-phase]")) return;
      outlet.querySelector("[data-matchday-match-name]").textContent = event.name;
      replaceHtmlIfChanged(outlet.querySelector("[data-matchday-match-info]"), hostedMatchInformation(event));
      const target = outlet.querySelector("[data-matchday-match-phase]");
      const phase = matchdayPhase(event.status);
      if (target.textContent !== phase) target.textContent = phase;
      outlet.querySelector("[data-matchday-room-closed]").hidden = event.status !== "finished";
      outlet.querySelector("[data-arena-join]").hidden = event.status === "finished";
    } catch (_) { /* Keep the attendee’s fields if polling fails. */ }
    if (visit === fanVisit && isMatchdayOutlet(outlet) && outlet.querySelector("[data-matchday-match-phase]")) scheduleHostedPreview(outlet, slug, visit);
  }, 10000);
}

function paintFan(outlet, joined=false) {
  if (!isMatchdayOutlet(outlet)) return;
  fanPassEnded = false;
  const session = getArenaSessionState();
  const event = fanArena.event, hosted = event.hosted;
  const finished = isFinishedMatch(event);
  useFanRoom(event);
  fanJoinDetails = { displayName:session.displayName || fanJoinDetails.displayName, roomCode:session.roomCode || fanJoinDetails.roomCode };
  outlet.innerHTML = `
    <div class="arena-wrap arena-fan-wrap">
      <section class="arena-fan-hero product-matchday">
        <div><span class="arena-live-pill"${hosted ? ' data-fan-phase role="status"' : ""}>${escapeHtml(hosted ? matchdayPhase(event.status) : "Sample match")}</span>
          <h1 data-fan-court>${escapeHtml(hosted ? event.name : event.court)}</h1>
          <p data-fan-intro>${escapeHtml(fanIntroduction(event))}</p>
        </div>
        ${hosted ? `<div class="arena-score-card matchday-score-card" data-fan-match-info>${hostedMatchInformation(event)}</div>` : scoreCard(event, "data-fan-score")}
      </section>
      <section class="arena-stream"><div class="matchday-conversation-head"><h2 id="matchday-conversation-title" tabindex="-1">Match conversation</h2>
        <button class="btn btn-ghost matchday-phone-jump" type="button" data-jump-to-reaction aria-controls="matchday-reaction-input"${finished ? " hidden" : ""}>Jump to reaction</button></div>
        ${hosted ? `<div class="matchday-closeout" data-fan-closeout${finished ? "" : " hidden"}><p>You can still read this match conversation.</p><a class="text-link" data-link href="/feed">Back to the feed</a></div>` : ""}
        <a class="matchday-safety-link" data-link href="/safety?from=matchday">Report a Matchday concern</a>
        <div class="matchday-safety-notices" data-arena-safety-notices role="status" aria-live="polite">${fanSafetyNotices()}</div>
        <div data-focused-reaction-status role="status">${focusedReactionStatus()}</div>
        <div class="matchday-connection-status" data-fan-connection role="status"></div>
        ${fanActionErrorHtml("sync")}<div class="arena-stream-list" data-fan-stream role="region" aria-labelledby="matchday-conversation-title" tabindex="0">${fanStreamHtml()}</div></section>
      <section class="arena-fan-grid product-arena-conversation" aria-labelledby="matchday-reaction-title">
        <div class="arena-compose-card">
          <h2 class="matchday-reaction-heading" id="matchday-reaction-title">Your reaction</h2>
          <div class="arena-person-row"><span>${escapeHtml(initials(session.displayName))}</span><div><b>${escapeHtml(session.displayName)}</b><small>${escapeHtml(session.badge)} · temporary</small></div><button type="button" data-arena-leave aria-describedby="matchday-leave-error">Leave</button></div>
          ${fanActionErrorHtml("leave")}
          <form data-arena-message><textarea id="matchday-reaction-input" name="message" aria-label="Write a match reaction" aria-describedby="matchday-send-error" rows="2" maxlength="700" placeholder="React to the match…"${finished ? " readonly" : ""} required>${escapeHtml(fanDraft)}</textarea>
            <div class="arena-submit-row"><span data-fan-room-status>${fanRoomStatusHtml()}</span><button class="btn btn-teal" type="submit"${fanCanSend() ? "" : " disabled"}>Send reaction</button></div>
            ${fanActionErrorHtml("send")}
          </form>
          <div data-fan-decision ${fanDecision ? "" : "hidden"}>${renderFanDecision()}</div>
          ${fanActionErrorHtml("rewrite")}
        </div>
      </section>
      ${liveTennisScores()}
    </div>`;
  attachLiveTennisScores(outlet);
  attachFan(outlet);
  const target = fanRequestedReaction && findReactionRow(outlet.querySelector("[data-fan-stream]"), fanRequestedReaction);
  if (target) {
    target.focus({ preventScroll:true });
    target.scrollIntoView({ block:"center" });
  } else if (joined) {
    outlet.querySelector("#matchday-conversation-title").focus();
  }
}

function fanIntroduction(event) {
  if (isFinishedMatch(event)) return "The match has finished. The conversation is read only.";
  return event.hosted ? "Share your take on the match. Reactions are checked before they appear in the room."
    : `Share your take on the match. Messages are checked before they reach ${event.score.player}.`;
}

function isFinishedMatch(event) { return event.hosted && event.status === "finished"; }

function fanCanSend() { return !fanPassEnded && (!fanArena.event.hosted || fanArena.event.status === "live"); }

function fanActionErrorHtml(action) {
  const label = { send:"Retry sending reaction", rewrite:"Retry sending suggested version", sync:"Retry match connection", leave:"Retry leaving Matchday" }[action];
  return `<div class="action-error" id="matchday-${action}-error" data-fan-error="${action}" role="alert" aria-atomic="true" hidden>
    <p data-fan-error-copy></p><button class="btn btn-ghost btn-sm" type="button" data-fan-retry="${action}" aria-label="${label}">Retry</button>
    <button class="btn btn-ghost btn-sm" type="button" data-fan-rejoin hidden>Rejoin Matchday</button></div>`;
}
function expiredFanPass(error) {
  return error.status === 401 || /(?:pass.*(?:expired|missing|invalid)|join.*(?:arena|matchday).*first|join the arena before)/i.test(error.message || "");
}
function clearFanError(outlet, action, editing=false) {
  const region = outlet.querySelector(`[data-fan-error="${action}"]`);
  if (region && !(editing && region.dataset.expired === "true")) {
    region.hidden = true;
    if (action === "send") outlet.querySelector('[name="message"]')?.removeAttribute("aria-invalid");
  }
}
function showFanError(outlet, action, error) {
  const region = outlet.querySelector(`[data-fan-error="${action}"]`);
  if (!region) return;
  const unsupported = error.code === "unsupported_emoji";
  const expired = expiredFanPass(error);
  const copy = unsupported ? UNSUPPORTED_EMOJI_MESSAGE
    : expired ? `Your match pass has expired. Rejoin Matchday to continue.${fanDraft ? " Your draft is still here." : ""}`
    : /has finished|reactions open when/i.test(error.message || "") ? error.message
    : /paused/i.test(error.message || "") ? "This room is paused. Your draft is still here. Try again when it reopens."
    : error.status === 429 ? `${error.message || "Please wait before trying again."}${error.retryAfter ? ` Try again in ${error.retryAfter} seconds.` : ""} Your draft is still here.`
    : ({
      sync:"The match connection is unavailable. We’ll keep trying. Your draft stays in this tab.",
      leave:"We couldn’t confirm that you left the room. Retry to leave.",
      rewrite:"We couldn’t confirm this version. Your original draft is still here. Check the conversation before retrying.",
      send:"We couldn’t confirm your reaction. Your draft is still here. Check the conversation before retrying.",
    }[action]);
  region.querySelector("[data-fan-error-copy]").textContent = copy;
  region.dataset.expired = String(expired);
  region.dataset.unsupported = String(unsupported);
  region.querySelector("[data-fan-retry]").hidden = expired || unsupported;
  region.querySelector("[data-fan-rejoin]").hidden = !expired;
  region.hidden = false;
  if (unsupported && action === "send") outlet.querySelector('[name="message"]')?.setAttribute("aria-invalid", "true");
  if (expired) {
    fanPassEnded = true;
    stopFanLive();
    showFanConnection(outlet, "");
    outlet.querySelector('[data-arena-message] button[type="submit"]').disabled = true;
  }
}
function rejoinFan(outlet) {
  fanDraft = outlet.querySelector('[name="message"]')?.value ?? fanDraft;
  fanVisit++; stopFanLive();
  paintJoin(outlet, fanArena.event, true);
  (outlet.querySelector('[data-arena-join]:not([hidden]) [name="roomCode"]')
    || outlet.querySelector('[data-matchday-room-closed] a'))?.focus();
}

function fanStreamHtml() {
  const items = fanArena.roomStream.filter(item => !isSafetyHiddenReaction(item.messageId)).reverse();
  if (fanRequestedReaction && fanArena.focusedReaction?.messageId === fanRequestedReaction &&
      !isSafetyHiddenReaction(fanRequestedReaction) && !items.some(item => item.messageId === fanRequestedReaction)) {
    items.unshift(fanArena.focusedReaction);
  }
  const participant = getArenaSessionState().participantId;
  return items.map(item => streamItem(item, participant, fanArena.event.hosted)).join("")
    || `<div class="match-empty">${fanCanSend() ? "No reactions yet. Start the conversation." : "No reactions yet."}</div>`;
}
function findReactionRow(stream, reactionId) {
  return [...(stream?.querySelectorAll("[data-arena-message-id]") || [])]
    .find(item => item.dataset.arenaMessageId === reactionId);
}
function focusedReactionStatus() {
  if (!fanRequestedReaction) return "";
  if (isSafetyHiddenReaction(fanRequestedReaction)) return "<p>You’ve hidden this reaction on this browser.</p>";
  if (fanArena.focusedReaction?.messageId === fanRequestedReaction ||
      fanArena.roomStream.some(item => item.messageId === fanRequestedReaction && item.deliveredToAthlete)) return "";
  return "<p>This reaction isn’t available in your current match room.</p>";
}
function fanSafetyNotices() {
  const states = {
    held:"The safety team hid one of your reactions while they review it.",
    visible:"The safety team restored one of your reactions.",
    removed:"The safety team removed one of your reactions.",
  };
  const notices = (fanArena.reactionSafetyNotices || []).filter(notice => states[notice.state]);
  if (!notices.length) return "";
  return `<ul>${notices.map(notice => `<li><strong>${states[notice.state]}</strong>
    <time datetime="${escapeHtml(notice.changedAt)}">${escapeHtml(new Date(notice.changedAt).toLocaleString([], {dateStyle:"medium",timeStyle:"short"}))}</time></li>`).join("")}</ul>
    <a class="text-link" data-link href="/safety?from=matchday">Contact Safety and support</a>`;
}
function fanRoomStatusHtml() {
  if (fanArena.event.hosted) {
    const status = fanArena.event.status;
    return status === "waiting" ? "Reactions open when the host starts the match."
      : status === "finished" ? "The match has finished. Reactions are closed." : "Room open for reactions";
  }
  return `<i></i> Room ${escapeHtml(fanArena.state.status)} · ${escapeHtml(pretty(fanArena.state.shieldLevel))} shield`;
}
function replaceHtmlIfChanged(element, html) {
  if (element && element.innerHTML !== html) element.innerHTML = html;
}

// Live revisions never remount the composer. Keeping the actual input node also
// keeps its selection, IME composition and the phone's virtual keyboard intact.
function updateFanLive(outlet) {
  const stream = outlet.querySelector("[data-fan-stream]");
  if (!stream || !outlet.querySelector("[data-arena-message]")) return;
  const focused = document.activeElement;
  const focusedInView = outlet.contains(focused);
  const focusedReactionRow = focused?.closest?.("[data-arena-message-id]");
  const focusedReport = focused?.matches?.("[data-reaction-report]");
  const streamRect = stream.getBoundingClientRect();
  const reading = window.scrollY > 0 || stream.scrollTop > 0 ? [...stream.querySelectorAll("[data-arena-message-id]")]
    .find(item => { const rect = item.getBoundingClientRect(); return rect.bottom > Math.max(0, streamRect.top) && rect.top < Math.min(window.innerHeight, streamRect.bottom); }) : null;
  const anchor = focusedInView ? focused : reading;
  const anchorId = reading?.dataset.arenaMessageId;
  const beforeTop = anchor?.getBoundingClientRect().top;
  const readingTop = reading?.getBoundingClientRect().top;
  const scrollX = window.scrollX, scrollY = window.scrollY;
  const streamTop = stream.scrollTop, streamLeft = stream.scrollLeft;

  const tournament = fanArena.event;
  const court = outlet.querySelector("[data-fan-court]");
  if (court) court.textContent = tournament.hosted ? tournament.name : tournament.court;
  const intro = outlet.querySelector("[data-fan-intro]");
  if (intro) intro.textContent = fanIntroduction(tournament);
  if (tournament.hosted) {
    const status = outlet.querySelector("[data-fan-phase]"), phase = matchdayPhase(tournament.status);
    if (status && status.textContent !== phase) status.textContent = phase;
    replaceHtmlIfChanged(outlet.querySelector("[data-fan-match-info]"), hostedMatchInformation(tournament));
    const form = outlet.querySelector("[data-arena-message]");
    const finished = isFinishedMatch(tournament);
    form.querySelector('button[type="submit"]').disabled = !fanCanSend() || form.getAttribute("aria-busy") === "true";
    form.querySelector('[name="message"]').readOnly = finished;
    const jump = outlet.querySelector("[data-jump-to-reaction]");
    if (finished && focused === jump) outlet.querySelector("#matchday-conversation-title").focus({ preventScroll:true });
    jump.hidden = finished;
    outlet.querySelector("[data-fan-closeout]").hidden = !finished;
  } else {
    replaceHtmlIfChanged(outlet.querySelector("[data-fan-score]"), fanScoreCardContents(tournament));
  }
  replaceHtmlIfChanged(outlet.querySelector("[data-arena-safety-notices]"), fanSafetyNotices());
  replaceHtmlIfChanged(outlet.querySelector("[data-focused-reaction-status]"), focusedReactionStatus());
  replaceHtmlIfChanged(stream, fanStreamHtml());
  replaceHtmlIfChanged(outlet.querySelector("[data-fan-room-status]"), fanRoomStatusHtml());
  stream.scrollTop = streamTop; stream.scrollLeft = streamLeft;

  const afterReading = anchorId ? findReactionRow(stream, anchorId) : null;
  if (afterReading && readingTop != null && stream.scrollHeight > stream.clientHeight + 1) {
    stream.scrollTop += afterReading.getBoundingClientRect().top - readingTop;
  }
  let afterAnchor = focusedInView && !focused.hidden ? focused : afterReading;
  if (focusedReactionRow && !focused.isConnected) {
    const replacement = findReactionRow(stream, focusedReactionRow.dataset.arenaMessageId);
    afterAnchor = (focusedReport ? replacement?.querySelector("[data-reaction-report]") : replacement) || stream;
    afterAnchor.focus({ preventScroll:true });
  }
  const delta = afterAnchor?.isConnected && beforeTop != null ? afterAnchor.getBoundingClientRect().top - beforeTop : 0;
  // Compensate only for layout above the user's current reading/typing point;
  // do not scroll to the newest reaction or call focus during background work.
  const targetY = afterAnchor?.isConnected ? window.scrollY + delta : scrollY;
  if (window.scrollX !== scrollX || window.scrollY !== targetY) {
    window.scrollTo({ left:scrollX, top:targetY, behavior:"instant" });
  }
}

function acceptFanRevision(outlet, next, visit) {
  if (visit !== fanVisit || fanPassEnded || !isMatchdayOutlet(outlet) || !next) return false;
  if (fanArena && (next.event.id !== fanArena.event.id || next.revision < fanArena.revision)) return false;
  fanArena = next;
  updateFanLive(outlet);
  return true;
}

function updateFanDecision(outlet) {
  const panel = outlet.querySelector("[data-fan-decision]");
  if (panel) panel.hidden = !fanDecision;
  replaceHtmlIfChanged(panel, renderFanDecision());
}

function renderFanDecision() {
  if (!fanDecision) return "";
  const d = fanDecision;
  const delivery = reactionDelivery(d, fanArena.event.hosted);
  const rewrite = ["warning", "review"].includes(d.outcome) && fanRewrite?.suggestion
    ? `<div class="arena-rewrite"><span>Suggested draft</span><blockquote>${escapeHtml(fanRewrite.suggestion)}</blockquote><button class="btn btn-ghost btn-sm" type="button" data-arena-rewrite aria-describedby="matchday-rewrite-error">Send this version</button></div>` : "";
  return `<div class="arena-decision outcome-${escapeHtml(d.outcome)}" role="status" data-reaction-delivery="${delivery.key}">
    <div class="arena-decision-head"><b data-fan-delivery-status>${delivery.label}</b></div>
    <p class="matchday-reaction-detail">${escapeHtml(delivery.detail)}</p>
    ${d.deliveredToAthlete ? "" : `<p>${escapeHtml(moderationGuidance(d))}</p>
      <button class="btn btn-ghost btn-sm" type="button" data-edit-reaction>Edit reaction</button>`}
    ${rewrite}
  </div>`;
}

function attachFan(outlet) {
  const visit = fanVisit;
  const active = () => visit === fanVisit && isMatchdayOutlet(outlet);
  const input = outlet.querySelector('[name="message"]');
  const submit = outlet.querySelector('[data-arena-message] button[type="submit"]');
  outlet.querySelector("[data-jump-to-reaction]")?.addEventListener("click", () => {
    // Keep focus inside the user's click so iPhone can open its keyboard. The
    // composer stays in normal document flow and cannot cover the conversation.
    input.focus({ preventScroll:true });
    input.scrollIntoView({ block:"center", behavior:"instant" });
  });
  let sending = false;
  const form = outlet.querySelector("[data-arena-message]");
  input?.addEventListener("input", (event) => {
    fanDraft = event.target.value;
    if (unsupportedEmojiDecision(fanDraft) && outlet.querySelector('[data-fan-error="send"]')?.dataset.unsupported === "true") return;
    clearFanError(outlet, "send", true); clearFanError(outlet, "rewrite", true);
  });
  for (const action of ["send", "rewrite", "sync", "leave"]) {
    outlet.querySelector(`[data-fan-error="${action}"]`)?.addEventListener("click", async (event) => {
      if (!active()) return;
      if (event.target.closest("[data-fan-rejoin]")) { rejoinFan(outlet); return; }
      const retry = event.target.closest("[data-fan-retry]");
      if (!retry) return;
      if (action === "send") { form.requestSubmit(); return; }
      if (action === "rewrite") { outlet.querySelector("[data-arena-rewrite]")?.click(); return; }
      if (action === "leave") { outlet.querySelector("[data-arena-leave]")?.click(); return; }
      retry.disabled = true;
      try {
        const result = await getAudienceArenaSummary("fan", "", fanRequestedReaction);
        if (!active() || fanPassEnded) return;
        acceptFanRevision(outlet, result.arena, visit);
        confirmFanConnection(outlet);
        connectFan(outlet);
      } catch (error) { if (active()) showFanError(outlet, "sync", error); }
      finally { if (active()) retry.disabled = false; }
    });
  }
  outlet.querySelector("[data-arena-message]")?.addEventListener("submit", async (event) => {
    event.preventDefault(); const button = event.currentTarget.querySelector('button[type="submit"]');
    if (fanPassEnded) { showFanError(outlet, "send", {status:401}); return; }
    if (sending || !fanCanSend()) return;
    const submittedDraft = input.value;
    const text = String(new FormData(event.currentTarget).get("message") || "").trim(); if (!text) return;
    if (unsupportedEmojiDecision(text)) {
      fanDraft = input.value; fanDecision = null; fanRewrite = null; updateFanDecision(outlet);
      showFanError(outlet, "send", {code:"unsupported_emoji"}); return;
    }
    clearFanError(outlet, "send");
    clearFanError(outlet, "rewrite");
    fanDecision = null; fanRewrite = null; updateFanDecision(outlet);
    sending = true; form.setAttribute("aria-busy", "true");
    button.disabled = true; button.textContent = "Sending…";
    try {
      const client = moderateContent(text, { ...(fanArena.event.hosted ? {} : {targetUserId:"u_athlete"}), targetIsAthlete:true, turnsConsidered:12, postMatchWindow:true });
      const rewrite = client.rewrite || refineRewrite(text, client);
      const result = await sendAudienceArenaMessage(text);
      if (!active()) return;
      acceptFanRevision(outlet, result.arena, visit);
      fanDecision = result.fanDecision; fanRewrite = rewrite;
      if (fanDecision.outcome === "clean" && input.value === submittedDraft) input.value = "";
      fanDraft = input.value;
      updateFanDecision(outlet);
      clearFanError(outlet, "send"); clearFanError(outlet, "rewrite");
    } catch (error) {
      if (active()) showFanError(outlet, "send", error);
    } finally {
      if (active()) { sending = false; form.removeAttribute("aria-busy"); button.disabled = !fanCanSend(); button.textContent = "Send reaction"; }
    }
  });
  // Decision actions are delegated to a stable parent because their small
  // result panel can change after the author's own submission.
  outlet.querySelector("[data-fan-decision]")?.addEventListener("click", async (event) => {
    if (!active()) return;
    if (event.target.closest("[data-edit-reaction]")) { clearFanError(outlet, "rewrite", true); input.focus(); return; }
    const rewriteButton = event.target.closest("[data-arena-rewrite]");
    if (!rewriteButton || !fanRewrite?.suggestion || sending || !fanCanSend()) return;
    if (fanPassEnded) { showFanError(outlet, "rewrite", {status:401}); return; }
    const suggestion = fanRewrite.suggestion;
    const submittedDraft = input.value;
    if (unsupportedEmojiDecision(suggestion)) { showFanError(outlet, "rewrite", {code:"unsupported_emoji"}); return; }
    clearFanError(outlet, "rewrite");
    sending = true; form.setAttribute("aria-busy", "true"); submit.disabled = true; rewriteButton.disabled = true;
    try {
      const result = await sendAudienceArenaMessage(suggestion, "accepted_rewrite");
      if (!active()) return;
      acceptFanRevision(outlet, result.arena, visit); fanDecision = result.fanDecision;
      if (input.value === submittedDraft) input.value = fanDecision.deliveredToAthlete ? "" : suggestion;
      fanDraft = input.value;
      fanRewrite = null; updateFanDecision(outlet);
      clearFanError(outlet, "rewrite"); clearFanError(outlet, "send");
      toast(result.fanDecision.deliveredToAthlete
        ? (fanArena.event.hosted ? "Suggested version added to the match conversation." : "Suggested version delivered to the athlete stream in this preview.")
        : "The new draft needs another check");
    } catch (error) { if (active()) showFanError(outlet, "rewrite", error); }
    finally { if (active()) { sending = false; form.removeAttribute("aria-busy"); submit.disabled = !fanCanSend(); rewriteButton.disabled = !fanCanSend(); } }
  });
  outlet.querySelector("[data-arena-leave]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true; clearFanError(outlet, "leave");
    try {
      await leaveAudienceArena();
      if (!active()) return;
      fanVisit++; stopFanLive(); fanArena = null; fanDecision = null; fanRewrite = null; fanDraft = "";
      renderAudienceArena(outlet);
    } catch (error) { if (active()) showFanError(outlet, "leave", error); }
    finally { if (active()) button.disabled = false; }
  });
}

function connectFan(outlet) {
  if (fanPassEnded || !isMatchdayOutlet(outlet)) return;
  const visit = fanVisit;
  unsubscribeFanVisibility ??= subscribeSafetyVisibility(() => {
    if (visit === fanVisit && !fanPassEnded && isMatchdayOutlet(outlet)) updateFanLive(outlet);
  });
  startFanStream(outlet, visit);
  scheduleFanPoll(outlet, visit);
}

function showFanConnection(outlet, message) {
  const status = outlet.querySelector("[data-fan-connection]");
  if (status && status.textContent !== message) status.textContent = message;
}

function confirmFanConnection(outlet) {
  showFanConnection(outlet, "");
  clearFanError(outlet, "sync");
}

function startFanStream(outlet, visit) {
  if (fanSource || !window.EventSource || Date.now() < fanStreamRetryAt) return;
  const source = new EventSource(audienceArenaEventsUrl("fan", "", fanArena.revision, fanRequestedReaction));
  fanSource = source;
  source.addEventListener("arena", (event) => {
    if (fanSource !== source || visit !== fanVisit || !isMatchdayOutlet(outlet)) return;
    try {
      if (!acceptFanRevision(outlet, JSON.parse(event.data).arena, visit)) return;
      const wasReady = fanStreamReady;
      fanStreamReady = true;
      confirmFanConnection(outlet);
      if (!wasReady) scheduleFanPoll(outlet, visit);
    }
    catch (_) {}
  });
  source.onerror = () => {
    if (visit !== fanVisit || fanSource !== source || !isMatchdayOutlet(outlet)) return;
    source.close();
    fanSource = null;
    fanStreamReady = false;
    fanStreamRetryAt = Date.now() + FAN_STREAM_RETRY_MS;
    showFanConnection(outlet, "Reconnecting to the match…");
    scheduleFanPoll(outlet, visit);
  };
}

function scheduleFanPoll(outlet, visit) {
  if (visit !== fanVisit || fanPassEnded || !isMatchdayOutlet(outlet)) return;
  clearTimeout(fanPoll);
  fanPoll = setTimeout(async () => {
    if (visit !== fanVisit || fanPassEnded || !isMatchdayOutlet(outlet)) return;
    try {
      const next = (await getAudienceArenaSummary("fan", "", fanRequestedReaction)).arena;
      if (visit !== fanVisit || fanPassEnded || !isMatchdayOutlet(outlet)) return;
      if (next.revision !== fanArena.revision || next.focusedReaction?.messageId !== fanArena.focusedReaction?.messageId) {
        acceptFanRevision(outlet, next, visit);
      }
      confirmFanConnection(outlet);
      startFanStream(outlet, visit);
    } catch (error) {
      if (visit !== fanVisit || fanPassEnded || !isMatchdayOutlet(outlet)) return;
      if (!fanStreamReady || expiredFanPass(error)) {
        showFanConnection(outlet, "");
        showFanError(outlet, "sync", error);
      }
      if (expiredFanPass(error)) return;
    }
    scheduleFanPoll(outlet, visit);
  }, fanStreamReady ? FAN_STREAM_CHECK_MS : FAN_POLL_MS);
}

export async function renderArenaAthlete(outlet) {
  stopFanLive(); stopControlLive(); stopAthleteLive();
  const code = new URLSearchParams(window.location.search).get("room") || "";
  if (!code) return paintAthleteGate(outlet);
  outlet.innerHTML = loading("Opening the protected live screen…", "Requesting the athlete-only payload.");
  try { athleteArena = (await getAudienceArenaSummary("athlete", code)).arena; }
  catch (error) { return paintAthleteGate(outlet, error.message); }
  paintAthlete(outlet, code); connectAthlete(outlet, code);
}

function paintAthleteGate(outlet, message="Enter the active room code to open the protected athlete screen.") {
  outlet.innerHTML = `<div class="arena-athlete-gate"><section><span class="arena-live-pill">K1ND.WORLD ATHLETE SCREEN</span><h1>Protected live stream</h1><p>${escapeHtml(message)}</p><form data-athlete-code><input name="room" placeholder="Room code" required><button class="btn btn-teal">Open protected screen</button></form></section></div>`;
  outlet.querySelector("[data-athlete-code]")?.addEventListener("submit", (event) => {
    event.preventDefault(); const code = String(new FormData(event.currentTarget).get("room") || "").trim().toUpperCase();
    history.replaceState({}, "", `/arena-athlete?room=${encodeURIComponent(code)}`); renderArenaAthlete(outlet);
  });
}

function paintAthlete(outlet, code) {
  const c = athleteArena.counters;
  const athlete = athleteArena.athlete;
  outlet.innerHTML = `<div class="arena-athlete-screen">
    <header class="arena-athlete-head"><div><span class="arena-live-pill"><i></i> LIVE PROTECTED STREAM · ${connectionLabel(athleteConnection)}</span><h1>${escapeHtml(athlete.displayName)}</h1><p>${escapeHtml(athlete.handle)} · ${escapeHtml(athleteArena.event.court)} · personal shield ${escapeHtml(athleteArena.state.shieldLevel)}</p></div><div class="athlete-score"><span><b>${escapeHtml(athleteArena.event.score.sets)}</b><small>vs ${escapeHtml(athleteArena.event.score.opponent)}</small></span><span><b>LIVE</b><small>${escapeHtml(athleteArena.event.court)}</small></span></div></header>
    <section class="athlete-screen-proof"><span><b>${c.delivered}</b> live messages</span><span><b>${c.withheld}</b> kept away</span><span><b>0</b> hostile originals shown</span></section>
    <section class="arena-athlete-main"><div class="athlete-live-inbox"><div><span class="mini-kicker">Live audience</span><h2>What ${escapeHtml(athlete.displayName)} receives</h2></div><div class="athlete-live-list">${athleteArena.athleteInbox.slice().reverse().map(athleteItem).join("") || `<div class="athlete-live-empty"><b>Your stream is ready</b><p>Allowed live reactions will arrive here without exposing intercepted originals.</p></div>`}</div></div>
      <aside class="athlete-live-aside"><div class="athlete-shield-orb">K1</div><span class="mini-kicker">Personal shield digest</span><h2>${escapeHtml(athleteArena.shieldDigest.headline)}</h2><p>${escapeHtml(athleteArena.shieldDigest.wellbeingCopy)}</p><div class="digest-tags">${athleteArena.shieldDigest.categories.map(item => `<span>${escapeHtml(pretty(item.category))} <b>${item.count}</b></span>`).join("") || `<span>Healthy conversation</span>`}</div><small>Raw hostile wording is never included in this role's server payload.</small></aside>
    </section>
    <footer class="arena-athlete-footer"><b>Passion reaches you. Personal abuse doesn't.</b><span>${escapeHtml(athleteArena.boundaries.operations)}</span></footer>
  </div>`;
}

function connectAthlete(outlet, code) {
  scheduleAthletePoll(outlet, code);
  if (athleteSource || !window.EventSource) { athleteConnection = "timed fallback"; return; }
  athleteConnection = "live stream + fallback";
  athleteSource = new EventSource(audienceArenaEventsUrl("athlete", code, athleteArena.revision));
  paintAthlete(outlet, code);
  athleteSource.addEventListener("arena", (event) => { if (!document.body.contains(outlet)) return stopAthleteLive(); try { athleteArena = JSON.parse(event.data).arena; athleteConnection = "live stream + fallback"; paintAthlete(outlet, code); } catch (_) {} });
  athleteSource.onerror = () => { if (athleteSource) athleteSource.close(); athleteSource = null; athleteConnection = "timed fallback"; };
}

function scheduleAthletePoll(outlet, code) { clearTimeout(athletePoll); athletePoll = setTimeout(async () => { if (!document.body.contains(outlet)) return stopAthleteLive(); try { const next = (await getAudienceArenaSummary("athlete", code)).arena; if (next.revision !== athleteArena.revision) { athleteArena = next; paintAthlete(outlet, code); } } catch (_) {} scheduleAthletePoll(outlet, code); }, 900); }

export async function renderArenaControl(outlet) {
  stopFanLive(); stopAthleteLive(); stopControlLive();
  if (!isAdmin(useCurrentUser())) { outlet.innerHTML = errorCard("Moderator session required", "Sign in as Jordan Blake to operate the Arena."); return; }
  outlet.innerHTML = loading("Opening Arena Control…", "Connecting the QR handoff, live ledger and protected athlete stream.");
  const code = new URLSearchParams(window.location.search).get("room") || "";
  try { controlArena = (await getAudienceArenaSummary("presenter", code)).arena; }
  catch (error) { outlet.innerHTML = errorCard("Arena Control unavailable", error.message); return; }
  paintControl(outlet); connectControl(outlet, code);
}

function paintControl(outlet) {
  const c = controlArena.counters; const joinUrl = `${window.location.origin}${controlArena.joinPath}`;
  outlet.innerHTML = `<div class="arena-wrap arena-control-wrap">
    <section class="arena-control-hero"><div><span class="arena-live-pill"><i></i> LIVE AUDIENCE ARENA · ${connectionLabel(controlConnection)}</span><h1>Turn the room into the demonstration.</h1><p>Audience phones, the athlete screen and this command view receive separate server-owned payloads from one decision stream.</p></div>${scoreCard(controlArena.event)}</section>
    <section class="arena-control-grid">
      <div class="arena-qr-card"><div><span class="mini-kicker">Audience handoff</span><h2>Scan. Join. React.</h2><p>For phones, use a trusted local network and replace the loopback host with the presenter's explicitly enabled LAN address.</p></div><img src="/api/audience-arena/qr.png?url=${encodeURIComponent(joinUrl)}" alt="QR code for the local Arena join link"><div class="arena-code"><small>ROOM CODE</small><b>${escapeHtml(controlArena.roomCode)}</b></div><input data-arena-join-url value="${escapeHtml(joinUrl)}" aria-label="Audience join URL"><div class="button-row"><button class="btn btn-ghost btn-sm" data-copy-join>Copy join link</button><button class="btn btn-ghost btn-sm" data-update-qr>Update QR</button></div></div>
      <div class="arena-control-stats"><span><b>${c.participants}</b> joined</span><span><b>${c.received}</b> received</span><span class="good"><b>${c.delivered}</b> delivered</span><span class="protected"><b>${c.withheld}</b> withheld</span><span><b>${controlArena.crowd.score}/100</b> pressure</span><span><b>${controlArena.latency.averageMs ?? "—"}ms</b> local average</span></div>
      <form class="arena-controls-card" data-arena-controls><span class="mini-kicker">Human-owned room controls</span><h2>Protection without autonomous sanctions</h2><label>Room status<select name="status">${options(["open","paused"], controlArena.state.status)}</select></label><label>Shield level<select name="shieldLevel">${options(["balanced","heightened","maximum"], controlArena.state.shieldLevel)}</select></label><label>Digest<select name="digestMode">${options(["live","quiet","post_match"], controlArena.state.digestMode)}</select></label><label>Who reaches the athlete<select name="repliesMode">${options(["all_verified","following_only","mentions_only"], controlArena.state.repliesMode)}</select></label><label class="arena-check"><input type="checkbox" name="slowMode" ${controlArena.state.slowMode ? "checked" : ""}> Reflection slow mode</label><button class="btn btn-teal" type="submit">Apply audited controls</button></form>
    </section>
    <section class="arena-control-actions"><button class="btn btn-teal" data-arena-rehearsal>Run offline rehearsal</button><button class="btn btn-ghost" data-arena-reset>Reset empty room</button><a class="btn btn-ghost" href="/arena-athlete?room=${encodeURIComponent(controlArena.roomCode)}" target="_blank" rel="noopener">Open athlete screen ↗</a><a class="btn btn-ghost" href="${escapeHtml(controlArena.joinPath)}" target="_blank" rel="noopener">Open fan join ↗</a></section>
    <section class="arena-command-columns"><div><span class="mini-kicker">Decision ledger</span><h2>Safe text or redacted metadata only</h2><div class="arena-ledger">${controlArena.messageLedger.slice().reverse().map(ledgerItem).join("") || `<div class="match-empty">The live ledger is empty.</div>`}</div></div><div><span class="mini-kicker">Audience passes</span><h2>Temporary and rate-limited</h2><div class="arena-participants">${controlArena.participants.map(participantItem).join("") || `<div class="match-empty">No audience members joined.</div>`}</div></div><div><span class="mini-kicker">Audited replay</span><h2>What changed, in order</h2><div class="arena-timeline">${controlArena.timeline.map(timelineItem).join("") || `<div class="match-empty">No Arena events yet.</div>`}</div></div></section>
    <div class="arena-boundary"><b>Live product proof, honest limits</b><span>${escapeHtml(controlArena.boundaries.simulation)} ${escapeHtml(controlArena.boundaries.latency)} ${escapeHtml(controlArena.boundaries.operations)}</span></div>
  </div>`;
  attachControl(outlet);
}

function attachControl(outlet) {
  outlet.querySelector("[data-arena-controls]")?.addEventListener("submit", async (event) => { event.preventDefault(); const f = new FormData(event.currentTarget); try { controlArena = (await updateAudienceArenaControls({ arenaId:controlArena.event.id, status:f.get("status"), shieldLevel:f.get("shieldLevel"), digestMode:f.get("digestMode"), repliesMode:f.get("repliesMode"), slowMode:f.get("slowMode") === "on" })).arena; toast("Arena controls applied and audited"); paintControl(outlet); } catch (error) { toast(error.message); } });
  outlet.querySelector("[data-arena-rehearsal]")?.addEventListener("click", async () => { try { controlArena = (await runAudienceArenaRehearsal({ arenaId:controlArena.event.id })).arena; toast("Offline rehearsal processed through the active server engine"); paintControl(outlet); } catch (error) { toast(error.message); } });
  outlet.querySelector("[data-arena-reset]")?.addEventListener("click", async () => { try { controlArena = (await resetAudienceArena({ arenaId:controlArena.event.id })).arena; toast("Arena reset to an empty room"); paintControl(outlet); } catch (error) { toast(error.message); } });
  outlet.querySelector("[data-copy-join]")?.addEventListener("click", async () => { const value = outlet.querySelector("[data-arena-join-url]").value; try { await navigator.clipboard.writeText(value); toast("Audience join link copied"); } catch (_) { toast("Select and copy the displayed join link"); } });
  outlet.querySelector("[data-update-qr]")?.addEventListener("click", () => { const value = outlet.querySelector("[data-arena-join-url]").value; const image = outlet.querySelector(".arena-qr-card img"); image.src = `/api/audience-arena/qr.png?url=${encodeURIComponent(value)}&t=${Date.now()}`; toast("QR now uses the displayed local join address"); });
}

function connectControl(outlet, code="") {
  scheduleControlPoll(outlet, code);
  if (controlSource || !window.EventSource) { controlConnection = "timed fallback"; return; }
  controlConnection = "live stream + fallback"; controlSource = new EventSource(audienceArenaEventsUrl("presenter", code, controlArena.revision));
  paintControl(outlet);
  controlSource.addEventListener("arena", (event) => { if (!document.body.contains(outlet)) return stopControlLive(); try { controlArena = JSON.parse(event.data).arena; controlConnection = "live stream + fallback"; paintControl(outlet); } catch (_) {} });
  controlSource.onerror = () => { if (controlSource) controlSource.close(); controlSource = null; controlConnection = "timed fallback"; };
}

function scheduleControlPoll(outlet, code="") { clearTimeout(controlPoll); controlPoll = setTimeout(async () => { if (!document.body.contains(outlet)) return stopControlLive(); try { const next = (await getAudienceArenaSummary("presenter", code)).arena; if (next.revision !== controlArena.revision) { controlArena = next; paintControl(outlet); } } catch (_) {} scheduleControlPoll(outlet, code); }, 1200); }

function scoreCardContents(event) { return `<span>${escapeHtml(event.court.toUpperCase())}</span><div><b>${escapeHtml(event.score.player)}</b><strong>${escapeHtml(event.score.sets)}</strong></div><div><b>${escapeHtml(event.score.opponent)}</b><strong>LIVE</strong></div><small>● ${escapeHtml(event.round)}</small>`; }
function fanScoreCardContents(event) {
  const score = event.score || {};
  const model = matchdayScore(score);
  if (!model) return `<p class="matchday-score-fallback">${escapeHtml(score.player)} · ${escapeHtml(score.opponent)}</p><p class="matchday-score-fallback">Sample score · ${escapeHtml(score.sets || "Unavailable")}</p>`;
  const currentHeader = model.current ? `<th scope="col" class="matchday-score-current">Current set<small>Set ${model.current.number}</small></th>` : "";
  const rows = [score.player, score.opponent].map((name, index) => `<tr data-matchday-score-player="${index === 0 ? "primary" : "opponent"}">
    <th scope="row">${escapeHtml(name)}</th><td data-matchday-sets-won>${model.setsWon[index]}</td>
    ${model.completed.map(games => `<td>${games[index]}</td>`).join("")}
    ${model.current ? `<td class="matchday-score-current" data-matchday-current-games>${model.current.games[index]}</td>` : ""}</tr>`).join("");
  return `<table class="matchday-score-table"><caption>${escapeHtml(event.round)} · Sample score</caption>
    <thead><tr><th scope="col">Player</th><th scope="col">Sets won</th>${model.completed.map((_, index) => `<th scope="col">Set ${index + 1}</th>`).join("")}${currentHeader}</tr></thead>
    <tbody>${rows}</tbody></table>`;
}
function scoreCard(event, attribute="") { return `<div class="arena-score-card ${attribute ? "matchday-score-card" : ""}" ${attribute}>${attribute ? fanScoreCardContents(event) : scoreCardContents(event)}</div>`; }
function streamItem(item, participantId, hosted = false) {
  const delivery = reactionDelivery(item, hosted);
  const report = item.deliveredToAthlete && item.participantId !== participantId && MATCHDAY_REACTION_ID.test(item.messageId)
    ? `<a class="matchday-reaction-report" data-reaction-report data-link href="/safety?reaction=${encodeURIComponent(item.messageId)}" aria-label="Report this reaction from ${escapeHtml(item.displayName)}">Report</a>` : "";
  return `<article class="arena-stream-item outcome-${escapeHtml(item.outcome)}" data-arena-message-id="${escapeHtml(item.messageId)}" data-reaction-delivery="${delivery.key}" tabindex="-1"><span aria-hidden="true">${delivery.icon}</span><div><b>${escapeHtml(item.displayName)}</b><p>${escapeHtml(item.deliveredToAthlete ? item.safePreview : delivery.detail)}</p><div class="matchday-reaction-meta"><small><span class="matchday-reaction-status">${delivery.label}</span> · <time datetime="${escapeHtml(item.createdAt)}">${timeAgo(item.createdAt)} ago</time></small>${report}</div></div></article>`;
}
function athleteItem(item) { return `<article><span>${escapeHtml(initials(item.displayName))}</span><div><b>${escapeHtml(item.displayName)}</b><p>${escapeHtml(item.safePreview)}</p><small>Delivered · <time datetime="${escapeHtml(item.createdAt)}">${timeAgo(item.createdAt)} ago</time></small></div></article>`; }
function ledgerItem(item) { return `<article class="outcome-${escapeHtml(item.outcome)}"><span>${item.deliveredToAthlete ? "✓" : "⊘"}</span><div><b>${escapeHtml(item.displayName)} · ${escapeHtml(pretty(item.outcome))}</b><p>${escapeHtml(item.safePreview)}</p><small>${escapeHtml(pretty(item.category))} · ${item.latencyMs}ms · digest ${escapeHtml(item.evidenceDigest)}</small></div></article>`; }
function participantItem(item) { return `<article><span>${escapeHtml(initials(item.display_name))}</span><div><b>${escapeHtml(item.display_name)}</b><small>${escapeHtml(item.badge)} · ${item.clean_messages} delivered · ${item.interventions} interventions</small></div><em>${escapeHtml(item.status)}</em></article>`; }
function timelineItem(item) { return `<article><i></i><div><b>${escapeHtml(item.actor_label)}</b><p>${escapeHtml(item.detail)}</p><small>${escapeHtml(pretty(item.event_type))} · ${timeAgo(item.created_at)} ago</small></div></article>`; }
function loading(title, detail) { return `<div class="match-room-loading"><span class="live-dot"></span><b>${escapeHtml(title)}</b><small>${escapeHtml(detail)}</small></div>`; }
function errorCard(title, detail) { return `<div class="card card-pad stack"><span class="eyebrow">Live Audience Arena</span><h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(detail || "Try again.")}</p><div><a class="btn btn-teal" data-link href="/sign-in">Sign in</a></div></div>`; }
function options(values, active) { return values.map(value => `<option value="${value}" ${value === active ? "selected" : ""}>${escapeHtml(pretty(value))}</option>`).join(""); }
function pretty(value) { return String(value || "").replaceAll("_", " ").replace(/\b\w/g, char => char.toUpperCase()); }
function initials(value) { return String(value || "K1").split(/\s+/).slice(0,2).map(item => item[0]).join("").toUpperCase(); }
function connectionLabel(value) { return value === "live stream + fallback" ? "dual live sync" : value === "live stream" ? "real-time link" : value === "timed fallback" ? "offline-safe fallback" : "connecting"; }
