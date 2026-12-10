import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { conversationHref, conversationRequest, safeConversationId } from "../lib/conversation.js";
import { escapeHtml } from "../lib/util.js";
import { hideReportedLink, publicAvatarVersion } from "../lib/safetyVisibility.js";

const TYPES = {
  "community-standards":"Content that breaks the community standards",
  illegal:"Content that may be illegal",
  "child-safety":"Content that could harm a child",
  "immediate-safety":"An immediate threat or safety concern",
  "intimate-image":"An intimate image shared without consent",
  complaint:"Complaint about a safety decision or process",
  "intimate-complaint":"Complaint about an intimate image report",
};
const STATUS = {received:"Received", reviewing:"In review", closed:"Decision recorded"};

function privateReference(value) { return value.trim().toLowerCase(); }

function request(path, body) {
  return serverRequest(path, {
    method:"POST",
    headers:{"Content-Type":"application/json", "X-K1ND-Safety-Form":"public"},
    body:JSON.stringify(body),
  });
}

function prefilledLink() {
  const params = new URLSearchParams(window.location.search);
  const targets = ["post", "profile", "reaction", "from", "avatar"];
  if (targets.filter(name => params.has(name)).length !== 1
      || [...targets, "reply"].some(name => params.getAll(name).length > 1)) return "";
  const post = params.get("post"), reply = params.get("reply"), profile = params.get("profile");
  const reaction = params.get("reaction");
  if (params.has("reply") && (!post || !safeConversationId(reply))) return "";
  if (params.has("avatar")) {
    const link = `/api/profile/avatars/${params.get("avatar")}.jpg`;
    return publicAvatarVersion(link) ? link : "";
  }
  if (reaction && /^arena_msg_[0-9a-f]{32}$/.test(reaction)) return "/arena?reaction=" + reaction;
  if (safeConversationId(post)) return conversationHref(post, {replyId:reply});
  if (safeConversationId(profile)) return "/user/" + encodeURIComponent(profile);
  if (params.get("from") === "matchday") return "/arena";
  return "";
}

function localLink(value) {
  if (!value.trim()) return "";
  const url = new URL(value.trim(), window.location.origin);
  if (url.origin !== window.location.origin || url.username || url.password || url.pathname.startsWith("//")) {
    throw new Error("Use a link to the content on K1ND.WORLD.");
  }
  return url.pathname + url.search + url.hash;
}

function linkedContent(value) {
  let link;
  try { link = localLink(value); }
  catch { return ""; }
  if (!link) return "";
  if (publicAvatarVersion(link)) return "Profile photo";
  const url = new URL(link, window.location.origin);
  const params = url.searchParams;
  if (["post", "reply", "reaction"].some(name => params.getAll(name).length > 1)) return "";
  if ((url.pathname === "/" || url.pathname === "/feed") && !params.has("reaction")) {
    const { postId, replyId, replyRequested } = conversationRequest(params);
    if (postId) return replyRequested ? (replyId ? "Feed reply" : "") : "Feed post";
  }
  if (url.pathname === "/arena" && !params.has("post") && !params.has("reply")) {
    if (!params.has("reaction")) return "Matchday room";
    if (/^arena_msg_[0-9a-f]{32}$/.test(params.get("reaction"))) return "Matchday reaction";
  }
  return /^\/user\/[A-Za-z0-9_.-]{1,160}$/.test(url.pathname) ? "Profile" : "";
}

