import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { conversationHref, safeConversationId } from "../lib/conversation.js";
import { escapeHtml } from "../lib/util.js";
import { hideReportedLink } from "../lib/safetyVisibility.js";

const TYPES = {
  "community-standards":"Content that breaks the community standards",
  illegal:"Content that may be illegal",
  "child-safety":"Content that could harm a child",
  "immediate-safety":"An immediate threat or safety concern",
  "intimate-image":"An intimate image shared without consent",
  complaint:"A complaint about K1ND.WORLD’s safety decisions or process",
  "intimate-complaint":"A complaint about an intimate image report",
};
const STATUS = {received:"Received", reviewing:"In review", closed:"Decision recorded"};

function request(path, body) {
  return serverRequest(path, {
    method:"POST",
    headers:{"Content-Type":"application/json", "X-K1ND-Safety-Form":"public"},
    body:JSON.stringify(body),
  });
}

function prefilledLink() {
  const params = new URLSearchParams(window.location.search);
  const post = params.get("post"), reply = params.get("reply"), profile = params.get("profile");
  const reaction = params.get("reaction");
  if (reaction && /^arena_msg_[0-9a-f]{32}$/.test(reaction)) return "/arena?reaction=" + reaction;
  if (safeConversationId(post)) return conversationHref(post, {replyId:reply});
  if (safeConversationId(profile)) return "/user/" + encodeURIComponent(profile);
  if (params.get("from") === "matchday") return "/arena";
  return "";
}

function localLink(value) {
  if (!value.trim()) return "";
  const url = new URL(value.trim(), window.location.origin);
  if (url.origin !== window.location.origin || url.username || url.password) throw new Error("Use a link to the content on K1ND.WORLD.");
  return url.pathname + url.search + url.hash;
}

