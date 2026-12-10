import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";

const ENDPOINT = "/api/owner/account-deletions";
const REQUEST_ID = /^[A-Za-z0-9_-]{1,96}$/;
const MAX_CHECKPOINT_BYTES = 2048;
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
  return {id:value.id, state:value.state, handle, requestedAt:value.requestedAt, dueAt:value.dueAt,
    resolvedAt:value.resolvedAt, hasCheckpoint:value.hasCheckpoint === true};
}

function rowMarkup(row, canFulfil) {
  const pending = row.state === "pending";
  const identity = pending && row.handle ? `<strong>@${escapeHtml(row.handle)}</strong>` : "";
  const due = pending ? `<p>Response due ${dateMarkup(row.dueAt)}</p>` : `<p>Resolved ${dateMarkup(row.resolvedAt)}</p>`;
  return `<article class="review-item" role="listitem">
    <div class="review-item-head"><div>${identity}<span class="badge">${STATE[row.state]}</span></div>
      <span>Requested ${dateMarkup(row.requestedAt)}</span></div>${due}
    ${pending && !row.handle ? '<p>Profile unavailable for fulfilment.</p>' : ""}
    ${pending && row.handle && canFulfil ? `<button type="button" class="btn btn-ghost btn-sm" data-erasure-fulfil="${row.id}" aria-label="Review deletion for @${escapeHtml(row.handle)}">Review deletion</button>` : ""}
    ${!pending && row.hasCheckpoint ? `<button type="button" class="btn btn-ghost btn-sm" data-erasure-outcome="${row.id}">Download backup outcome</button>` : ""}
  </article>`;
}

