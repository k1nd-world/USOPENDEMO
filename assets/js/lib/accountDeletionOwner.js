import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";

const ENDPOINT = "/api/owner/account-deletions";
const REQUEST_ID = /^[A-Za-z0-9_-]{1,96}$/;
const HANDLE = /^[a-z][a-z0-9]{2,23}$/;
const STATE = {pending:"Pending", cancelled:"Cancelled", completed:"Completed"};
const DATE = new Intl.DateTimeFormat("en-GB", {
  day:"numeric", month:"short", year:"numeric", hour:"2-digit", minute:"2-digit",
  timeZone:"Europe/London", timeZoneName:"short",
});

function dateMarkup(value) {
  const date = typeof value === "string" ? new Date(value) : null;
  return date && Number.isFinite(date.getTime())
    ? `<time datetime="${date.toISOString()}">${escapeHtml(DATE.format(date))}</time>`
    : "Unavailable";
}

function readRequest(value) {
  if (typeof value?.id !== "string" || !REQUEST_ID.test(value.id) || !Object.hasOwn(STATE, value.state)) {
    throw new Error("Unrecognised account deletion request.");
  }
  const handle = value.state === "pending" && typeof value.handle === "string" && HANDLE.test(value.handle)
    ? value.handle : null;
  return {id:value.id, state:value.state, handle, requestedAt:value.requestedAt, dueAt:value.dueAt, resolvedAt:value.resolvedAt};
}

function rowMarkup(row, canFulfil) {
  const pending = row.state === "pending";
  const identity = pending && row.handle ? `<strong>@${escapeHtml(row.handle)}</strong>` : "";
  const due = pending ? `<p>Response due ${dateMarkup(row.dueAt)}</p>` : `<p>Resolved ${dateMarkup(row.resolvedAt)}</p>`;
  return `<article class="review-item" role="listitem">
    <div class="review-item-head"><div>${identity}<span class="badge">${STATE[row.state]}</span></div>
      <span>Requested ${dateMarkup(row.requestedAt)}</span></div>${due}
    ${pending && !row.handle ? '<p>Profile unavailable for fulfilment.</p>' : ""}
    ${pending && row.handle && canFulfil ? `<button type="button" class="btn btn-danger btn-sm" data-erasure-fulfil="${row.id}" aria-label="Review deletion for @${escapeHtml(row.handle)}">Review deletion</button>` : ""}
  </article>`;
}