export function renderSafety(outlet) {
  const source = prefilledLink();
  outlet.innerHTML = `<div class="safety-wrap">
    <header class="page-head"><h1>Safety and support</h1></header>
    <p>Report something you saw on K1ND.WORLD or make a complaint about how we handled a safety issue. Anyone affected can use this form. The safety team reviews requests before taking action.</p>
    <div class="safety-links"><a data-link href="/about">Community standards</a><a href="https://k1nd.world/privacy.html">Privacy</a><a href="#check-safety-request">Check a request</a></div>
    <section class="info-card" aria-labelledby="safety-form-title">
      <h2 id="safety-form-title">Send a report or complaint</h2>
      <form class="profile-edit-form" data-safety-form>
        <label class="field"><span>What can we help with?</span><select name="kind" required>
          <option value="">Choose a reason</option>
          ${Object.entries(TYPES).map(([key, label]) => `<option value="${key}">${label}</option>`).join("")}
        </select></label>
        <label class="field"><span>Link to the content (optional)</span><input name="link" maxlength="500" inputmode="url" value="${escapeHtml(source)}" placeholder="Paste a K1ND.WORLD link" aria-describedby="safety-link-help"></label>
        <p id="safety-link-help" class="muted">If you can’t share a link, tell us where you saw it. Please leave out the image itself.</p>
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
        <p role="alert" data-safety-error class="form-error" hidden></p>
        <div><button type="submit" class="btn btn-teal">Send to the safety team</button></div>
      </form>
      <div class="safety-receipt" data-safety-receipt tabindex="-1" hidden>
        <h3>Request received</h3><p data-safety-content-hidden hidden></p><p>Save your private reference to check for an outcome. The team may ask for more information, take action, or explain why it closed the request.</p>
        <label class="field"><span>Private reference</span><input readonly data-safety-reference></label>
        <button type="button" class="btn btn-ghost" data-safety-copy>Copy reference</button>
        <p role="status" data-safety-copied></p>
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
    </section>
    <section class="info-card" id="moderation-actions" aria-labelledby="moderation-actions-title">
      <h2 id="moderation-actions-title" tabindex="-1">If your content was hidden</h2>
      <p>The safety team may temporarily hide content during an urgent review. If you disagree with a decision, use the complaints option and tell us what you want the team to reconsider.</p>
      <a href="#safety-form-title">Make a complaint</a>
    </section>
    <p class="safety-emergency">If someone is in immediate danger in the UK, call 999.</p>
  </div>`;
  const form = outlet.querySelector("[data-safety-form]");
  const statusForm = outlet.querySelector("[data-safety-status]");
  const receipt = outlet.querySelector("[data-safety-receipt]");
  const error = outlet.querySelector("[data-safety-error]");
  const referenceInput = outlet.querySelector("[data-safety-reference]");
  let previousPayload = null;
  function configureForm() {
    const urgent = form.elements.kind.value === "intimate-image";
    const fieldset = form.querySelector("[data-safety-intimate]");
    fieldset.hidden = fieldset.disabled = !urgent;
    form.elements.contact.required = form.elements.standing.required = form.elements.goodFaith.required = urgent;
    form.querySelector("[data-safety-contact-label]").textContent = urgent ? "Contact email (required)" : "Contact email (optional)";
  }
  form.elements.kind.addEventListener("change", configureForm);
  configureForm();
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    error.hidden = true;
    try {
      const fields = new FormData(form);
      const body = {
        kind:fields.get("kind"), link:localLink(fields.get("link")), details:fields.get("details").trim(),
        contact:fields.get("contact").trim(), standing:fields.get("standing"), goodFaith:fields.has("goodFaith"),
      };
      const key = JSON.stringify(body);
      const reference = previousPayload?.key === key ? previousPayload.reference : crypto.randomUUID();
      previousPayload = {key, reference};
      const result = await request("/api/safety/submit", {...body, reference});
      if (!result?.request) return;
      const hidden = !body.kind.includes("complaint") && hideReportedLink(body.link);
      if (!form.isConnected) return;
      if (hidden) {
        const note = receipt.querySelector("[data-safety-content-hidden]");
        note.textContent = "We hid the reported content from your view. The safety team will review it.";
        note.hidden = false;
      }
      form.reset();
      form.hidden = true;
      receipt.hidden = false;
      referenceInput.value = reference;
      statusForm.elements.reference.value = reference;
      receipt.focus();
    } catch (problem) {
      if (form.isConnected) { error.textContent = problem.status ? problem.message : "We couldn’t confirm your request. Check the link and try again. Your details are still here."; error.hidden = false; }
    } finally { button.disabled = false; }
  });
  outlet.querySelector("[data-safety-copy]").addEventListener("click", async () => {
    const result = outlet.querySelector("[data-safety-copied]");
    try { await navigator.clipboard.writeText(referenceInput.value); result.textContent = "Reference copied."; }
    catch { referenceInput.focus(); referenceInput.select(); result.textContent = "Copy the selected reference to keep it."; }
  });
  statusForm.addEventListener("submit", async event => {
    event.preventDefault();
    const button = statusForm.querySelector('button[type="submit"]');
    const result = outlet.querySelector("[data-safety-status-result]");
    const message = outlet.querySelector("[data-safety-status-message]");
    button.disabled = true; result.textContent = "Checking…"; message.textContent = "";
    try {
      const {request: item} = await request("/api/safety/status", {reference:statusForm.elements.reference.value.trim().toLowerCase()});
      if (!statusForm.isConnected) return;
      result.textContent = item ? STATUS[item.status] || "Received" : "No safety request matches that reference.";
      if (item?.reply) message.textContent = item.reply;
    } catch (problem) {
      if (statusForm.isConnected) result.textContent = problem.status ? problem.message : "We couldn’t check your request. Try again.";
    } finally { button.disabled = false; }
  });
  if (window.location.hash === "#moderation-actions") {
    requestAnimationFrame(() => outlet.querySelector("#moderation-actions-title")?.focus());
  }
}
