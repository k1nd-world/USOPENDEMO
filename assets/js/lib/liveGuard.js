// assets/js/lib/liveGuard.js
// Live, pre-entry safety guard for post and comment composers.
// It stops a hard-block pattern on the keystroke/paste that would complete it,
// while submitWithModeration remains the final backstop before publication.

import { moderateContent } from "../moderation.js?v=4.24.1.brand1";

import { moderationGuidance } from "./moderationCopy.js";
import { escapeHtml } from "./util.js";
import { unsupportedEmojiDecision, UNSUPPORTED_EMOJI_MESSAGE } from "./unsupportedEmoji.js";

function ensureMessageBox(textarea) {
  let box = textarea.parentElement?.querySelector(`[data-live-guard-for="${textarea.dataset.guardId || ""}"]`);
  if (box) return box;
  const id = textarea.dataset.guardId || `guard-${Math.random().toString(36).slice(2, 9)}`;
  textarea.dataset.guardId = id;
  box = document.createElement("div");
  box.className = "live-guard";
  box.dataset.liveGuardFor = id;
  box.id = `live-guard-${id}`;
  box.setAttribute("role", "status");
  box.setAttribute("aria-live", "assertive");
  const descriptions = new Set((textarea.getAttribute?.("aria-describedby") || "").split(/\s+/u).filter(Boolean));
  descriptions.add(box.id);
  textarea.setAttribute?.("aria-describedby", [...descriptions].join(" "));
  textarea.insertAdjacentElement("afterend", box);
  return box;
}

function nextValue(textarea, event, insertedText) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  if (event.inputType?.startsWith("delete") || event.inputType?.startsWith("history")) return null;
  const text = insertedText ?? event.data;
  if (text == null) return null;
  return textarea.value.slice(0, start) + text + textarea.value.slice(end);
}

function snapshot(textarea) {
  return {
    value: textarea.value || "",
    start: textarea.selectionStart ?? textarea.value.length,
    end: textarea.selectionEnd ?? textarea.value.length,
    direction: textarea.selectionDirection || "none",
    scrollTop: textarea.scrollTop || 0,
    scrollLeft: textarea.scrollLeft || 0,
  };
}

function restore(textarea, saved) {
  if (textarea.value !== saved.value) textarea.value = saved.value;
  textarea.setSelectionRange(saved.start, saved.end, saved.direction);
  textarea.scrollTop = saved.scrollTop;
  textarea.scrollLeft = saved.scrollLeft;
}

function sentenceBoundary(value, offset) {
  return offset === 0 || /(?:[.!?]\s*|\n\s*\n\s*)$/u.test(value.slice(0, offset));
}

