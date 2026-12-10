// assets/js/lib/moderationFlow.js
// The pre-publication gate. Both the comment composer and post composer route
// through here BEFORE anything is written to the public store.

import { moderateContent } from "../moderation.js?v=4.24.1.brand1";
import { logModerationEvent, getBehaviourProfile, useCurrentUser, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { openModal } from "./modal.js";
import { navigate } from "./router.js";
import { moderationGuidance, publicModerationMessage } from "./moderationCopy.js";
import { sealSvg, toast } from "./ui.js";
import { escapeHtml } from "./util.js";
import { enforceOnServer, commitPublicationOnServer } from "../serverEvidence.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { unsupportedEmojiDecision, UNSUPPORTED_EMOJI_MESSAGE } from "./unsupportedEmoji.js";

let focusNavigationVersion = 0, focusNavigationReady = false;
function moderationReturnFocus(user, contentType, postId) {
  if (typeof document === "undefined" || typeof window === "undefined" || !window.location) return undefined;
  if (!focusNavigationReady) {
    window.addEventListener("k1nd:navigate", () => { focusNavigationVersion++; });
    focusNavigationReady = true;
  }
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  if ((contentType === "post" && path !== "/create") || (contentType === "comment" && !["/", "/feed"].includes(path))) return undefined;
  const url = path + window.location.search + window.location.hash, version = focusNavigationVersion;
  const preferInput = document.activeElement?.matches?.(contentType === "post" ? "[data-post-input]" : "[data-comment-input]");
  return () => {
    if (version !== focusNavigationVersion || !isServerAuthenticated() || useCurrentUser()?.id !== user.id
      || url !== (window.location.pathname.replace(/\/+$/, "") || "/") + window.location.search + window.location.hash) return null;
    const scope = document.getElementById("outlet");
    if (contentType === "post") return scope?.querySelector(preferInput ? "[data-post-input]" : "[data-post-submit]") || scope?.querySelector("[data-post-input]");
    const find = selector => [...scope?.querySelectorAll(selector) || []].find(node => node.dataset.id === String(postId));
    return find(preferInput ? "[data-comment-input]" : '[data-action="comment"]') || find("[data-comment-input]");
  };
}

function auditTextForBlockedAttempt(text, category) {
  if (category === "slur" || category === "severe_abuse" || category === "racist_symbol" || category === "discriminatory") {
    return "[prohibited hate content withheld from routine dashboard display]";
  }
  if (category === "personal_contact" || category === "doxxing") {
    return "[personal contact or location information withheld from routine dashboard display]";
  }
  return text;
}

function postCorrectionField(decision, enforcement, imageAnalysis) {
  if (decision.category === "server_media_evidence") return "photo";
  if (enforcement?.serverDecision?.category === decision.category
      && enforcement.serverDecision.outcome === decision.outcome) return "caption";
  if (decision.category === "image_context" || decision.category === "media_safety"
      || (imageAnalysis && decision.category === imageAnalysis.category)) return imageAnalysis?.correctionField || "photo";
  return "caption";
}

function publicationCorrection(error) {
  if (error?.code === "schedule_invalid") {
    return {field:"schedule", message:error.message || "Check the date and time before scheduling."};
  }
  if (error?.code === "photo_description_invalid") {
    return {field:"description", message:"Review the wording in the photo description and try again."};
  }
  if (error?.code === "photo_attachment_invalid") {
    return {field:"photo", message:"We couldn’t attach this photo. Choose it again or replace it before publishing."};
  }
  return null;
}

// submitWithModeration({
//   user, contentType, text, postId?, imageUrl?, imageAlt?, photoKey?, imageAnalysis?,
//   onPublish, onEditRequest?, onReviewSubmitted?
// })
//
// IMPORTANT: warning/review originals never call onPublish. A user must use a
// safer rewrite, edit the content, cancel, or submit it to enhanced moderation.
export async function submitWithModeration({
  user, contentType, text, postId, parentId, sport, imageUrl, imageAlt, photoKey, imageAnalysis, guardIncident,
  moderationContext, schedule, onScheduled,
  onPublish, onEditRequest, onReviewSubmitted, onActionError, onRemovePhoto, onProgress, onCorrection,
}) {
  const trimmed = (text || "").trim();
  if (!trimmed) return;
  const returnFocus = moderationReturnFocus(user, contentType, postId);
  const item = contentType === "comment" ? "comment" : "post";
  const itemTitle = item === "comment" ? "Comment" : "Post";
  let requestedEditField;
  const actionError = (message, stage, details) => {
    if (details?.field) requestedEditField = details.field;
    if (onActionError) onActionError(message, { stage, ...details });
    else toast(message);
  };
  const unsupportedInput = (field = "caption") => {
    if (onActionError) onActionError(UNSUPPORTED_EMOJI_MESSAGE, {
      stage:"check", code:"unsupported_emoji", ...(contentType === "post" ? {field, focus:true} : {}),
    });
    else openModal({title:"Emoji not supported",returnFocus,bodyHtml:`<p>${UNSUPPORTED_EMOJI_MESSAGE}</p><p>Your draft is still here.</p>`,
      buttons:[{label:`Edit ${item}`,class:"btn-primary",onClick:onEditRequest},{label:"Close",class:"btn-quiet"}]});
    return {ok:false,code:"unsupported_emoji"};
  };
  if (unsupportedEmojiDecision(trimmed)) return unsupportedInput();
  if (unsupportedEmojiDecision(imageAlt)) return unsupportedInput("description");
  const publicationMetadata = contentType === "post"
    ? { sport:sport || "tennis", imageUrl, imageAlt, photoKey }
    : { postId, parentId:parentId || null };

  // TODO (production): replace this local rule engine with the trust-and-safety
  // API while preserving the { outcome, category, reason, rewriteSuggestion }
  // contract. Image analysis will likewise come from OCR + visual classifiers,
  // manipulation checks, known-harm hashes and caption/context assessment.
  onProgress?.("caption");
  let result = moderateContent(trimmed, moderationContext || {});
  let enforcement = null;

  const eventContext = () => {
    const assessment = result.analysis?.contextAssessment;
    const conversation = assessment ? {
      postId:postId || null,
      parentId:parentId || null,
      outcome:result.outcome,
      category:result.category,
      targetUserId:assessment.targetAudience?.profileId || moderationContext?.replyTarget?.id || moderationContext?.postAuthor?.id || null,
      targetRole:assessment.targetAudience?.role || "participant role unknown",
      targetIsAthlete:!!assessment.targetAudience?.athlete,
      targetIsU18:!!assessment.targetAudience?.under18,
      speechAct:assessment.speechAct,
      targetScope:assessment.targetScope,
      riskBand:assessment.riskBand,
      riskScore:assessment.riskScore,
      turnsConsidered:assessment.conversation?.historyTurns || 0,
      cumulativeSignals:assessment.conversation?.recentTargetedInterventions || 0,
    } : { postId:postId || null, parentId:parentId || null, outcome:result.outcome, category:result.category };
    conversation.sport = sport || publicationMetadata.sport || null;
    const withMedia = imageAnalysis ? {
      ...conversation,
      mediaOutcome:imageAnalysis.outcome,
      mediaCategory:imageAnalysis.category,
      ocrConfidence:imageAnalysis.ocr?.confidence || 0,
      mediaEvidenceHash:imageAnalysis.sha256 || null,
    } : conversation;
    return enforcement ? {
      ...withMedia,
      serverReceipt:{ id:enforcement.receiptId, signature:enforcement.signature, policyVersion:enforcement.policyVersion, durable:enforcement.durable, publicationId:enforcement.publicationId || null },
    } : withMedia;
  };

  // If the live guard stopped a prohibited completion and the untouched
  // fragment is now being submitted, it must not fall through as clean. This
  // preserves the intervention even for short stems that would be unsafe to
  // classify as abusive in every context on their own.
  if (result.outcome === "clean" && guardIncident) {
    result = {
      outcome: "warning",
      category: "stopped_prohibited_completion",
      reason: "Blocked input was stopped. Review the retained draft before publishing.",
      rewriteSuggestion: undefined,
      rewrite: {
        status:"needs_author_review", preservedPoint:"Retained draft text", removed:"Blocked input",
        rationale:"Your retained text is still a draft. Review it and make any needed edits before trying again.",
      },
    };
  }

  // A text-clean post with media that needs investigation is still held. The
  // whole post moves together so an unsafe image can never ride through behind
  // a clean caption.
  if (imageAnalysis?.outcome === "block") {
    result = {
      outcome:"block",
      category:imageAnalysis.category || "media_safety",
      reason:imageAnalysis.reason || "Prohibited content was found in the image",
      rewrite:{ status:"media_block", preservedPoint:"None validated", removed:"Prohibited media evidence", rationale:"K1ND.WORLD does not rewrite or reproduce prohibited content found inside an image." },
      analysis:result.analysis,
    };
  } else if (result.outcome !== "block" && imageAnalysis?.outcome === "review") {
    result = {
      outcome: "review",
      category: "image_context",
      reason: imageAnalysis.reason || "Image or embedded text requires enhanced moderation",
      rewriteSuggestion: result.rewriteSuggestion,
      rewrite: result.rewrite,
    };
  }

  // The browser decision is advisory. Publication proceeds only after the
  // independent server policy records a signed, durable enforcement receipt.
  const beforeServer = result;
  try {
    enforcement = await enforceOnServer({
      userId:user.id, contentType, text:trimmed,
      clientDecision:{ outcome:result.outcome, category:result.category, reason:result.reason },
      mediaSha256:imageAnalysis?.sha256 || null, photoKey,
      context:eventContext(),
    });
    if (enforcement.category === "unsupported_emoji") return unsupportedInput();
    const priorOutcome = result.outcome;
    result = { ...result, outcome:enforcement.outcome, category:enforcement.category, reason:enforcement.reason, serverEnforcement:enforcement };
    if (enforcement.outcome === "block" && priorOutcome !== "block") {
      result = {
        ...result, rewriteSuggestion:undefined, safeDraftSuggestion:undefined,
        rewrite:{ status:"server_hard_block", preservedPoint:"None validated", removed:"Server-enforced prohibited content", rationale:"The independent server policy hard-blocked this original. K1ND.WORLD will not create a bypass draft." },
      };
    }
  } catch (error) {
    if (error?.code === "unsupported_emoji") return unsupportedInput();
    result = {
      ...result, outcome:"review", category:"server_enforcement_unavailable",
      reason:"The server enforcement boundary is unavailable, so publication is held rather than trusted to the browser",
      rewriteSuggestion:undefined,
      rewrite:{ status:"server_required", suggestion:undefined, rationale:String(error?.message || error) },
    };
    actionError("The safety check is unavailable. Your draft is still here. Try Publish again in a moment.", "check");
  }

  const reviseBeforePublishing = contentType === "post" && enforcement?.authorReviewMode === "revise";
  const hostedPhotoCheckUnavailable = reviseBeforePublishing && enforcement?.mediaDecision?.outcome === "review"
    && enforcement.mediaDecision.scanAvailable === false && result.outcome !== "block";
  const unavailableImageCategory = hostedPhotoCheckUnavailable ? "media_evidence_unavailable"
    : ["media_service_unavailable", "media_evidence_unavailable"].includes(imageAnalysis?.category) ? imageAnalysis.category : null;
  const mediaUnavailable = !!unavailableImageCategory;
  if (mediaUnavailable && result.category !== "server_enforcement_unavailable") {
    actionError("We couldn’t check the photo. Your draft and photo are still here. Try Publish again in a moment.", "check",
      {field:"photo", invalid:false});
  }
  const publicResult = () => {
    // A generic context adapter label can mask a specific allegation or image
    // decision even when that adapter explicitly made no escalation. Preserve
    // the clear underlying explanation only; never alter the signed decision.
    const context = enforcement?.contextDecision;
    const unchangedContext = context?.outcome === "clean" || (
      context?.baseOutcome && context.outcome === context.baseOutcome && beforeServer.outcome === result.outcome
    );
    if (["warning", "review"].includes(result.outcome) && result.category === "contextual_targeting" &&
        unchangedContext && beforeServer.category &&
        !["clean", "empty", "contextual_targeting"].includes(beforeServer.category)) {
      return { ...result, category:beforeServer.category };
    }
    return result;
  };

  const enforceCandidate = async (candidate) => {
    if (unsupportedEmojiDecision(candidate)) { unsupportedInput(); return null; }
    onProgress?.("caption");
    let receipt;
    try {
      const clientDecision = moderateContent(candidate, moderationContext || {});
      receipt = await enforceOnServer({
        userId:user.id, contentType, text:candidate,
        clientDecision:{ outcome:clientDecision.outcome, category:clientDecision.category, reason:clientDecision.reason },
        mediaSha256:imageAnalysis?.sha256 || null, photoKey, context:eventContext(),
      });
      if (receipt.outcome !== "clean") {
        actionError(`${moderationGuidance(receipt)} The suggested draft was not published. Edit it before trying again.`, "check");
        return null;
      }
    } catch (error) {
      if (error?.code === "unsupported_emoji") { unsupportedInput(); return null; }
      actionError("We couldn’t check the suggested draft. Your original draft is still here. Try again in a moment.", "check");
      return null;
    } finally { onProgress?.(null); }
    onProgress?.("publish");
    try {
      const publication = await commitPublicationOnServer({
        userId:user.id, contentType, text:candidate,
        receiptId:receipt.receiptId, signature:receipt.signature,
        metadata:{ ...publicationMetadata, moderationStatus:"rewritten" }, ...(schedule ? {schedule} : {}),
      });
      if (schedule) {
        if (publication.durable !== true || !publication.scheduled?.id) throw new Error("Missing schedule receipt");
        return {scheduled:publication.scheduled};
      }
      return { ...receipt, publicationId:publication.publicationId, publicationAuthorized:publication.authorized, publicationRecord:publication.content };
    } catch (error) {
      if (error?.code === "unsupported_emoji") { unsupportedInput(); return null; }
      const correction = publicationCorrection(error);
      if (correction) {
        actionError(correction.message, "publish", {field:correction.field});
        return null;
      }
      actionError(schedule ? "We couldn’t confirm the schedule. Check Scheduled posts before trying again."
        : "We couldn’t confirm whether the suggested draft was published. Your original draft is still here. Check the feed before trying again.", "publish");
      return null;
    } finally { onProgress?.(null); }
  };

  const serverProof = enforcement?.receiptId ? `<div class="server-receipt-proof">
    <span class="seal">${sealSvg(14)} Server-enforced</span>
    <div><b>Signed durable receipt</b><code>${escapeHtml(enforcement.receiptId.slice(0, 20))}…</code></div>
    <small>${escapeHtml(enforcement.policyVersion)} · ${enforcement.tamperDetected ? "browser/server mismatch overridden" : "browser decision independently verified"}</small>
  </div>` : `<div class="server-receipt-proof unavailable"><b>Publication boundary unavailable</b><small>No signed receipt was issued, so this content cannot enter the public feed.</small></div>`;

  if (result.outcome === "clean") {
    onProgress?.("publish");
    try {
      const publication = await commitPublicationOnServer({
        userId:user.id, contentType, text:trimmed,
        receiptId:enforcement.receiptId, signature:enforcement.signature,
        metadata:{ ...publicationMetadata, moderationStatus:"clean" }, ...(schedule ? {schedule} : {}),
      });
      if (schedule) {
        if (publication.durable !== true || !publication.scheduled?.id) throw new Error("Missing schedule receipt");
        await onScheduled?.(publication.scheduled);
        return;
      }
      enforcement = { ...enforcement, publicationId:publication.publicationId, publicationAuthorized:publication.authorized, publicationRecord:publication.content };
    } catch (error) {
      if (error?.code === "unsupported_emoji") return unsupportedInput();
      const correction = publicationCorrection(error);
      if (correction) {
        actionError(correction.message, "publish", {field:correction.field, focus:true});
        return {ok:false, code:error.code};
      }
      if (schedule) {
        actionError("We couldn’t confirm the schedule. Your draft is still here. Check Scheduled posts before trying again.", "publish");
        return {ok:false};
      }
      result = {
        ...result, outcome:"review", category:"publication_commit_unavailable",
        reason:"The signed moderation decision could not be committed to the server publication ledger, so the content is held",
        rewriteSuggestion:undefined,
        rewrite:{ status:"server_required", rationale:String(error?.message || error) },
      };
      actionError(`We couldn’t confirm whether your ${item} was published. Your draft is still here. Check the feed before trying again.`, "publish");
    }
  }

  if (result.outcome === "clean") {
    logModerationEvent(user.id, contentType, trimmed, "clean", result.reason, eventContext());
    if (imageAnalysis) {
      logModerationEvent(user.id, contentType, `[image:${photoKey || "uploaded"}]`, "image_scan_clean", imageAnalysis.reason, eventContext());
    }
    onPublish(trimmed, { status: "clean", intervention: result, conversationContext:moderationContext, serverReceipt:enforcement });
    return;
  }

  const technicalFailure = ["server_enforcement_unavailable", "publication_commit_unavailable"].includes(result.category) || (mediaUnavailable && result.outcome !== "block");
  const correctionField = contentType === "post"
    ? technicalFailure ? mediaUnavailable && result.category !== "server_enforcement_unavailable" ? "photo" : "action"
      : postCorrectionField(publicResult(), enforcement, imageAnalysis)
    : undefined;
  const editButton = { label:technicalFailure ? "Back to draft" : `Edit ${item}`, class:"btn-primary",
    onClick:() => onEditRequest?.(requestedEditField || correctionField) };
  const showCorrection = () => {
    if (!onCorrection || !correctionField || technicalFailure) return;
    const decision = publicResult();
    onCorrection(correctionField === "photo" ? decision.outcome === "block"
      ? "The photo did not pass the safety check. Remove or replace it before trying again."
      : "The photo or its text needs review. Check the attachment before publishing."
      : moderationGuidance(decision), correctionField);
  };

  if (result.outcome === "block") {
    showCorrection();
    logModerationEvent(user.id, contentType, auditTextForBlockedAttempt(trimmed, result.category), "block", result.reason, eventContext());
    const safeDraft = result.safeDraftSuggestion || "";
    const safeDraftCard = safeDraft ? `<div class="mod-rewrite"><b>Suggested draft</b><p>${escapeHtml(safeDraft)}</p></div>` : "";
    const message = publicModerationMessage(result, { item, hasSuggestedDraft:!!safeDraft });
    const mediaEvidence = imageAnalysis ? `<div class="modal-media-evidence"><span class="mini-kicker">Media evidence</span><div><b>${escapeHtml(imageAnalysis.ocr?.text ? (imageAnalysis.category === "slur" ? "[prohibited embedded text withheld]" : imageAnalysis.ocr.text) : "No readable embedded text")}</b><small>${imageAnalysis.ocr?.confidence ? `${Math.round(imageAnalysis.ocr.confidence * 100)}% OCR confidence · ` : ""}${escapeHtml(imageAnalysis.ocr?.engine || "evidence service")}</small></div><p>${escapeHtml(imageAnalysis.productionBoundary || "")}</p></div>` : "";
    openModal({
      returnFocus,
      tone: "block",
      title: `${itemTitle} blocked`,
      bodyHtml: `<p>${escapeHtml(message.reason)}</p><p class="muted">${escapeHtml(message.nextAction)}</p>${safeDraftCard}
        <details><summary>Decision details</summary><p>${escapeHtml(result.reason)}</p>${serverProof}${mediaEvidence}</details>`,
      buttons: [
        editButton,
        ...(safeDraft ? [{ label:"Publish suggested draft", class:"btn-ghost", onClick:async () => {
          const draftCheck = moderateContent(safeDraft, moderationContext || {});
          if (draftCheck.outcome !== "clean") { actionError("The suggested draft still needs an edit. Your original draft is still here.", "check"); return false; }
          const receipt = await enforceCandidate(safeDraft);
          if (!receipt) return false;
          if (receipt.scheduled) { await onScheduled?.(receipt.scheduled); return; }
          logModerationEvent(user.id, contentType, safeDraft, "rewrite_accepted", "User accepted source-backed draft after original hard block", eventContext());
          onPublish(safeDraft, { status:"rewritten_after_block", intervention:result, conversationContext:moderationContext, serverReceipt:receipt });
          toast("Suggested draft published");
        } }] : []),
        { label:"Appeal decision", class:"btn-ghost", onClick:() => navigate("/appeals") },
        { label:"Close", class:"btn-quiet" },
      ],
    });
    return;
  }

  const publicationUnconfirmed = result.category === "publication_commit_unavailable";
  const initiallyReview = result.outcome === "review";
  logModerationEvent(
    user.id,
    contentType,
    trimmed,
    initiallyReview ? "review_required" : "warning",
    result.reason,
    eventContext()
  );

  const behaviour = getBehaviourProfile(user.id);
  // Repeated harmful attempts create progressively stronger friction. On the
  // third intervention in a reset demo session, borderline originals move to
  // mandatory enhanced review. Clean criticism is never penalised by this.
  const behaviourEscalated = !initiallyReview && behaviour.stage === "mandatory_review";
  const isReview = initiallyReview || behaviourEscalated;
  if (behaviourEscalated) {
    result = { ...result, category: "repeat_behaviour", reason: "Repeated harmful attempts triggered enhanced safeguards" };
  }
  showCorrection();

  const rewrite = result.rewriteSuggestion || "";
  const rewriteOptions = Array.isArray(result.rewrite?.options) && result.rewrite.options.length
    ? result.rewrite.options.filter((option) => option.validatedClean)
    : (rewrite ? [{ id:"direct", label:"Direct", suggestion:rewrite, stance:"Source-backed rewrite", validatedClean:true }] : []);
  const availableRewrites = rewrite && !behaviourEscalated && !technicalFailure ? rewriteOptions.slice(0, 2) : [];
  const drafts = availableRewrites.map((option) => `<div class="mod-rewrite"><b>${
    availableRewrites.length > 1 ? escapeHtml(option.label) + " draft" : "Suggested draft"
  }</b><p>${escapeHtml(option.suggestion)}</p></div>`).join("");

  const reasons = result.rewrite;
  const draftDetails = reasons?.rationale || reasons?.preservedPoint || reasons?.sourceBasis
    ? `<div class="rewrite-proof">
        ${reasons.preservedPoint ? `<span><b>Point kept</b>${escapeHtml(reasons.preservedPoint)}</span>` : ""}
        ${reasons.sourceBasis ? `<span><b>Source</b>${escapeHtml(reasons.sourceBasis)}</span>` : ""}
        ${reasons.rationale && reasons.status !== "server_required" ? `<span>${escapeHtml(reasons.rationale)}</span>` : ""}
      </div>` : "";

  const canSendForReview = !schedule && !technicalFailure && !reviseBeforePublishing && ["post", "comment"].includes(contentType) && (
    enforcement?.receiptId && enforcement.signature && ["warning", "review"].includes(enforcement.outcome)
  );
  // Keep the exact signed identity and conversation metadata for every retry.
  // A lost response may already have committed this receipt on the server.
  const reviewPayload = canSendForReview ? JSON.stringify({
    contentType, receiptId:enforcement.receiptId, signature:enforcement.signature,
    text:trimmed, metadata:publicationMetadata,
  }) : null;
  let reviewSending = false, reviewDelivered = false;
  const submitReview = async (button) => {
    if (!canSendForReview || reviewSending) return false;
    if (reviewDelivered) return;
    reviewSending = true;
    onProgress?.("review");
    try {
      const error = button?.closest("[role=dialog]")?.querySelector("[data-submission-delivery-error]");
      if (error) error.textContent = "";
      if (button) button.textContent = "Sending for review…";
      let submission;
      try {
        const response = await serverRequest("/api/submissions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: reviewPayload,
        });
        submission = response.submission;
        if (response.durable !== true || !submission?.id || submission.receiptId !== enforcement.receiptId
          || submission.contentType !== contentType) throw new Error("Missing durable submission receipt");
      } catch (problem) {
        const unsupported = problem?.code === "unsupported_emoji";
        const correction = publicationCorrection(problem);
        const message = unsupported ? UNSUPPORTED_EMOJI_MESSAGE
          : correction?.message || "We couldn’t confirm delivery. Your draft is still here. Try sending it again.";
        if (error) {
          error.textContent = message;
          error.scrollIntoView?.({ block: "nearest" });
        }
        if (onActionError || !error) actionError(message, unsupported ? "check" : "review",
          unsupported ? {code:"unsupported_emoji"} : correction ? {field:correction.field} : undefined);
        if (button) button.textContent = unsupported || correction ? "Send for review" : "Try sending again";
        return false;
      }
      reviewDelivered = true;
      if (onReviewSubmitted) await onReviewSubmitted(submission);
      else toast(`${itemTitle} received for review. Track it in My submissions.`);
    } finally { reviewSending = false; onProgress?.(null); }
  };

  const presentation = mediaUnavailable && !publicationUnconfirmed && result.category !== "server_enforcement_unavailable"
    ? { ...result, category:unavailableImageCategory } : publicResult();
  const canRemovePhoto = reviseBeforePublishing && mediaUnavailable && !publicationUnconfirmed
    && result.category !== "server_enforcement_unavailable" && !!onRemovePhoto;
  const message = publicModerationMessage(presentation, {
    item, canSendForReview, reviseBeforePublishing, canRemovePhoto, hasSuggestedDraft:availableRewrites.length > 0,
  });
  openModal({
    returnFocus,
    tone: isReview ? "review" : "warn",
    title: publicationUnconfirmed ? "Publication unconfirmed" : result.category === "server_enforcement_unavailable" ? "Safety check unavailable"
      : mediaUnavailable ? "Image check unavailable" : isReview && !reviseBeforePublishing ? `${itemTitle} needs review` : `Edit your ${item}`,
    bodyHtml: `
      <p>${escapeHtml(message.reason)}</p>
      <p class="muted">${escapeHtml(message.nextAction)}</p>
      ${canSendForReview ? '<p class="form-error" role="alert" data-submission-delivery-error data-post-review-error></p>' : ""}
      ${drafts}
      <details><summary>Decision details</summary><p>${escapeHtml(result.reason)}</p>
      ${behaviour.count ? `<div class="behaviour-friction ${behaviour.stage}"><b>${escapeHtml(behaviour.label)}</b><span>${escapeHtml(behaviour.message)} · ${behaviour.count} intervention${behaviour.count === 1 ? "" : "s"} this demo session.</span></div>` : ""}
      ${result.analysis?.contextAssessment ? `<div class="moderation-context-proof">
        <span class="mini-kicker">Conversation intelligence</span>
        <div><b>${escapeHtml(result.analysis.contextAssessment.targetAudience?.role || result.analysis.targetType)}</b><span>${escapeHtml(result.analysis.contextAssessment.targetScope)} · ${escapeHtml(result.analysis.contextAssessment.speechAct)}</span></div>
        <div><b>${escapeHtml(result.analysis.contextAssessment.riskBand)} · ${result.analysis.contextAssessment.riskScore}/100</b><span>${result.analysis.contextAssessment.conversation?.historyTurns || 0} recent turn${result.analysis.contextAssessment.conversation?.historyTurns === 1 ? "" : "s"} assessed</span></div>
      </div>` : ""}
      ${imageAnalysis ? `<div class="modal-media-evidence"><span class="mini-kicker">Media evidence</span><div><b>${escapeHtml(imageAnalysis.ocr?.text || "No readable embedded text")}</b><small>${imageAnalysis.ocr?.confidence ? `${Math.round(imageAnalysis.ocr.confidence * 100)}% OCR confidence · ` : ""}${escapeHtml(imageAnalysis.ocr?.engine || "evidence service")}</small></div><p>${escapeHtml(imageAnalysis.productionBoundary || "")}</p></div>` : ""}
      ${serverProof}${draftDetails}</details>`,
    buttons: [
      editButton,
      ...(canRemovePhoto ? [{ label:"Remove photo", class:"btn-ghost", onClick:onRemovePhoto }] : []),
      ...availableRewrites.map((option) => ({
        label: schedule ? "Schedule suggested draft" : availableRewrites.length > 1 ? `Publish ${option.label.toLowerCase()} draft` : "Publish suggested draft", class:"btn-ghost",
        onClick: async () => {
          const rewriteCheck = moderateContent(option.suggestion, moderationContext || {});
          if (rewriteCheck.outcome !== "clean") {
            actionError("The suggested draft still needs an edit or review. Your original draft is still here.", "check");
            return false;
          }
          const receipt = await enforceCandidate(option.suggestion);
          if (!receipt) return false;
          logModerationEvent(user.id, contentType, option.suggestion, "rewrite_accepted", `User accepted ${option.id} source-backed rewrite`, eventContext());
          onPublish(option.suggestion, { status: "rewritten", intervention: result, conversationContext:moderationContext, serverReceipt:receipt });
          toast(`Published the ${option.label.toLowerCase()} K1ND.WORLD rewrite`);
        },
      })),
      ...(canSendForReview ? [{ label:"Send for review", class:"btn-ghost", onClick:submitReview }] : []),
      ...(publicationUnconfirmed ? [{ label:"Check feed", class:"btn-ghost", onClick:() => navigate(postId ? `/feed?post=${encodeURIComponent(postId)}` : "/feed") }] : []),
      { label:"Close", class:"btn-quiet" },
    ],
  });
}
