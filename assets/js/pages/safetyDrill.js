import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { escapeHtml } from "../lib/util.js";

const STATUS = {accepted:"Accepted by mail provider", pending:"Waiting to send",
  failed:"Delivery failed or expired", cancelled:"Stopped by acknowledgement"};
const formatTime = new Intl.DateTimeFormat("en-GB", {hour:"2-digit", minute:"2-digit", timeZone:"Europe/London"});

export function renderSafetyDrill(outlet) {
  if (!isServerAuthenticated()) {
    outlet.innerHTML = `<section class="product-access-card"><h1>Safety drill</h1>
      <p>Sign in with the profile invited to the drill.</p>
      <a class="btn btn-teal" data-link href="/sign-in?next=safety-drill">Sign in</a></section>`;
    return;
  }
  outlet.innerHTML = `<section class="auth-shell safety-drill-page"><div class="card card-pad stack">
    <h1>Safety drill</h1>
    <p>This practice exercise sends labelled test emails. The primary responder should leave the first alert unacknowledged if you are testing the backup route.</p>
    <p data-drill-status role="status">Checking the drill…</p>
    <div class="stack" data-drill-results></div>
    <p data-drill-error class="form-error" role="alert" hidden></p>
    <div class="entry-auth-actions">
      <button class="btn btn-teal" type="button" data-drill-start hidden>Start safety drill</button>
      <button class="btn btn-teal" type="button" data-drill-ack hidden>Acknowledge drill</button>
      <button class="btn btn-ghost" type="button" data-drill-refresh>Refresh</button>
      <a class="text-link" data-link href="/owner" data-drill-owner hidden>Open Owner controls</a>
    </div>
  </div></section>`;
  const page = outlet.querySelector("section");
  const [status, results, error, start, ack, refresh, owner] = ["status","results","error","start","ack","refresh","owner"]
    .map(name => page.querySelector(`[data-drill-${name}]`));
  let state, busy = false, refreshTimer;

  function paint() {
    const drill = state.drill;
    const canStart = state.role === "primary" && state.canStart && state.emailReady;
    owner.hidden = state.role !== "primary" || state.canStart;
    start.hidden = !canStart || !!drill?.active;
    ack.hidden = !drill?.active || (state.role === "backup" && drill.deliveries.backup?.status !== "accepted");
    status.textContent = drill?.acknowledgedAt ? `Acknowledged by the ${drill.acknowledgedBy === "backup" ? "backup" : "primary"} responder.`
      : drill?.active ? "Drill in progress." : drill ? "Previous drill expired." : state.emailReady ? "Ready for the drill." : "Email delivery is unavailable.";
    results.innerHTML = drill ? ["primary","backup"].map(tier => {
      const delivery = drill.deliveries[tier];
      if (!delivery) return "";
      const time = delivery.sentAt ? ` at ${formatTime.format(new Date(delivery.sentAt))} UK time` : "";
      return `<p><strong>${tier === "primary" ? "Primary" : "Backup"}</strong> · ${escapeHtml(STATUS[delivery.status] || "Unavailable")}${time}</p>`;
    }).join("") : "";
  }

  async function load(action) {
    if (busy || !page.isConnected) return;
    busy = true;
    clearTimeout(refreshTimer);
    const buttons = [start, ack, refresh];
    if (action) { buttons.forEach(button => { button.disabled = true; }); error.hidden = true; }
    try {
      if (action && action !== "refresh") {
        await serverRequest("/api/safety/drill/" + action, {
          method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify(action === "ack" ? {id:state.drill.id} : {}),
        });
      }
      const next = await serverRequest("/api/safety/drill");
      if (!page.isConnected) return;
      state = next;
      if (action || !next.drill?.active) error.hidden = true;
      paint();
      if ((action === "start" && !ack.hidden) || (action === "ack" && !refresh.hidden)) refresh.focus();
    } catch (problem) {
      if (!page.isConnected) return;
      if ([401,403].includes(problem.status)) {
        state = null; start.hidden = ack.hidden = owner.hidden = true;
        results.textContent = ""; status.textContent = "";
      }
      error.hidden = false;
      error.textContent = problem.status ? problem.message : "Couldn’t reach the safety drill. Try Refresh.";
    } finally {
      busy = false;
      buttons.forEach(button => { button.disabled = false; });
      if (page.isConnected && state?.drill?.active) refreshTimer = setTimeout(() => { void load(); }, 10000);
    }
  }
  start.addEventListener("click", () => { void load("start"); });
  ack.addEventListener("click", () => { void load("ack"); });
  refresh.addEventListener("click", () => { void load("refresh"); });
  void load();
}
