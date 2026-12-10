import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";

const ENDPOINT = "/api/safety/drill";
const STATUS = {
  accepted:"Accepted by mail provider", pending:"Waiting to send",
  failed:"Delivery failed or expired", cancelled:"Stopped by acknowledgement",
};
const formatTime = new Intl.DateTimeFormat("en-GB", {hour:"2-digit", minute:"2-digit", timeZone:"Europe/London"});

function ukTime(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? `${formatTime.format(date)} UK time` : "";
}

function deliveryRow(role, delivery, showSchedule) {
  const status = STATUS[delivery?.status] || "Unavailable";
  const sent = ukTime(delivery?.sentAt);
  const next = showSchedule && delivery?.status === "pending" ? ukTime(delivery.nextAttemptAt) : "";
  return `<li><strong>${role} responder</strong> · ${status}${sent ? ` at ${escapeHtml(sent)}` : ""}
    ${next ? `<small>Next attempt at ${escapeHtml(next)}.</small>` : ""}</li>`;
}

export function renderSafetyDrill(outlet) {
  if (!isServerAuthenticated()) {
    outlet.innerHTML = `<section class="product-access-card"><h1>Safety drill</h1>
      <p>Sign in with the profile invited to the drill.</p>
      <a class="btn btn-teal" data-link href="/sign-in?next=safety-drill">Sign in</a></section>`;
    return;
  }
  outlet.innerHTML = `<section class="auth-shell safety-drill-page"><div class="card card-pad stack">
    <h1>Safety drill</h1>
    <p>Practise the safety rota with clearly labelled test emails.</p>
    <p data-drill-status role="status" tabindex="-1">Checking the drill…</p>
    <p data-drill-availability hidden>Email delivery is unavailable. Check the email sender before starting another drill.</p>
    <ul class="stack" data-drill-results hidden></ul>
    <p data-drill-error class="form-error" role="alert" tabindex="-1" hidden></p>
    <div class="stack" data-drill-options hidden>
      <div>
        <button class="btn btn-teal" type="button" data-drill-start aria-describedby="drill-delivery-help">Send both test emails</button>
        <p id="drill-delivery-help">Queue one test email for each responder now.</p>
      </div>
      <div>
        <button class="btn btn-ghost" type="button" data-drill-handoff aria-describedby="drill-handoff-help">Test backup escalation</button>
        <p id="drill-handoff-help">Send to the primary responder first. Leave it unacknowledged so the backup alert can follow.</p>
      </div>
    </div>
    <p data-drill-ack-help id="drill-ack-help" hidden></p>
    <div class="entry-auth-actions">
      <button class="btn btn-teal" type="button" data-drill-ack aria-describedby="drill-ack-help" hidden>Acknowledge drill</button>
      <button class="btn btn-ghost" type="button" data-drill-refresh>Refresh</button>
      <a class="text-link" data-link href="/owner" data-drill-owner hidden>Open Owner controls</a>
    </div>
  </div></section>`;
  const page = outlet.querySelector("section");
  const [status, availability, results, error, options, start, handoff, ackHelp, ack, refresh, owner] =
    ["status", "availability", "results", "error", "options", "start", "handoff", "ack-help", "ack", "refresh", "owner"]
      .map(name => page.querySelector(`[data-drill-${name}]`));
  const buttons = [start, handoff, ack, refresh];
  let state, busy = false, refreshTimer, requestVersion = 0;

  function paint() {
    const drill = state?.drill;
    const primary = state?.role === "primary", backup = state?.role === "backup";
    const active = !!drill?.active;
    const immediate = drill?.mode === "delivery";
    const primaryMail = drill?.deliveries?.primary, backupMail = drill?.deliveries?.backup;
    const backupAccepted = backupMail?.status === "accepted";
    const bothAccepted = primaryMail?.status === "accepted" && backupAccepted;
    const mode = immediate ? "Email delivery test" : "Backup escalation test";
    options.hidden = !primary || !state.canStart || !state.emailReady || active;
    owner.hidden = !primary || state.canStart;
    availability.hidden = !primary || state.emailReady || !drill;
    results.hidden = !drill;
    results.innerHTML = drill ? deliveryRow("Primary", primaryMail, false) + deliveryRow("Backup", backupMail, !immediate) : "";
    ack.hidden = !active || !(immediate ? (primary || backup) && bothAccepted : primary || (backup && backupAccepted));
    ack.textContent = immediate ? "Acknowledge email test" : primary ? "Acknowledge as primary" : "Acknowledge as backup";
    ackHelp.hidden = !active;
    if (immediate) {
      ackHelp.textContent = bothAccepted ? "Check that both test emails arrived before acknowledging."
        : "Acknowledgement opens once both emails are accepted by the mail provider.";
    } else if (primary) {
      ackHelp.textContent = backupAccepted ? "Let the backup responder acknowledge to confirm the handoff."
        : "Acknowledging now stops the backup email. To test escalation, wait for the backup responder to acknowledge.";
    } else {
      ackHelp.textContent = backupAccepted ? "Acknowledge after you find the backup test email."
        : "Acknowledgement opens after the backup email is accepted by the mail provider.";
    }

    if (!state) status.textContent = "";
    else if (drill?.acknowledgedAt) {
      status.textContent = `${mode} complete. Acknowledged by the ${drill.acknowledgedBy === "backup" ? "backup" : "primary"} responder.`;
    } else if (active) status.textContent = `${mode} in progress.`;
    else if (drill) status.textContent = `${mode} expired.`;
    else status.textContent = state.emailReady ? "Ready for a test." : "Email delivery is unavailable.";
  }

  async function load(action, control) {
    if (busy || !page.isConnected) return;
    const version = ++requestVersion;
    const current = () => page.isConnected && version === requestVersion;
    let focus;
    clearTimeout(refreshTimer);
    if (action) {
      busy = true;
      error.hidden = true;
      buttons.forEach(button => { button.disabled = true; });
    }
    try {
      if (action && action !== "refresh") {
        const isAck = action === "ack";
        const next = await serverRequest(ENDPOINT + (isAck ? "/ack" : "/start"), {
          method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify(isAck ? {id:state.drill.id} : {mode:action}),
        });
        if (!current()) return;
        state = {...state, drill:next.drill};
        paint();
        focus = isAck && !options.hidden ? start : status;
      } else {
        const next = await serverRequest(ENDPOINT);
        if (!current()) return;
        state = next;
        error.hidden = true;
        paint();
        if (action) focus = refresh;
      }
    } catch (problem) {
      if (!current()) return;
      if ([401,403].includes(problem.status)) { state = null; paint(); }
      error.textContent = problem.status ? problem.message : "Couldn’t reach the safety drill. Try Refresh.";
      error.hidden = false;
      if (action) focus = error;
    } finally {
      if (current()) {
        busy = false;
        if (action) buttons.forEach(button => { button.disabled = false; });
        if (focus && [control, document.body, document.documentElement].includes(document.activeElement)) focus.focus();
        if (state?.drill?.active) refreshTimer = setTimeout(() => { void load(); }, 10000);
      }
    }
  }

  start.addEventListener("click", () => { if (!options.hidden) void load("delivery", start); });
  handoff.addEventListener("click", () => { if (!options.hidden) void load("handoff", handoff); });
  ack.addEventListener("click", () => { if (!ack.hidden) void load("ack", ack); });
  refresh.addEventListener("click", () => { void load("refresh", refresh); });
  void load();
}
