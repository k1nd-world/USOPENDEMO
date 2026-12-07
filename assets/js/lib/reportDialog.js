import * as reportStore from "../store.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { escapeHtml } from "./util.js";

export const REPORT_REASONS = ["Personal abuse", "Hate or discrimination", "Threat or safety concern", "Spam or off-topic"];
let dialogNumber = 0;

export function savedReportFor(userId, targetType, targetId) {
  return reportStore.getReportFor?.(userId, targetType, targetId) || null;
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

function contextHtml({targetType, text, author, imageUrl, imageAlt}) {
  const image = targetType === "post" && safeImage(imageUrl);
  const excerpt = reportExcerpt(text);
  const photoOnly = image && (!excerpt || /^[📷📸\s]+$/u.test(excerpt));
  const description = reportExcerpt(imageAlt || "Attached image", 160);
  return `<section class="report-dialog-context" aria-label="${targetType === "post" ? "Post" : "Comment"} being reported">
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
  const context = contextHtml({targetType, text, author, imageUrl, imageAlt});
  const disclosure = '<p class="report-dialog-disclosure">This preview keeps reports in this browser on this device; they are not sent to the moderation team.</p>';
  const closeHook = () => { if (currentContext()) onClose?.(); };

  const showSaved = (report) => openModal({
    title:"Report saved on this device",
    bodyHtml:`<div class="report-dialog" data-report-dialog data-report-state="saved"><p class="report-dialog-status" role="status">Reported</p>${context}
      <dl class="report-dialog-saved"><dt>Saved reason</dt><dd>${escapeHtml(report.reason)}</dd></dl>${disclosure}</div>`,
    buttons:[{label:"Close",class:"btn-primary"}], onClose:closeHook,
  });

  const existing = savedReportFor(user.id, targetType, targetId);
  if (existing) return showSaved(existing);

  const id = "report-choice-" + (++dialogNumber);
  let closed = false;
  let saving = false;
  const close = openModal({
    title:`Report this ${targetType}`,
    bodyHtml:`<div class="report-dialog" data-report-dialog="${id}" data-report-state="choose">${context}${disclosure}
      <fieldset class="report-dialog-reasons" data-report-reasons><legend>Choose a reason</legend>
        ${REPORT_REASONS.map((reason, index) => `<label class="report-dialog-reason" for="${id}-${index}"><input id="${id}-${index}" type="radio" name="${id}" value="${escapeHtml(reason)}"><span>${escapeHtml(reason)}</span></label>`).join("")}
      </fieldset><p class="form-error" data-report-error id="${id}-error" role="alert" hidden></p>
      <p>Choose Confirm report to save your selected reason on this device.</p></div>`,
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
        button.textContent = "Saving on this device…";
        let result;
        try {
          result = await reportStore.addReport(user, targetType, targetId, selected);
        } catch {
          result = {ok:false};
        }
        button.textContent = "Confirm report";
        if (!result.ok || !result.report || !result.persisted) {
          saving = false;
          showError(result.error || "We couldn’t save this report on this device. Your selected reason is kept. Try again.");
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
