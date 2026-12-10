import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { hostedEventHref, matchdayStartTime } from "./hostedMatchday.js";
import { escapeHtml } from "./util.js";

const ENDPOINT = "/api/audience-arena/hosted-event";

export function mountHostedMatchdayOwner(panel, allowed) {
  if (!panel) return () => {};
  let active = true;
  const current = () => active && allowed() && panel.isConnected;
  panel.innerHTML = `<h2 id="hosted-match-title">Hosted Matchday</h2>
    <p>Set up the match page and manage when reactions open. Share the event link publicly and give attendees the room code separately.</p>
    <p role="status" data-hosted-status>Loading event details…</p>
    <p class="action-error" role="alert" data-hosted-error hidden></p>
    <div data-hosted-content></div>`;
  const content = panel.querySelector("[data-hosted-content]");
  const status = panel.querySelector("[data-hosted-status]");
  const error = panel.querySelector("[data-hosted-error]");

  function showError(message) {
    error.hidden = !message;
    error.textContent = message;
  }

  function paint(event) {
    const phase = event?.status || "waiting";
    const title = event?.name || "";
    const link = event ? hostedEventHref(event.slug) : "";
    const url = link ? new URL(link, window.location.origin).href : "";
    content.innerHTML = `<form class="hosted-matchday-form">
      <label class="field"><span>Match title</span><input name="title" maxlength="100" value="${escapeHtml(title)}" required></label>
      <label class="field"><span>Court or venue</span><input name="court" maxlength="65" value="${escapeHtml(event?.court || "")}" required></label>
      <label class="field"><span>First player or team</span><input name="player" maxlength="65" value="${escapeHtml(event?.score.player || "")}" required></label>
      <label class="field"><span>Second player or team</span><input name="opponent" maxlength="65" value="${escapeHtml(event?.score.opponent || "")}" required></label>
      <label class="field"><span>Local start time</span><input name="localStart" type="datetime-local" value="${escapeHtml(event?.localStart || "")}" required></label>
      <label class="field"><span>Time zone</span><input name="timeZone" maxlength="64" value="${escapeHtml(event?.timeZone || "Europe/London")}" required aria-describedby="hosted-timezone-help"></label>
      <p class="muted" id="hosted-timezone-help">Use a name such as Europe/London or America/New_York.</p>
      <label class="field"><span>Match status</span><select name="phase" aria-describedby="hosted-phase-help">
        ${[["waiting","Waiting"],["live","Live"],["finished","Finished"]].map(([key, label]) => `<option value="${key}"${phase === key ? " selected" : ""}>${label}</option>`).join("")}
      </select></label>
      <p class="muted" id="hosted-phase-help">Waiting lets people join. Live opens reactions. Finished closes the room to new attendees and stops reactions.</p>
      <div><button class="btn btn-teal" type="submit">${event ? "Save match details" : "Publish match page"}</button></div>
    </form>${event ? `<section class="hosted-matchday-sharing" aria-label="Share the hosted match">
      <h3>Share the match</h3><p>${escapeHtml(matchdayStartTime(event))}</p>
      <label class="field"><span>Public event link</span><input readonly data-host-share-url value="${escapeHtml(url)}"></label>
      <div class="button-row"><button class="btn btn-ghost" type="button" data-host-copy="url">Copy event link</button><a class="text-link" data-link href="${escapeHtml(link)}">Open match page</a></div>
      <details class="hosted-matchday-qr" data-host-qr>
        <summary>Show event QR code</summary>
        <p>Scanning this opens the public match page.</p>
        <img width="180" height="180" alt="QR code for the public match page" hidden>
        <p data-host-qr-status role="status"></p>
      </details>
      <div class="hosted-matchday-pass">
        <label class="field"><span>Private room code</span><input readonly data-host-share-code value="${escapeHtml(event.roomCode)}"></label>
        <p>Send this code separately to the people you’re inviting.</p>
        <button class="btn btn-ghost" type="button" data-host-copy="code">Copy room code</button>
      </div>
    </section>` : ""}`;
    const form = content.querySelector("form");
    form.addEventListener("submit", async submit => {
      submit.preventDefault();
      const button = form.querySelector('button[type="submit"]');
      if (!current() || button.disabled) return;
      button.disabled = true;
      showError("");
      status.textContent = "Saving match details…";
      try {
        const fields = Object.fromEntries(new FormData(form));
        const result = await serverRequest(ENDPOINT, {
          method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({...fields, revision:event?.revision || 0}),
        });
        if (!current()) return;
        paint(result.event);
        status.textContent = "Match page updated.";
        content.querySelector('button[type="submit"]')?.focus();
      } catch (failure) {
        if (!current()) return;
        status.textContent = "";
        showError(failure.message || "We couldn’t save the match.");
      } finally { if (current()) button.disabled = false; }
    });
    content.querySelectorAll("[data-host-copy]").forEach(button => button.addEventListener("click", async () => {
      if (!current()) return;
      const field = content.querySelector(`[data-host-share-${button.dataset.hostCopy}]`);
      try {
        await navigator.clipboard.writeText(field.value);
        if (current()) status.textContent = button.dataset.hostCopy === "code" ? "Private room code copied." : "Public event link copied.";
      } catch (_) {
        if (!current()) return;
        field.focus(); field.select();
        status.textContent = "The text is selected. Copy it to share.";
      }
    }));
    const qr = content.querySelector("[data-host-qr]");
    if (qr) {
      const image = qr.querySelector("img");
      const qrStatus = qr.querySelector("[data-host-qr-status]");
      image.addEventListener("load", () => {
        image.hidden = false;
        qrStatus.textContent = "";
      });
      image.addEventListener("error", () => { qrStatus.textContent = "The QR code couldn’t load. Copy the public event link above."; });
      qr.addEventListener("toggle", () => {
        if (!qr.open || image.hasAttribute("src")) return;
        qrStatus.textContent = "Loading QR code…";
        image.src = `/api/audience-arena/qr.png?${new URLSearchParams({ url })}`;
      });
    }
  }

  async function load() {
    showError(""); status.textContent = "Loading event details…"; content.replaceChildren();
    try {
      const result = await serverRequest(ENDPOINT);
      if (!current()) return;
      paint(result.event);
      status.textContent = result.event ? "" : "No hosted match has been published.";
    } catch (failure) {
      if (!current()) return;
      status.textContent = "";
      showError(failure.message || "We couldn’t load the hosted match.");
      content.innerHTML = '<button type="button" class="btn btn-ghost">Try again</button>';
      content.querySelector("button").addEventListener("click", load);
    }
  }
  load();
  return () => { active = false; panel.replaceChildren(); };
}