export function mountAccountDeletionOwner(panel, hasAccess) {
  if (!panel?.querySelector || !hasAccess()) return () => {};
  let alive = true, loading = false, saving = false, loaded = false, canFulfil = false, closeDialog = null;
  let rows = new Map(), backupMode = "journal";
  const active = () => alive && panel.isConnected && hasAccess();
  const controller = new AbortController();

  panel.innerHTML = `<div class="adm-head">
    <h2>Account deletion requests</h2>
    <button class="btn btn-ghost btn-sm" type="button" data-erasure-refresh>Refresh requests</button>
  </div>
  <p data-erasure-gate hidden></p>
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
    gate.textContent = backupMode === "checkpoint"
      ? "Permanent deletion is paused while the independent backup archive is being set up. You can still review requests."
      : "Deletion is paused until the retention policy and private backup journal are ready. You can still review the list of requests.";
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
      backupMode = result.backupMode === "checkpoint" ? "checkpoint" : "journal";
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

  function post(action, payload) {
    return serverRequest(`${ENDPOINT}/${action}`, {
      method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify(payload), signal:controller.signal,
    });
  }

  async function getCheckpoint(row) {
    const result = await post("checkpoint", {id:row.id, confirm:true});
    const stage = row.state === "pending" ? "prepared" : row.state;
    if (typeof result.checkpoint !== "string" || !result.checkpoint
        || new TextEncoder().encode(result.checkpoint).length > MAX_CHECKPOINT_BYTES
        || result.filename !== `k1nd-erasure-${row.id}-${stage}.json`)
      throw new Error("Missing backup record.");
    return result;
  }

  function setDownload(anchor, result) {
    const url = URL.createObjectURL(new Blob([result.checkpoint], {type:"application/json"}));
    anchor.href = url;
    anchor.download = result.filename;
    anchor.hidden = false;
    return () => {
      URL.revokeObjectURL(url);
      anchor.removeAttribute("href");
    };
  }

  function dialogOptions(button, options) {
    return {
      ...options,
      onClose() {
        options.onClose?.();
        closeDialog = null;
        refresh.disabled = loading || saving;
      },
      returnFocus:() => status.textContent ? status : !error.hidden ? error : button.isConnected ? button : refresh,
    };
  }

  async function fulfil(row, backup = null) {
    if (!active() || !loaded || !canFulfil || saving || rows.get(row.id) !== row) return;
    saving = true;
    panel.setAttribute("aria-busy", "true");
    refresh.disabled = true;
    showError();
    status.textContent = "";
    let retryBackup = false;
    try {
      const input = {id:row.id, confirm:true};
      if (backup) Object.assign(input, {checkpoint:backup.checkpoint, archived:true});
      const result = await post("fulfil", input);
      if (!active()) return;
      const confirmed = readRequest(result.request);
      if (confirmed.id !== row.id || confirmed.state !== "completed" || (backup && !confirmed.hasCheckpoint))
        throw new Error("Unconfirmed account deletion.");
      rows.set(confirmed.id, confirmed);
      status.textContent = backup
        ? "Account deleted. Download the backup outcome from Resolved requests and store it beside the prepared record."
        : "Account deletion completed.";
    } catch (problem) {
      if (!active()) return;
      if (backup && problem.status === 400) {
        retryBackup = true;
        backup.showError(problem.message || "Choose the original saved JSON for this request.");
        return;
      }
      canFulfil = false;
      loaded = false;
      rows.clear();
      showError(problem.status === 409 && problem.message
        ? problem.message
        : "We couldn’t confirm account deletion. Refresh the queue to check the request before trying again.");
    } finally {
      saving = false;
      if (active()) {
        paint();
        if (closeDialog && !retryBackup) closeDialog();
      }
    }
  }

  function openManualReview(row, button) {
    let checkpoint = "", revokeDownload = null, preparing = false, selection = 0, reviewing = true;
    closeDialog = openModal(dialogOptions(button, {
      title:"Review account deletion",
      tone:"warn",
      bodyHtml:`<div class="erasure-backup" data-erasure-manual>
        <p>Deleting <strong>@${escapeHtml(row.handle)}</strong> is permanent.</p>
        <section aria-labelledby="erasure-save-heading">
          <h4 id="erasure-save-heading">1. Save the backup record</h4>
          <p>Keep the JSON file in encrypted company storage outside Render. A restore must stay offline until the record is reconciled.</p>
          <div class="erasure-backup-actions">
            <button type="button" class="btn btn-ghost" data-erasure-prepare>Prepare backup file</button>
            <a class="btn btn-ghost" data-erasure-download hidden>Download backup record</a>
          </div>
          <p role="status" data-erasure-prepare-status></p>
        </section>
        <section aria-labelledby="erasure-reopen-heading" data-erasure-reopen hidden>
          <h4 id="erasure-reopen-heading">2. Reopen the saved file</h4>
          <label class="field"><span>Saved backup record</span><input type="file" accept=".json,application/json" data-erasure-checkpoint-file></label>
          <p role="status" data-erasure-file-status></p>
          <label class="erasure-backup-confirm"><input type="checkbox" data-erasure-archived>
            <span>I saved this file in encrypted company storage outside Render and confirmed this deletion follows the approved retention policy.</span>
          </label>
        </section>
        <p class="form-error" role="alert" tabindex="-1" data-erasure-manual-error hidden></p>
      </div>`,
      buttons:[
        {label:"Back to requests", class:"btn-ghost"},
        {label:"Permanently delete account", class:"btn-danger", closeAfter:false, onClick:async () => {
          if (!checkpoint || !archived.checked || saving) return false;
          await fulfil(row, {checkpoint, showError:showManualError});
          return false;
        }},
      ],
      onClose() {
        reviewing = false;
        selection++;
        checkpoint = "";
        file.value = "";
        archived.checked = false;
        revokeDownload?.();
      },
    }));
    const body = [...document.querySelectorAll("[data-erasure-manual]")].at(-1);
    const dialog = body.closest("[role=dialog]");
    const prepare = body.querySelector("[data-erasure-prepare]");
    const link = body.querySelector("[data-erasure-download]");
    const prepareStatus = body.querySelector("[data-erasure-prepare-status]");
    const reopen = body.querySelector("[data-erasure-reopen]");
    const file = body.querySelector("[data-erasure-checkpoint-file]");
    const fileStatus = body.querySelector("[data-erasure-file-status]");
    const archived = body.querySelector("[data-erasure-archived]");
    const manualError = body.querySelector("[data-erasure-manual-error]");
    const submit = dialog.querySelector(".modal-actions .btn-danger");
    const current = () => active() && reviewing && body.isConnected;
    function refreshSubmit() {
      archived.disabled = !checkpoint || saving;
      submit.disabled = !checkpoint || !archived.checked || saving;
    }
    function showManualError(message = "") {
      manualError.textContent = message;
      manualError.hidden = !message;
      if (message) manualError.focus();
    }
    prepare.addEventListener("click", async () => {
      if (!current() || preparing) return;
      preparing = true;
      prepare.disabled = true;
      prepareStatus.textContent = "Preparing the backup record…";
      showManualError();
      try {
        const prepared = await getCheckpoint(row);
        if (!current()) return;
        revokeDownload?.();
        revokeDownload = setDownload(link, prepared);
        prepare.hidden = true;
        prepareStatus.textContent = "Download this file and move it to the independent archive.";
        link.focus();
      } catch (problem) {
        if (current()) {
          prepareStatus.textContent = "";
          showManualError(problem.status === 409 && problem.message
            ? problem.message : "We couldn’t prepare the backup record. Refresh the queue if this request has changed.");
        }
      } finally {
        preparing = false;
        if (current()) prepare.disabled = false;
      }
    });
    link.addEventListener("click", () => {
      if (!current()) return;
      reopen.hidden = false;
    });
    file.addEventListener("change", async () => {
      const version = ++selection;
      const selected = file.files?.[0];
      checkpoint = "";
      archived.checked = false;
      fileStatus.textContent = "";
      showManualError();
      refreshSubmit();
      if (!selected) return;
      if (selected.size === 0 || selected.size > MAX_CHECKPOINT_BYTES) {
        showManualError("Choose the original backup JSON file for this request.");
        return;
      }
      try {
        const text = await selected.text();
        if (!current() || version !== selection) return;
        if (!text) throw new Error("Empty backup file");
        checkpoint = text;
        fileStatus.textContent = "Saved file selected.";
        refreshSubmit();
      } catch {
        if (current() && version === selection) showManualError("We couldn’t open that file. Choose the saved backup record again.");
      }
    });
    archived.addEventListener("change", refreshSubmit);
    refreshSubmit();
    prepare.focus();
  }

  function openOutcome(row, button) {
    let revokeDownload = null, waiting = true;
    closeDialog = openModal(dialogOptions(button, {
      title:"Backup outcome",
      bodyHtml:`<div class="erasure-backup" data-erasure-outcome-dialog>
        <p>Store the signed ${row.state} outcome beside the original backup record in encrypted company storage outside Render.</p>
        <p role="status" data-erasure-outcome-status>Preparing backup outcome…</p>
        <a class="btn btn-ghost" data-erasure-outcome-link hidden>Download outcome file</a>
      </div>`,
      buttons:[{label:"Close", class:"btn-ghost"}],
      onClose() { waiting = false; revokeDownload?.(); },
    }));
    const view = [...document.querySelectorAll("[data-erasure-outcome-dialog]")].at(-1);
    const output = view.querySelector("[data-erasure-outcome-status]");
    const link = view.querySelector("[data-erasure-outcome-link]");
    void getCheckpoint(row).then(result => {
      if (!active() || !waiting || !view.isConnected) return;
      revokeDownload = setDownload(link, result);
      output.textContent = "Your outcome file is ready.";
    }).catch(() => {
      if (active() && waiting && view.isConnected)
        output.textContent = "We couldn’t prepare this outcome. Close this dialog and refresh requests before trying again.";
    });
  }

  list.addEventListener("click", event => {
    if (!active() || !loaded || loading || saving || closeDialog) return;
    const button = event.target.closest("[data-erasure-outcome], [data-erasure-fulfil]");
    if (!button) return;
    if (button.dataset.erasureOutcome) {
      const row = rows.get(button.dataset.erasureOutcome);
      if (row && row.state !== "pending" && row.hasCheckpoint) openOutcome(row, button);
      return;
    }
    if (!canFulfil) return;
    const row = rows.get(button.dataset.erasureFulfil);
    if (row?.state !== "pending" || !row.handle) return;
    if (backupMode === "checkpoint") openManualReview(row, button);
    else closeDialog = openModal(dialogOptions(button, {
      title:"Confirm account deletion",
      tone:"warn",
      bodyHtml:`<p>Delete the account for <strong>@${escapeHtml(row.handle)}</strong>? This is permanent and applies the approved retention and backup arrangements.</p>`,
      buttons:[
        {label:"Keep request open", class:"btn-ghost"},
        {label:"Permanently delete account", class:"btn-danger", closeAfter:false, onClick:() => fulfil(row)},
      ],
    }));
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
