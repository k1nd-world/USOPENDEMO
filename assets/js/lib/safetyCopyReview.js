import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { publicAvatarVersion } from "./safetyVisibility.js";
import { escapeHtml } from "./util.js";

function safeCandidate(candidate) {
  if (typeof candidate?.candidate !== "string" || !candidate.candidate || typeof candidate.link !== "string") return null;
  if (candidate.type === "avatar" && publicAvatarVersion(candidate.link)) return {...candidate, label:"Profile photo"};
  if (candidate.type === "post" && /^\/feed\?post=[A-Za-z0-9_.-]{1,160}$/.exec(candidate.link)?.[0] === candidate.link) {
    return {...candidate, label:"Post"};
  }
  return null;
}

function candidateForm(candidate, index) {
  return `<form class="review-item" data-copy-candidate="${index}">
    <p><strong>Possible copy · ${candidate.label}</strong></p>
    <p><a href="${escapeHtml(candidate.link)}" target="_blank" rel="noopener noreferrer">Open ${candidate.label.toLowerCase()} in a new tab</a></p>
    <label class="field"><span>Private reason for this decision</span>
      <textarea name="reason" required minlength="12" maxlength="600" rows="2"></textarea>
    </label>
    <p class="form-error" data-copy-candidate-error role="alert" tabindex="-1" hidden></p>
    <div class="report-actions">
      <button class="btn btn-ghost btn-sm" type="submit" value="dismiss">Dismiss this candidate</button>
      <button class="btn btn-danger btn-sm" type="submit" value="remove">Remove confirmed copy</button>
    </div>
  </form>`;
}

function post(path, body) {
  return serverRequest("/api/safety/copy-review/" + path, {
    method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body),
  });
}