export function mountAccountDeletionOwner(panel, hasAccess) {
  if (!panel?.querySelector || !hasAccess()) return () => {};
  let alive = true, loading = false, saving = false, loaded = false, canFulfil = false, closeDialog = null;
  let rows = new Map();
  const active = () => alive && panel.isConnected && hasAccess();
  const controller = new AbortController();

  panel.innerHTML = `<div class="adm-head">
    <h2>Account deletion requests</h2>
    <button class="btn btn-ghost btn-sm" type="button" data-erasure-refresh>Refresh requests</button>
  </div>
  <p data-erasure-gate hidden>Fulfilment is disabled. An approved retention policy and a verified backup reconciliation record are required before account deletion can run.</p>
  <p class="form-error" role="alert" tabindex="-1" data-erasure-error hidden></p>
  <p role="status" tabindex="-1" data-erasure-status></p>
  <div data-erasure-rows></div>`;
  const refresh = panel.querySelector("[data-erasure-refresh]");
  const gate = panel.querySelector("[data-erasure-gate]");
  const error = panel.querySelector("[data-erasure-error]");
  const status = panel.querySelector("[data-erasure-status]");
  const list = panel.querySelector("[data-erasure-rows]");

  function showError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function paint() {
    panel.setAttribute("aria-busy", String(loading || saving));
    refresh.disabled = loading || saving || !!closeDialog;
    gate.hidden = !loaded || canFulfil;
    if (!loaded) { list.innerHTML = ""; return; }
    const pending = [...rows.values()].filter(row => row.state === "pending");
    const resolved = [...rows.values()].filter(row => row.state !== "pending");
    list.innerHTML = `<section aria-labelledby="erasure-open-heading"><h3 id="erasure-open-heading">Open requests</h3>
      ${pending.length ? `<div class="stack" role="list">${pending.map(row => rowMarkup(row, canFulfil && !saving)).join("")}</div>`
        : '<p class="adm-empty">No account deletion requests are waiting.</p>'}</section>
      <section aria-labelledby="erasure-resolved-heading"><h3 id="erasure-resolved-heading">Resolved requests</h3>
      ${resolved.length ? `<div class="stack" role="list">${resolved.map(row => rowMarkup(row, false)).join("")}</div>`
        : '<p class="adm-empty">No completed or cancelled requests.</p>'}</section>`;
  }

  async function load() {
    if (!active() || loading || saving || closeDialog) return;
    loading = true;
    loaded = false;
    canFulfil = false;
    rows.clear();
    status.textContent = "Checking account deletion requests…";
    showError();
    paint();
    try {
      const result = await serverRequest(ENDPOINT, {signal:controller.signal});
      if (!active()) return;
      if (!Array.isArray(result.requests)) throw new Error("Missing deletion queue.");
      const confirmed = result.requests.map(readRequest);
      const next = new Map(confirmed.map(row => [row.id, row]));
      if (next.size !== confirmed.length) throw new Error("Duplicate deletion requests.");
      rows = next;
      loaded = true;
      canFulfil = result.canFulfil === true;
      status.textContent = "";
    } catch {
      if (active()) {
        status.textContent = "";
        showError("We couldn’t load account deletion requests. Refresh to try again.");
      }
    } finally {
      loading = false;
      if (active()) paint();
    }
  }

  async function fulfil(row) {
    if (!active() || !loaded || !canFulfil || saving || rows.get(row.id) !== row) return;
    saving = true;
    panel.setAttribute("aria-busy", "true");
    refresh.disabled = true;
    showError();
    status.textContent = "";
    try {
      const result = await serverRequest(`${ENDPOINT}/fulfil`, {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({id:row.id, confirm:true}),
      });
      if (!active()) return;
      const confirmed = readRequest(result.request);
      if (confirmed.id !== row.id || confirmed.state !== "completed") throw new Error("Unconfirmed account deletion.");
      rows.set(confirmed.id, confirmed);
      status.textContent = "Account deletion completed.";
    } catch (problem) {
      if (active()) {
        canFulfil = false;
        loaded = false;
        rows.clear();
        showError(problem.status === 409 && problem.message
          ? problem.message
          : "We couldn’t confirm account deletion. Refresh the queue to check the request before trying again.");
      }
    } finally {
      saving = false;
      if (active()) {
        paint();
        if (closeDialog) closeDialog();
      }
    }
  }

  list.addEventListener("click", event => {
    if (!active() || !loaded || !canFulfil || loading || saving || closeDialog) return;
    const button = event.target.closest("[data-erasure-fulfil]");
    const row = rows.get(button?.dataset.erasureFulfil);
    if (row?.state !== "pending" || !row.handle) return;
    closeDialog = openModal({
      title:"Confirm account deletion",
      tone:"warn",
      bodyHtml:`<p>Delete the account for <strong>@${escapeHtml(row.handle)}</strong>? This is permanent and applies the approved retention and backup arrangements.</p>`,
      buttons:[
        {label:"Keep request open", class:"btn-ghost"},
        {label:"Permanently delete account", class:"btn-danger", closeAfter:false, onClick:() => fulfil(row)},
      ],
      onClose:() => { closeDialog = null; refresh.disabled = loading || saving; },
      returnFocus:() => status.textContent ? status : !error.hidden ? error : button.isConnected ? button : refresh,
    });
    refresh.disabled = true;
  });
  refresh.addEventListener("click", load);
  void load();

  return () => {
    alive = false;
    rows.clear();
    controller.abort();
    if (closeDialog) closeDialog();
    panel.innerHTML = "";
  };
}
