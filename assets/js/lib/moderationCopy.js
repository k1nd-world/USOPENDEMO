// These messages describe existing policy decisions. They never classify content.
const guidance = new Map([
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
]);

export function moderationGuidance(result) {
  if (guidance.has(result.category)) return guidance.get(result.category);
  if (["racist_symbol", "dehumanising_symbol", "dehumanising", "slur", "hate_symbol", "discriminatory"].includes(result.category))
    return "Remove the hateful or dehumanising language or symbol.";
  const reason = String(result.reason || "").trim();
  if (!reason) return "Edit your draft and try again.";
  return /[.!?]$/.test(reason) ? reason : reason + ".";
}

export function reactionHeading(decision) {
  if (decision.deliveredToAthlete) return "Reaction sent";
  return {block:"Reaction blocked", review:"Reaction held for review", warning:"Edit your reaction"}[decision.outcome] || "Reaction withheld";
}