export function mountSafetyCopyReview(section, {current, canStart, setBusy, onAccessLost, caseDate}) {
  if (!section) return {show() {}, clear() {}};
  section.innerHTML = `<summary>Review possible image copies</summary>
    <p>Check a limited set of public feed and profile photos after an intimate image removal. Open each possible copy and review it before making a decision.</p>
    <div data-copy-cases></div>
    <div data-copy-results hidden>
      <h4 data-copy-heading tabindex="-1">Possible copies</h4>
      <p data-copy-status role="status" tabindex="-1"></p>
      <p class="form-error" data-copy-error role="alert" tabindex="-1" hidden></p>
      <div data-copy-candidates></div>
    </div>`;
  const [cases, results, heading, status, error, list] =
    ["cases", "results", "heading", "status", "error", "candidates"].map(name => section.querySelector(`[data-copy-${name}]`));
  const sources = new Map(), candidates = new Map();
  let activeCase = "", busy = false, confirmation = null;

  function clearResults() {
    activeCase = "";
    candidates.clear();
    list.innerHTML = "";
    status.textContent = "";
    error.textContent = "";
    error.hidden = true;
    results.hidden = true;
  }

  function clear() {
    sources.clear();
    cases.innerHTML = "";
    clearResults();
    if (confirmation) confirmation();
    section.open = false;
    section.hidden = true;
  }

  function show(items) {
    sources.clear();
    for (const item of Array.isArray(items) ? items : []) {
      if (typeof item?.caseId === "string" && /^safety_[A-Za-z0-9_-]+$/.test(item.caseId)) sources.set(item.caseId, item);
    }
    if (!sources.has(activeCase)) clearResults();
    section.hidden = false;
    cases.innerHTML = [...sources.values()].map(item => `<article class="review-item">
      <p><strong>Intimate image report</strong> · received ${caseDate(item.receivedAt)}<br>
        Removed ${caseDate(item.removedAt)}${item.dueAt ? `<br>Original action due ${caseDate(item.dueAt)}` : ""}</p>
      ${item.availability === "ready"
        ? `<button type="button" class="btn btn-ghost btn-sm" data-copy-scan="${escapeHtml(item.caseId)}">Find possible copies</button>`
        : "<p>A copy check is unavailable for this removal.</p>"}
    </article>`).join("") || '<p class="adm-empty">There are no recent removal cases to check.</p>';
  }

  function working(on) {
    busy = on;
    setBusy(on);
    results.setAttribute("aria-busy", String(on));
    for (const button of section.querySelectorAll("button")) button.disabled = on;
  }

  function accessLost(problem) {
    if (![401, 403].includes(problem.status)) return false;
    clear();
    onAccessLost();
    return true;
  }

  cases.addEventListener("click", async event => {
    const button = event.target.closest("[data-copy-scan]");
    const caseId = button?.dataset.copyScan;
    if (!current() || !canStart() || busy || sources.get(caseId)?.availability !== "ready") return;
    clearResults();
    activeCase = caseId;
    results.hidden = false;
    status.textContent = "Checking public photos…";
    working(true);
    try {
      const result = await post("scan", {caseId});
      if (!current() || activeCase !== caseId) return;
      if (!Array.isArray(result.candidates) || typeof result.limited !== "boolean") throw new Error("The scan could not be confirmed.");
      const entries = result.candidates.map(safeCandidate).filter(Boolean);
      entries.forEach((item, index) => candidates.set(String(index), item));
      list.innerHTML = entries.map(candidateForm).join("");
      const count = entries.length;
      status.textContent = count ? `${count} possible ${count === 1 ? "copy" : "copies"} found.` : "No possible copies surfaced in this scan.";
      if (result.limited || count !== result.candidates.length) status.textContent += " Some public photos were outside this scan or could not be checked.";
      heading.focus();
    } catch (problem) {
      if (!current() || activeCase !== caseId || accessLost(problem)) return;
      status.textContent = "";
      error.textContent = problem.status === 400 || problem.status === 409 ? problem.message : "The copy check could not be completed. Try again.";
      error.hidden = false;
      error.focus();
    } finally {
      if (current()) working(false);
    }
  });

  async function save(form, decision, reason, alert) {
    const caseId = activeCase, index = form.dataset.copyCandidate;
    const match = candidates.get(index);
    if (!current() || !canStart() || busy || !match) return;
    working(true);
    form.elements.reason.disabled = true;
    try {
      const result = await post("decide", {caseId, candidate:match.candidate, decision, reason});
      if (!current() || activeCase !== caseId) return;
      if (result.decision?.decision !== decision) throw new Error("The decision could not be confirmed.");
      candidates.delete(index);
      form.remove();
      status.textContent = decision === "remove" ? "Confirmed copy removed." : "Candidate dismissed.";
      if (!confirmation) status.focus();
    } catch (problem) {
      if (!current() || activeCase !== caseId || accessLost(problem)) return;
      alert.textContent = problem.status === 400 || problem.status === 409 ? problem.message
        : "The decision could not be confirmed. Your reason is still here. Try again.";
      alert.hidden = false;
      if (!confirmation) alert.focus();
    } finally {
      if (current()) {
        form.elements.reason.disabled = false;
        working(false);
      }
    }
  }

  list.addEventListener("submit", event => {
    event.preventDefault();
    const form = event.target, button = event.submitter, decision = button?.value;
    if (!current() || !canStart() || busy || !candidates.has(form.dataset.copyCandidate) || !["remove", "dismiss"].includes(decision)) return;
    const reason = form.elements.reason.value.trim(), alert = form.querySelector("[data-copy-candidate-error]");
    if (reason.length < 12 || reason.length > 600) {
      alert.textContent = "Write a private reason of 12–600 characters.";
      alert.hidden = false;
      form.elements.reason.focus();
      return;
    }
    alert.hidden = true;
    if (decision === "dismiss") { void save(form, decision, reason, alert); return; }
    confirmation = openModal({
      title:"Remove this confirmed copy?",
      bodyHtml:"<p>Only continue if you reviewed the candidate and confirmed it is a copy. This removes that version and records your decision.</p>",
      returnFocus:() => current() ? form.isConnected ? alert.hidden ? button : alert : status : null,
      onClose:() => { confirmation = null; },
      buttons:[{label:"Cancel", class:"btn-teal"}, {label:"Remove confirmed copy", class:"btn-danger",
        onClick:() => save(form, decision, reason, alert)}],
    });
  });

  return {show, clear};
}
