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
    <p>Check public feed and profile photos in batches after an intimate image removal. Progress is saved. New public uploads are checked in the background. Open each possible copy and review it before making a decision.</p>
    <div data-copy-cases></div>
    <div data-copy-results hidden>
      <h4 data-copy-heading tabindex="-1">Possible copies</h4>
      <p data-copy-status role="status" tabindex="-1"></p>
      <button type="button" class="btn btn-ghost btn-sm" data-copy-next hidden>Continue checking</button>
      <p class="form-error" data-copy-error role="alert" tabindex="-1" hidden></p>
      <div data-copy-candidates></div>
    </div>`;
  const [cases, results, heading, status, error, list, next] =
    ["cases", "results", "heading", "status", "error", "candidates", "next"].map(name => section.querySelector(`[data-copy-${name}]`));
  const sources = new Map(), candidates = new Map();
  let activeCase = "", busy = false, confirmation = null, nextIndex = 0;

  function clearResults() {
    activeCase = "";
    candidates.clear();
    list.innerHTML = "";
    status.textContent = "";
    error.textContent = "";
    error.hidden = true;
    next.hidden = true;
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
      ${Number.isSafeInteger(item.pendingCount) && item.pendingCount > 0
        ? `<p><strong>${item.pendingCount} possible ${item.pendingCount === 1 ? "copy" : "copies"} awaiting review</strong></p>` : ""}
      ${item.availability === "ready"
        ? `<button type="button" class="btn btn-ghost btn-sm" data-copy-scan="${escapeHtml(item.caseId)}">${item.pendingCount > 0 || item.progress?.complete
          ? "Review possible copies" : item.progress?.examined > 0 ? "Continue checking photos" : "Find possible copies"}</button>`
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

  function showCandidates(entries) {
    const received = new Set(entries.map(item => item.candidate));
    for (const form of list.querySelectorAll("[data-copy-candidate]")) {
      const index = form.dataset.copyCandidate;
      if (received.has(candidates.get(index)?.candidate)) continue;
      candidates.delete(index);
      form.remove();
    }
    const retained = new Set([...candidates.values()].map(item => item.candidate));
    for (const item of entries) {
      if (retained.has(item.candidate)) continue;
      const index = String(nextIndex++);
      candidates.set(index, item);
      list.insertAdjacentHTML("beforeend", candidateForm(item, index));
    }
  }

  async function scan(caseId) {
    if (!current() || !canStart() || busy || sources.get(caseId)?.availability !== "ready") return;
    if (activeCase !== caseId) {
      clearResults();
      activeCase = caseId;
    }
    error.hidden = true;
    results.hidden = false;
    status.textContent = "Checking public photos…";
    working(true);
    try {
      const result = await post("scan", {caseId});
      if (!current() || activeCase !== caseId) return;
      if (!Array.isArray(result.candidates) || typeof result.limited !== "boolean") throw new Error("The scan could not be confirmed.");
      const entries = result.candidates.map(safeCandidate).filter(Boolean);
      showCandidates(entries);
      const count = entries.length;
      status.textContent = count ? `${count} possible ${count === 1 ? "copy" : "copies"} awaiting review.` : "No possible copies awaiting review.";
      const progress = result.progress;
      if (progress && Number.isSafeInteger(progress.examined) && Number.isSafeInteger(progress.skipped)) {
        const checked = progress.examined - progress.skipped;
        status.textContent += ` ${checked} existing public ${checked === 1 ? "photo" : "photos"} checked.`;
        if (progress.skipped) status.textContent += ` ${progress.skipped} could not be checked.`;
        if (!progress.complete) status.textContent += " More existing photos are waiting to be checked.";
      } else if (result.limited) status.textContent += " Some public photos were outside this scan or could not be checked.";
      if (result.additionalCandidates) status.textContent += " Review candidates here and refresh to see more.";
      if (count !== result.candidates.length) status.textContent += " Some candidate links could not be opened.";
      next.hidden = false;
      next.textContent = progress && !progress.complete ? "Continue checking" : "Refresh possible copies";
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
  }

  cases.addEventListener("click", event => { void scan(event.target.closest("[data-copy-scan]")?.dataset.copyScan); });
  next.addEventListener("click", () => { void scan(activeCase); });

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
