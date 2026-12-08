// These messages describe existing policy decisions. They never classify content.
const guidance = new Map([
  ["unsupported_emoji", "Remove the monkey emoji and try again."],
  ["personal_contact", "Remove the personal contact details."],
  ["doxxing", "Remove the private address or location."],
  ["threat", "Remove the threat of violence."],
  ["harm", "Remove the wish for someone to be hurt."],
  ["self_harm_encouragement", "Remove the encouragement of self-harm."],
  ["sexual_abuse", "Remove the sexual harassment."],
  ["gendered_appearance_abuse", "Focus on the performance and remove the remark about appearance."],
  ["severe_abuse", "Remove the personal attack."],
  ["abuse", "Criticise the play without insulting the person."],
  ["bribery_allegation", "Remove the bribery accusation. You can still criticise the decision."],
  ["integrity_allegation", "Describe the decision you saw. An accusation of cheating or bribery needs review."],
  ["gambling_disclosure", "Remove the betting-loss disclosure."],
  ["server_enforcement_unavailable", "The safety check is unavailable. Your draft is still here."],
  ["publication_commit_unavailable", "We couldn’t confirm publication. Your draft is still here."],
  ["targeted_violence", "Remove the threat of violence."],
  ["sexual_violence", "Remove the sexual harassment or threat."],
  ["personal_degradation", "Criticise the play without insulting the person."],
  ["identity_hate", "Remove the hateful or dehumanising language or symbol."],
  ["near_slur", "Make your meaning clear without language that could target a person or group."],
  ["near_severe_abuse", "Make your meaning clear without a personal attack."],
  ["serious_allegation", "Describe what you saw without presenting an unverified allegation as fact."],
  ["gambling_attack", "Criticise the performance without blaming someone for a betting loss."],
  ["coordinated_harassment", "Focus on the sporting point without encouraging others to target someone."],
  ["contextual_targeting", "Make the sporting point and its context clear, or ask for review."],
  ["repeat_behaviour", "Edit the wording or send it for review before trying to publish it."],
  ["stopped_prohibited_completion", "Review the retained draft before publishing."],
  ["image_context", "Check the image and its text, then edit the attachment or send the post for review."],
  ["media_safety", "Remove or replace the image before trying again."],
  ["media_service_unavailable", "We couldn’t check the image. Your draft and photo are still here."],
  ["media_evidence_unavailable", "We couldn’t confirm the image check. Your draft and photo are still here."],
  ["athlete_reply_boundary", "The athlete’s current reply settings do not allow this reaction through."],
]);

const reasons = new Map([
  ["unsupported_emoji", "This emoji is not supported."],
  ["personal_contact", "This includes personal contact details."],
  ["doxxing", "This includes a private address or sensitive location."],
  ["threat", "This includes a threat of violence."],
  ["targeted_violence", "This includes a threat of violence."],
  ["harm", "This wishes injury or harm on someone."],
  ["self_harm_encouragement", "This encourages someone to harm themselves."],
  ["sexual_abuse", "This includes sexual harassment or a sexual threat."],
  ["sexual_violence", "This includes sexual harassment or a sexual threat."],
  ["gendered_appearance_abuse", "This targets someone’s appearance instead of their sporting performance."],
  ["severe_abuse", "This includes a personal attack."],
  ["abuse", "This includes a personal attack."],
  ["personal_degradation", "This includes a personal attack."],
  ["bribery_allegation", "This makes an accusation of bribery."],
  ["integrity_allegation", "This makes an allegation that needs more context before publication."],
  ["serious_allegation", "This makes an allegation that needs more context before publication."],
  ["gambling_disclosure", "This includes a betting-loss disclosure."],
  ["gambling_attack", "This targets someone over a betting loss."],
  ["coordinated_harassment", "This may encourage several people to target someone."],
  ["contextual_targeting", "The context needs a moderator’s review."],
  ["repeat_behaviour", "Repeated attempts need a moderator to review the context."],
  ["near_slur", "The wording could target a person or group; its meaning needs to be clearer."],
  ["near_severe_abuse", "The wording could be a personal attack; its meaning needs to be clearer."],
  ["stopped_prohibited_completion", "Some input was stopped before it entered your draft."],
  ["server_enforcement_unavailable", "The safety check is unavailable."],
  ["publication_commit_unavailable", "We couldn’t confirm whether this contribution was published."],
  ["media_service_unavailable", "We couldn’t check the image."],
  ["media_evidence_unavailable", "We couldn’t confirm the image check."],
  ["athlete_reply_boundary", "The athlete’s current reply settings do not allow this reaction through."],
]);
const hateCategories = new Set(["racist_symbol", "dehumanising_symbol", "dehumanising", "slur", "hate_symbol", "discriminatory", "identity_hate"]);
const imageCategories = new Set(["image_context", "server_media_evidence", "media_safety"]);