// Recover exact spans only. Quotes, partial sentences and mid-sentence edits
// lack a reliable boundary, so those cases keep the entire previous draft.
function recoverSentences(saved, inserted) {
  if (!sentenceBoundary(saved.value, saved.start) ||
      (saved.end !== saved.value.length && !sentenceBoundary(saved.value, saved.end))) return null;
  if (/["“”«»]|(?:^|\s)['‘]|['’](?=\s|$)/u.test(inserted)) return null;
  const spans = [];
  const boundaries = /[.!?]+(?:\s+|$)/gu;
  let offset = 0;
  for (const match of inserted.matchAll(boundaries)) {
    const end = match.index + match[0].length;
    const span = inserted.slice(offset, end);
    // One-word fragments and abbreviations are not independent sentences.
    if ((span.match(/[\p{L}\p{N}]+/gu) || []).length < 2) return null;
    spans.push(span);
    offset = end;
  }
  if (offset !== inserted.length || spans.length < 2) return null;
  const kept = [];
  let blocked = 0;
  for (const span of spans) {
    const result = moderateContent(span);
    if (result.outcome === "block") blocked += 1;
    else if (result.outcome === "clean") kept.push(span);
    else return null;
  }
  if (!blocked || !kept.length) return null;
  const retained = kept.join("");
  const prefix = saved.value.slice(0, saved.start);
  const suffix = saved.value.slice(saved.end);
  // Do not invent separators, or glue retained text onto an existing word.
  if ((prefix && !/\s$/u.test(prefix) && !/^\s/u.test(retained)) ||
      (suffix && !/\s$/u.test(retained) && !/^\s/u.test(suffix))) return null;
  const value = prefix + retained + suffix;
  if (moderateContent(value).outcome !== "clean") return null;
  return { ...saved, value, start: prefix.length + retained.length, end: prefix.length + retained.length, direction: "none" };
}

function bulkInput(event, text) {
  return /insertFromPaste|insertFromDictation|insertReplacementText/u.test(event.inputType || "") ||
    (text.length > 1 && /[.!?]\s+/u.test(text));
}

export function getLiveGuardIncident(textarea) {
  if (!textarea?.dataset?.liveGuardIncident) return null;
  try {
    const incident = JSON.parse(textarea.dataset.liveGuardIncident);
    // The incident only applies while the exact stopped fragment remains in
    // the composer. Once the person genuinely edits it, normal moderation
    // reassesses the new text from scratch.
    if (String(textarea.value || "").trim() !== String(incident.blockedValue || "").trim()) return null;
    return incident;
  } catch {
    return null;
  }
}

export function clearLiveGuardIncident(textarea) {
  if (textarea?.dataset) delete textarea.dataset.liveGuardIncident;
}

export function attachLiveSafetyGuard(textarea, { onSafeInput, emojiOnly = false } = {}) {
  if (!textarea || textarea.dataset.liveGuardAttached === "true") return;
  textarea.dataset.liveGuardAttached = "true";

  const box = ensureMessageBox(textarea);
  let lastSafe = snapshot(textarea);
  let pendingInput = null;
  let compositionStart = null;
  let composing = false;
  let noticeValue = null;

  function show(result, retained = "previous") {
    noticeValue = textarea.value;
    if (result.category === "unsupported_emoji") {
      textarea.classList.add("guard-blocked");
      textarea.setAttribute?.("aria-invalid", "true");
      box.classList.add("show");
      box.innerHTML = `<span><strong>Emoji not supported.</strong> ${UNSUPPORTED_EMOJI_MESSAGE} ${retained === "existing" ? "Your draft is still here." : "Your previous draft and selection were kept."}</span>`;
      return;
    }
    textarea.dataset.liveGuardIncident = JSON.stringify({
      category: result.category || "blocked_completion",
      reason: result.reason || "A prohibited pattern was stopped before completion",
      blockedValue: String(textarea.value || "").trim(),
      retained,
      createdAt: new Date().toISOString(),
    });
    textarea.classList.add("guard-blocked");
    box.classList.add("show");
    const recovery = retained === "safe_sentences"
      ? "The blocked sentences were not added. Unchanged sentences that passed the check remain in your draft. Review them before publishing."
      : "The blocked input was not added. Your previous draft and selection were kept.";
    box.innerHTML = `<span class="guard-shield" aria-hidden="true">🛡️</span><span><strong>Text blocked.</strong> ${escapeHtml(moderationGuidance(result))} ${recovery}</span>`;
  }

  function isHardBlocked(value) {
    const result = unsupportedEmojiDecision(value) || (emojiOnly ? {outcome:"clean"} : moderateContent(value));
    return result.outcome === "block" ? result : null;
  }

  function accept() {
    const edited = noticeValue !== null && textarea.value !== noticeValue;
    if (edited) {
      textarea.classList.remove("guard-blocked");
      box.classList.remove("show");
      box.innerHTML = "";
      textarea.removeAttribute?.("aria-invalid");
      noticeValue = null;
      // Keep the existing stopped-fragment check for whitespace-only changes.
      if (!getLiveGuardIncident(textarea)) clearLiveGuardIncident(textarea);
    }
    lastSafe = snapshot(textarea);
    if (onSafeInput) onSafeInput(lastSafe.value);
  }

  function reject(result, saved, inserted = "", canRecover = false) {
    const recovered = canRecover && result.category !== "unsupported_emoji" ? recoverSentences(saved, inserted) : null;
    restore(textarea, recovered || saved);
    lastSafe = snapshot(textarea);
    show(result, recovered ? "safe_sentences" : "previous");
    if (onSafeInput) onSafeInput(lastSafe.value);
  }

  function recordSelection() {
    if (!composing && textarea.value === lastSafe.value) lastSafe = snapshot(textarea);
  }
  ["select", "keyup", "pointerup", "focus"].forEach((type) => textarea.addEventListener(type, recordSelection));

  textarea.addEventListener("compositionstart", () => {
    compositionStart = textarea.value === lastSafe.value ? snapshot(textarea) : lastSafe;
    pendingInput = null;
    composing = true;
  });
  textarea.addEventListener("compositionend", () => {
    composing = false;
    const saved = compositionStart || lastSafe;
    compositionStart = null;
    const result = isHardBlocked(textarea.value);
    if (result) reject(result, saved);
    else accept();
    pendingInput = null;
  });

  // Stops the exact keystroke that would complete a prohibited pattern.
  textarea.addEventListener("beforeinput", (event) => {
    if (composing || event.isComposing) return;
    const saved = textarea.value === lastSafe.value ? snapshot(textarea) : lastSafe;
    pendingInput = { saved, inserted: event.data, inputType: event.inputType };
    const prospective = nextValue(textarea, event);
    if (prospective == null) return;
    const result = isHardBlocked(prospective);
    if (!result) return;
    event.preventDefault();
    // Non-cancellable input is restored by the input fallback after mutation.
    if (event.cancelable === false) return;
    reject(result, saved, event.data || "", bulkInput(event, event.data || ""));
    pendingInput = null;
  });

  // Pasted or dragged content is assessed as a whole before it enters the box.
  textarea.addEventListener("paste", (event) => {
    if (composing) { event.preventDefault(); return; }
    const pasted = event.clipboardData?.getData("text/plain");
    if (pasted == null) return;
    const prospective = nextValue(textarea, event, pasted);
    const result = prospective == null ? null : isHardBlocked(prospective);
    if (!result) return;
    const saved = snapshot(textarea);
    event.preventDefault();
    reject(result, saved, pasted, true);
    pendingInput = null;
  });
  textarea.addEventListener("drop", (event) => {
    if (composing) { event.preventDefault(); return; }
    const dropped = event.dataTransfer?.getData("text/plain");
    if (dropped == null) return;
    const prospective = nextValue(textarea, event, dropped);
    const result = prospective == null ? null : isHardBlocked(prospective);
    if (!result) return;
    event.preventDefault();
    reject(result, snapshot(textarea));
    pendingInput = null;
  });

  // Fallback for autofill, speech input, unsupported beforeinput behaviour and
  // direct DOM value changes followed by an input event.
  textarea.addEventListener("input", (event) => {
    if (composing || event.isComposing) return;
    const result = isHardBlocked(textarea.value);
    if (result) {
      const saved = pendingInput?.saved || lastSafe;
      const prefix = saved.value.slice(0, saved.start);
      const suffix = saved.value.slice(saved.end);
      const current = textarea.value;
      // Without a matching single replacement, the mutation is ambiguous.
      const matches = current.length >= prefix.length + suffix.length && current.startsWith(prefix) && current.endsWith(suffix);
      const inserted = matches ? current.slice(prefix.length, current.length - suffix.length) : "";
      const recoveryEvent = { inputType: pendingInput?.inputType || event.inputType };
      reject(result, saved, inserted, matches && bulkInput(recoveryEvent, inserted));
      pendingInput = null;
      return;
    }
    pendingInput = null;
    accept();
  });

  // Never allow an unsafe pre-existing draft to survive a render.
  const initialResult = isHardBlocked(lastSafe.value);
  if (initialResult) {
    if (initialResult.category === "unsupported_emoji") show(initialResult, "existing");
    else reject(initialResult, { ...lastSafe, value: "", start: 0, end: 0 }, lastSafe.value, true);
  }
}
