// node --test tools/unsupported_emoji_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasUnsupportedEmoji, unsupportedEmojiDecision, UNSUPPORTED_EMOJI_MESSAGE } from "../assets/js/lib/unsupportedEmoji.js";
import { moderationGuidance, reactionHeading } from "../assets/js/lib/moderationCopy.js";
import { moderateContent } from "../assets/js/moderation.js";

test("only the exact five monkey code points trigger product validation, including sequences and presentation selectors", () => {
  for (const emoji of ["🐒", "🐵", "🙈", "🙉", "🙊"]) {
    for (const text of [emoji, emoji + "\uFE0F", emoji + "\uFE0E", "👩\u200D" + emoji, `Safe sporting point ${emoji}.`]) {
      assert.equal(hasUnsupportedEmoji(text), true, text);
      assert.deepEqual(unsupportedEmojiDecision(text), {outcome:"block",category:"unsupported_emoji",reason:UNSUPPORTED_EMOJI_MESSAGE});
    }
  }
});

test("other emoji and ordinary text do not trigger this product check; existing safety rules remain independent", () => {
  for (const text of ["", "A great rally.", "👍", "🎾🔥", "😊", "👨‍👩‍👧‍👦", "🏳️‍🌈", "🐕", "🍌", "🦍", "🦧"]) {
    assert.equal(hasUnsupportedEmoji(text), false, text);
    assert.equal(unsupportedEmojiDecision(text), null);
  }
  assert.equal(moderateContent("🦍").outcome, "block");
  assert.equal(moderateContent("🦧").outcome, "block");
});

test("unsupported emoji has a plain product correction with no generic abusive framing", () => {
  const decision = unsupportedEmojiDecision("🙉");
  assert.equal(moderationGuidance(decision), "Remove the monkey emoji and try again.");
  assert.equal(reactionHeading(decision), "Emoji not supported");
});

test("both browser request wrappers preserve the authoritative correctable-input code", async () => {
  const {serverRequest} = await import("../assets/js/serverPlatform.js");
  const {getArenaPublicPreview} = await import("../assets/js/arenaPlatform.js");
  const previous = globalThis.fetch;
  globalThis.fetch = async () => ({ok:false,status:400,headers:new Headers(),json:async () => ({ok:false,code:"unsupported_emoji",error:UNSUPPORTED_EMOJI_MESSAGE})});
  try {
    for (const request of [() => serverRequest("/api/fixture"), () => getArenaPublicPreview()]) {
      await assert.rejects(request(), (error) => error.code === "unsupported_emoji" && error.message === UNSUPPORTED_EMOJI_MESSAGE);
    }
  } finally { globalThis.fetch = previous; }
});