export function moderationGuidance(result = {}) {
  if (imageCategories.has(result.category)) return result.outcome === "block"
    ? "Remove or replace the image before trying again." : "Check the image and its text, then edit the attachment or ask for review.";
  if (guidance.has(result.category)) return guidance.get(result.category);
  if (hateCategories.has(result.category))
    return "Remove the hateful or dehumanising language or symbol.";
  // Server and model diagnostics are never a public-copy fallback.
  return result.outcome === "review" ? "Make your meaning clear, or ask a moderator to review the context."
    : result.outcome === "block" ? "Edit the message so it can pass the safety check, then try again."
      : "Edit your message to make your meaning clear, then try again.";
}

export function moderationReason(result = {}) {
  if (reasons.has(result.category)) return reasons.get(result.category);
  if (hateCategories.has(result.category)) return "This includes hateful or dehumanising language or symbols.";
  if (imageCategories.has(result.category)) return result.outcome === "block"
    ? "The image did not pass the safety check." : "The image or its text needs a safety review.";
  return result.outcome === "review" ? "The context needs a moderator’s review."
    : result.outcome === "warning" ? "The wording needs an edit before it can be published."
      : "This message did not pass the safety check.";
}

export function publicModerationMessage(result = {}, {
  item = "post", canSendForReview = false, hasSuggestedDraft = false, reviseBeforePublishing = false, canRemovePhoto = false,
} = {}) {
  const reviewPrivacy = canSendForReview ? " After delivery is confirmed, only you and the moderation team can see it until approval. Track the decision in My submissions." : "";
  if (result.category === "unsupported_emoji") return {
    reason:"This emoji is not supported.", nextAction:"Remove the monkey emoji and try again. Your draft is still here.",
  };
  if (result.category === "publication_commit_unavailable") return {
    reason: `We couldn’t confirm whether your ${item} was published.`,
    nextAction: "Your draft is still here. Check the feed before trying to publish again.",
  };
  if (["server_enforcement_unavailable", "media_service_unavailable", "media_evidence_unavailable"].includes(result.category)) return {
    reason: moderationReason(result),
    nextAction: result.category === "server_enforcement_unavailable"
      ? "Your draft is still here. Return to your draft and try Publish again in a moment."
      : canRemovePhoto ? "Your draft and photo are still here. Try Publish again later, or remove the photo and publish your text."
      : "Your draft and photo are still here. Return to your draft and try Publish again in a moment.",
  };
  if (result.outcome === "block") return {
    reason: moderationReason(result),
    nextAction: `${moderationGuidance(result)} This original was not published. Edit your ${item}${hasSuggestedDraft ? ", use a suggested draft" : ""} or appeal the decision.`,
  };
  if (reviseBeforePublishing) {
    const image = imageCategories.has(result.category);
    const needsSpecificReason = reasons.has(result.category) && !["contextual_targeting", "repeat_behaviour"].includes(result.category)
      || hateCategories.has(result.category);
    return {
      reason: image ? "The automated safety check flagged the image or text in it."
        : needsSpecificReason ? moderationReason(result) : "The automated safety check flagged this post.",
      nextAction: image ? "Your draft is still here. Remove or replace the image, then try Publish again."
        : hasSuggestedDraft ? "Your draft is still here. Edit the post or use a suggested draft to run a fresh check."
          : "Your draft is still here. Edit the post, then try Publish again.",
    };
  }
  if (result.outcome === "review") return {
    reason: moderationReason(result),
    nextAction: canSendForReview
      ? `Your ${item} has not been published or sent for review yet. Edit it or choose Send for review.${reviewPrivacy}`
      : `Your ${item} was not published. Return to your draft and try again.`,
  };
  return {
    reason: moderationReason(result),
    nextAction: `${moderationGuidance(result)} Your original was not published. Edit your ${item}${hasSuggestedDraft ? ", choose a suggested draft" : ""}${canSendForReview ? " or send it for review" : ""}.${reviewPrivacy}`,
  };
}

export function reactionHeading(decision) {
  if (decision.category === "unsupported_emoji") return "Emoji not supported";
  if (decision.deliveredToAthlete) return "Reaction sent";
  return {block:"Reaction blocked", review:"Reaction held for review", warning:"Edit your reaction"}[decision.outcome] || "Reaction withheld";
}
