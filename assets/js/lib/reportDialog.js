import * as reportStore from "../store.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";
import { getCachedMemberReport, sendMemberReport } from "./memberSafety.js";

export const REPORT_REASONS = ["Personal abuse", "Hate or discrimination", "Threat or safety concern", "Spam or off-topic"];
let dialogNumber = 0;

export function savedReportFor(userId, targetType, targetId) {
  return getCachedMemberReport(userId, targetType, targetId);
}

export function reportExcerpt(value, limit = 180) {
  const characters = Array.from(String(value || "").replace(/\s+/gu, " ").trim());
  return characters.length > limit ? characters.slice(0, limit - 1).join("") + "…" : characters.join("");
}

function safeImage(value) {
  return typeof value === "string" && (
    /^\/assets\/images\/[A-Za-z0-9_./-]+\.(?:png|jpe?g|webp|gif)$/iu.test(value) && !value.includes("..") ||
    /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/u.test(value)
  );
}

function contextHtml({targetType, targetId, text, author, imageUrl, imageAlt}) {
  const image = targetType === "post" && safeImage(imageUrl);
  const excerpt = reportExcerpt(text);
  const photoOnly = image && (!excerpt || /^[📷📸\s]+$/u.test(excerpt));
  const description = reportExcerpt(imageAlt || "Attached image", 160);
  return `<section class="report-dialog-context" data-feed-report-id="${escapeHtml(targetId)}" data-feed-report-type="${targetType}" aria-label="${targetType === "post" ? "Post" : "Comment"} being reported">
    <p class="report-dialog-target">${targetType === "post" ? "Post" : "Comment"}${author ? ` by <strong>${escapeHtml(reportExcerpt(author, 60))}</strong>` : ""}</p>
    ${!photoOnly && excerpt ? `<blockquote>${escapeHtml(excerpt)}</blockquote>` : ""}
    ${image ? `<figure><img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(description)}"><figcaption>${escapeHtml(description)}</figcaption></figure>` : ""}
    ${!excerpt && !image ? '<p>Content is no longer available.</p>' : ""}
  </section>`;
}

export function openReportDialog({user, targetType, targetId, text = "", author = "", imageUrl, imageAlt, onSaved, onClose}) {
  if (!["post", "comment"].includes(targetType) || !user?.id || !reportStore.isServerAuthenticated() || reportStore.useCurrentUser().id !== user.id) return false;
  const route = window.location.pathname + window.location.search + (window.location.hash || "");
  const currentContext = () => reportStore.isServerAuthenticated() && reportStore.useCurrentUser().id === user.id &&
    window.location.pathname + window.location.search + (window.location.hash || "") === route;
  const context = contextHtml({targetType, targetId, text, author, imageUrl, imageAlt});
  const disclosure = '<p class="report-dialog-disclosure">Your report is sent privately to the moderation team and saved with your account.</p>';
  const closeHook = () => { if (currentContext()) onClose?.(); };

  const showSaved = (report) => openModal({
    title:"Report sent",
    bodyHtml:`<div class="report-dialog" data-report-dialog data-report-state="saved"><p class="report-dialog-status" role="status">Reported. This content is hidden from your view.</p>
      <dl class="report-dialog-saved"><dt>Your reason</dt><dd>${escapeHtml(report.reason)}</dd><dt>Review status</dt><dd>${escapeHtml({open:"Awaiting review",reviewed:"Reviewed",dismissed:"Dismissed"}[report.status] || "Received")}</dd>${report.resolutionReason ? `<dt>Review reason</dt><dd>${escapeHtml(report.resolutionReason)}</dd>` : ""}</dl>${disclosure}</div>`,
    buttons:[{label:"Close",class:"btn-primary"}], onClose:closeHook,
  });

  const existing = savedReportFor(user.id, targetType, targetId);
  if (existing) return showSaved(existing);
  const legacy = reportStore.getReportFor?.(user.id, targetType, targetId);
  const previousReason = REPORT_REASONS.includes(legacy?.reason) ? legacy.reason : null;

  const id = "report-choice-" + (++dialogNumber);
  let closed = false;
  let saving = false;
  const close = openModal({
    title:`Report this ${targetType}`,
    bodyHtml:`<div class="report-dialog" data-report-dialog="${id}" data-report-state="choose">${context}${disclosure}
      <fieldset class="report-dialog-reasons" data-report-reasons><legend>Choose a reason</legend>
        ${REPORT_REASONS.map((reason, index) => `<label class="report-dialog-reason" for="${id}-${index}"><input id="${id}-${index}" type="radio" name="${id}" value="${escapeHtml(reason)}"${reason === previousReason ? " checked" : ""}><span>${escapeHtml(reason)}</span></label>`).join("")}
      </fieldset><p class="form-error" data-report-error id="${id}-error" role="alert" hidden></p>
      ${previousReason ? '<p>Your earlier reason was saved only on this device. It has not been sent to the moderation team.</p>' : ""}
      <p>Choose Confirm report to send your selected reason to the moderation team.</p></div>`,
    buttons:[
      {label:"Confirm report",class:"btn-primary",closeAfter:false,onClick:async (button) => {
        if (saving) return false;
        const dialog = button?.closest("[role=dialog]");
        const body = dialog?.querySelector("[data-report-dialog]");
        const error = body?.querySelector("[data-report-error]");
        const showError = (message) => { if (error) { error.textContent = message; error.hidden = false; } };
        if (!currentContext()) { showError("Your account or page changed. Close this message and open Report again."); return false; }
        const selected = body?.querySelector('input[type="radio"]:checked')?.value;
        if (!REPORT_REASONS.includes(selected)) {
          showError("Choose a reason before confirming your report.");
          body?.querySelector('input[type="radio"]')?.focus();
          return false;
        }
        if (error) { error.hidden = true; error.textContent = ""; }
        saving = true;
        button.textContent = "Sending report…";
        let result;
        try {
          result = await sendMemberReport(user.id, {targetType,targetId,reason:selected});
        } catch (error) {
          result = {ok:false,error:error?.message === "This contribution is no longer available to report." ? "This contribution is no longer available to report. Close this message and refresh the feed." : null};
        }
        button.textContent = "Confirm report";
        if (!result.ok || !result.report || result.durable !== true) {
          saving = false;
          showError(result.error || "We couldn’t confirm delivery of this report. Your selected reason is kept. Try again.");
          return false;
        }
        const wasClosed = closed;
        if (currentContext()) onSaved?.(result.report, {alreadyReported:!!result.alreadyReported,dialogClosed:wasClosed});
        if (!wasClosed && currentContext()) showSaved(result.report);
        return false;
      }},
      {label:"Cancel",class:"btn-quiet"},
    ],
    onClose:() => { closed = true; closeHook(); },
  });
  const body = document.querySelector(`[data-report-dialog="${id}"]`);
  body?.querySelector('input[type="radio"]')?.focus();
  body?.addEventListener("change", () => {
    const error = body.querySelector("[data-report-error]");
    if (error) { error.hidden = true; error.textContent = ""; }
  });
  return close;
}
