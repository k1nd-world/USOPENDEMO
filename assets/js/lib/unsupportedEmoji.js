// Product input validation only. Other emoji and existing safety rules are unchanged.
const unsupported = /[\u{1F412}\u{1F435}\u{1F648}\u{1F649}\u{1F64A}]/u;
export const UNSUPPORTED_EMOJI_MESSAGE = "Remove the monkey emoji and try again.";

export function hasUnsupportedEmoji(value) {
  return typeof value === "string" && unsupported.test(value);
}

export function unsupportedEmojiDecision(value) {
  return hasUnsupportedEmoji(value)
    ? { outcome:"block", category:"unsupported_emoji", reason:UNSUPPORTED_EMOJI_MESSAGE }
    : null;
}