export function renderSafety(outlet) {
  const source = prefilledLink();
  outlet.innerHTML = `<div class="safety-wrap">
    <header class="page-head"><h1>Safety and support</h1></header>
    <p>Report something that worries you or ask us to review a safety decision. You can do either without an account.</p>
    <div class="safety-links"><a data-link href="/safety?reason=child-safety">Report a concern about a child</a><a href="#safety-form-title" data-safety-complaint>Make a complaint</a><a href="#check-safety-request">Check a request</a></div>
    <p class="safety-emergency">If someone is in immediate danger in the UK, call 999.</p>
    <section class="info-card" aria-labelledby="safety-form-title">
      <h2 id="safety-form-title">Send a report or complaint</h2>
      <form class="profile-edit-form" data-safety-form>
        <label class="field"><span>What can we help with?</span><select name="kind" required>
          <option value="">Choose a reason</option>
          ${Object.entries(TYPES).map(([key, label]) => `<option value="${key}">${label}</option>`).join("")}
        </select></label>
        <div data-safety-original-field hidden>
          <label class="field"><span>Original private reference (optional)</span><input name="originalReference" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="64" aria-describedby="safety-original-help safety-original-error"></label>
          <p id="safety-original-error" class="form-error" role="alert" hidden></p>
          <p id="safety-original-help" class="muted">Use the reference from your original intimate image report. We’ll use that report to find the content. If you’ve lost it, leave this blank and tell us enough to find your report.</p>
        </div>
        <div data-safety-link-fields>
          <p class="safety-target" id="safety-link-target" role="status" hidden>Linked content <strong data-safety-target></strong></p>
          <label class="field"><span>Link to the content (optional)</span><input name="link" maxlength="500" inputmode="url" value="${escapeHtml(source)}" placeholder="Paste a K1ND.WORLD link" aria-describedby="safety-link-help safety-link-error"></label>
          <p id="safety-link-error" class="form-error" hidden></p>
          <p id="safety-link-help" class="muted">If you can’t share a link, tell us where you saw it. Please leave out the image itself.</p>
        </div>
        <label class="field"><span>What happened?</span><textarea name="details" rows="4" minlength="12" maxlength="1600" required aria-describedby="safety-detail-help"></textarea></label>
        <p id="safety-detail-help" class="muted">Include enough to help us find it. If this is about an earlier decision, you can give the date and what you want us to review.</p>
        <fieldset class="safety-intimate" data-safety-intimate hidden>
          <legend>About this intimate image report</legend>
          <label class="field"><span>Who are you reporting for?</span><select name="standing">
            <option value="">Choose one</option><option value="depicted">I’m shown in the image</option><option value="representative">I’m acting for someone shown in the image</option>
          </select></label>
          <label class="safety-checkbox"><input type="checkbox" name="goodFaith"><span>I’m making this report in good faith. To the best of my knowledge, the information is true.</span></label>
        </fieldset>
        <label class="field"><span data-safety-contact-label>Contact email (optional)</span><input type="email" name="contact" autocomplete="email" maxlength="160" aria-describedby="safety-contact-help"></label>
        <p id="safety-contact-help" class="muted">The safety team uses these details to review your request and contact you if needed. Your report and email never appear on the site.</p>
        <p role="alert" data-safety-error class="form-error" tabindex="-1" hidden></p>
        <div><button type="submit" class="btn btn-teal">Send to the safety team</button></div>
      </form>
      <div class="safety-receipt" data-safety-receipt tabindex="-1" hidden>
        <h3>Request received</h3><p data-safety-content-hidden hidden></p><p>Save your private reference to check for an outcome. The team may ask for more information, take action, or explain why it closed the request.</p>
        <label class="field"><span>Private reference</span><input readonly data-safety-reference></label>
        <button type="button" class="btn btn-ghost" data-safety-copy>Copy reference</button>
        <p role="status" data-safety-copied></p>
        <button type="button" class="btn btn-ghost" data-safety-receipt-complaint hidden>Make a priority complaint about this report</button>
      </div>
    </section>
    <section class="info-card" id="check-safety-request" aria-labelledby="safety-status-title">
      <h2 id="safety-status-title">Check a safety request</h2>
      <form class="profile-edit-form" data-safety-status>
        <label class="field"><span>Private reference</span><input name="reference" required autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="36"></label>
        <div><button class="btn btn-ghost" type="submit">Check status</button></div>
      </form>
      <p data-safety-status-result role="status"></p>
      <p data-safety-status-message></p>
      <button type="button" class="btn btn-ghost" data-safety-status-complaint hidden>Make a priority complaint about this report</button>
    </section>
    <section class="info-card" id="moderation-actions" aria-labelledby="moderation-actions-title">
      <h2 id="moderation-actions-title" tabindex="-1">If your content was hidden</h2>
      <p>The safety team may temporarily hide content during an urgent review. If you disagree with a decision, use the complaints option and tell us what you want the team to reconsider.</p>
      <a href="#safety-form-title" data-safety-complaint>Make a complaint</a>
    </section>
    <section class="info-card" id="privacy-requests" aria-labelledby="privacy-requests-title">
      <h2 id="privacy-requests-title" tabindex="-1">Privacy requests</h2>
      <p>Email us to ask for a copy of your personal information, a correction, account deletion or help with a privacy concern. Include your handle if you have one. Leave passwords, access codes and identity documents out of your first message.</p>
      <div class="safety-links"><a href="mailto:info@k1nd.world?subject=K1ND.WORLD%20privacy%20request">Email info@k1nd.world</a><a data-link href="/delete-account">Delete your account</a></div>
    </section>
    <div class="safety-links"><a data-link href="/about">Community standards</a><a href="https://k1nd.world/privacy.html">Website privacy notice</a></div>
  </div>`;
  const form = outlet.querySelector("[data-safety-form]");
  const statusForm = outlet.querySelector("[data-safety-status]");
  const receipt = outlet.querySelector("[data-safety-receipt]");
  const error = outlet.querySelector("[data-safety-error]");
  const referenceInput = outlet.querySelector("[data-safety-reference]");
  const receiptComplaint = outlet.querySelector("[data-safety-receipt-complaint]");
  const statusComplaint = outlet.querySelector("[data-safety-status-complaint]");
  const statusReference = statusForm.elements.reference;
  const originalField = form.elements.originalReference;
  const originalError = outlet.querySelector("#safety-original-error");
  const linkField = form.elements.link;
  const linkError = outlet.querySelector("#safety-link-error");
  const target = outlet.querySelector("[data-safety-target]");
  let previousPayload = null, checkedOriginal = "";
  function clearOriginalError() {
    originalField.removeAttribute("aria-invalid");
    originalError.hidden = true;
  }
  function configureOriginal() {
    const intimateComplaint = form.elements.kind.value === "intimate-complaint";
    form.querySelector("[data-safety-original-field]").hidden = originalField.disabled = !intimateComplaint;
    form.querySelector("[data-safety-link-fields]").hidden = linkField.disabled = intimateComplaint && !!privateReference(originalField.value);
    clearOriginalError();
  }
  function configureForm() {
    const urgent = form.elements.kind.value === "intimate-image";
    const fieldset = form.querySelector("[data-safety-intimate]");
    fieldset.hidden = fieldset.disabled = !urgent;
    form.elements.contact.required = form.elements.standing.required = form.elements.goodFaith.required = urgent;
    form.querySelector("[data-safety-contact-label]").textContent = urgent ? "Contact email (required)" : "Contact email (optional)";
    form.querySelector("#safety-detail-help").textContent = form.elements.kind.value === "child-safety"
      ? "Tell us what worried you and where it happened. You can report something about yourself or someone else. Share only the details we need to help."
      : "Include enough to help us find it. If this is about an earlier decision, you can give the date and what you want us to review.";
    configureOriginal();
  }
  form.elements.kind.addEventListener("change", configureForm);
  originalField.addEventListener("input", configureOriginal);
  const reasons = new URLSearchParams(window.location.search).getAll("reason");
  const initialReason = reasons.length === 1 && ["intimate-image", "intimate-complaint", "child-safety"].includes(reasons[0]) ? reasons[0] : "";
  if (initialReason) form.elements.kind.value = initialReason;
  configureForm();
  function updateLinkedContent() {
    linkField.removeAttribute("aria-invalid");
    linkError.hidden = true;
    const label = linkedContent(linkField.value);
    target.textContent = label;
    target.parentElement.hidden = !label;
  }
  linkField.addEventListener("input", updateLinkedContent);
  updateLinkedContent();

  function startComplaint(kind, original = "") {
    if (form.querySelector('button[type="submit"]').disabled) return;
    if (form.hidden) {
      receipt.hidden = true;
      receiptComplaint.hidden = true;
      referenceInput.value = "";
      outlet.querySelector("[data-safety-copied]").textContent = "";
    }
    form.hidden = false;
    form.elements.kind.value = kind;
    originalField.value = original;
    error.hidden = true;
    configureForm();
    if (original) form.elements.details.focus();
    else form.elements.kind.focus();
  }

  for (const link of outlet.querySelectorAll("[data-safety-complaint]")) {
    link.addEventListener("click", event => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      startComplaint("complaint");
    });
  }
  receiptComplaint.addEventListener("click", () => {
    if (!receiptComplaint.hidden) startComplaint("intimate-complaint", referenceInput.value);
  });
  statusComplaint.addEventListener("click", () => {
    if (!statusComplaint.hidden && checkedOriginal && checkedOriginal === privateReference(statusReference.value)) {
      startComplaint("intimate-complaint", checkedOriginal);
    }
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    error.hidden = true;
    clearOriginalError();
    updateLinkedContent();
    const originalReference = originalField.disabled ? "" : privateReference(originalField.value);
    let link;
    try { link = linkField.disabled ? "" : localLink(linkField.value); }
    catch {
      linkError.textContent = "Use a link to the content on K1ND.WORLD.";
      linkError.hidden = false;
      linkField.setAttribute("aria-invalid", "true");
      linkField.focus();
      return;
    }
    button.disabled = true;
    try {
      const fields = new FormData(form);
      const body = {
        kind:fields.get("kind"), link, details:fields.get("details").trim(),
        contact:fields.get("contact").trim(), standing:fields.get("standing"), goodFaith:fields.has("goodFaith"),
      };
      if (body.kind === "intimate-complaint" && originalReference) body.originalReference = originalReference;
      const key = JSON.stringify(body);
      const reference = previousPayload?.key === key ? previousPayload.reference : crypto.randomUUID();
      previousPayload = {key, reference};
      const result = await request("/api/safety/submit", {...body, reference});
      if (!result?.request) throw new Error("Missing safety receipt.");
      const hidden = !body.kind.includes("complaint") && hideReportedLink(body.link);
      if (!form.isConnected) return;
      const visibilityNote = receipt.querySelector("[data-safety-content-hidden]");
      visibilityNote.textContent = hidden ? "We hid the reported content from your view. The safety team will review it." : "";
      visibilityNote.hidden = !hidden;
      previousPayload = null;
      form.reset();
      form.hidden = true;
      receipt.hidden = false;
      receiptComplaint.hidden = result.request.kind !== "intimate-image";
      referenceInput.value = reference;
      statusReference.value = reference;
      resetStatus();
      receipt.focus();
    } catch (problem) {
      if (form.isConnected) {
        if (problem.code === "safety_original_reference" && !originalField.disabled) {
          if (privateReference(originalField.value) === originalReference) {
            originalField.setAttribute("aria-invalid", "true");
            originalError.textContent = problem.message;
            originalError.hidden = false;
            originalField.focus();
          }
        } else {
          error.textContent = problem.status ? problem.message : "We couldn’t confirm your request. Try again. Your details are still here.";
          error.hidden = false;
          error.focus();
        }
      }
    } finally { button.disabled = false; }
  });
  outlet.querySelector("[data-safety-copy]").addEventListener("click", async () => {
    const result = outlet.querySelector("[data-safety-copied]");
    try { await navigator.clipboard.writeText(referenceInput.value); result.textContent = "Reference copied."; }
    catch { referenceInput.focus(); referenceInput.select(); result.textContent = "Copy the selected reference to keep it."; }
  });
  const statusResult = outlet.querySelector("[data-safety-status-result]");
  const statusMessage = outlet.querySelector("[data-safety-status-message]");
  function resetStatus() {
    checkedOriginal = "";
    statusComplaint.hidden = true;
    statusResult.textContent = "";
    statusMessage.textContent = "";
  }
  statusReference.addEventListener("input", resetStatus);
  statusForm.addEventListener("submit", async event => {
    event.preventDefault();
    const button = statusForm.querySelector('button[type="submit"]');
    if (button.disabled) return;
    const reference = privateReference(statusReference.value);
    resetStatus();
    button.disabled = true; statusResult.textContent = "Checking…";
    try {
      const {request: item} = await request("/api/safety/status", {reference});
      if (!statusForm.isConnected || privateReference(statusReference.value) !== reference) return;
      statusResult.textContent = item ? STATUS[item.status] || "Received" : "No safety request matches that reference.";
      if (item?.reply) statusMessage.textContent = item.reply;
      if (item?.kind === "intimate-image") {
        checkedOriginal = reference;
        statusComplaint.hidden = false;
      }
    } catch (problem) {
      if (statusForm.isConnected && privateReference(statusReference.value) === reference) {
        statusResult.textContent = problem.status ? problem.message : "We couldn’t check your request. Try again.";
      }
    } finally { button.disabled = false; }
  });
  if (window.location.hash === "#privacy-requests") {
    requestAnimationFrame(() => outlet.querySelector("#privacy-requests-title")?.focus());
  } else if (window.location.hash === "#moderation-actions") {
    requestAnimationFrame(() => outlet.querySelector("#moderation-actions-title")?.focus());
  } else if (initialReason) {
    requestAnimationFrame(() => { if (form.isConnected) form.elements.kind.focus(); });
  }
}
