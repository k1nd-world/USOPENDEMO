// node --experimental-test-module-mocks --test tools/live_guard_draft_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { moderateContent as realModeration } from "../assets/js/moderation.js";

let classify;
let checked;
mock.module(new URL("../assets/js/moderation.js?v=4.24.1.brand1", import.meta.url), {
  exports: { moderateContent: (text) => { checked.push(text); return classify(text); } },
});
const { attachLiveSafetyGuard, getLiveGuardIncident } = await import("../assets/js/lib/liveGuard.js");

beforeEach(() => { classify = realModeration; checked = []; });

function classes() {
  const values = new Set();
  return { add: (value) => values.add(value), remove: (value) => values.delete(value), contains: (value) => values.has(value) };
}

function fixture(value = "", start = value.length, end = start, direction = "none", options = {}) {
  const listeners = new Map();
  const box = { classList: classes(), innerHTML: "" };
  const accepted = [];
  const textarea = {
    value, selectionStart: start, selectionEnd: end, selectionDirection: direction,
    scrollTop: 37, scrollLeft: 4, dataset: {}, classList: classes(),
    parentElement: { querySelector: () => box },
    setSelectionRange(from, to, way = "none") { this.selectionStart = from; this.selectionEnd = to; this.selectionDirection = way; },
    addEventListener(type, handler) { listeners.set(type, [...(listeners.get(type) || []), handler]); },
  };
  const emit = (type, values = {}) => {
    const event = { cancelable: true, defaultPrevented: false, ...values,
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; } };
    for (const handler of listeners.get(type) || []) handler(event);
    return event;
  };
  const insert = (text, inputType = "insertText", values = {}) => {
    const event = emit("beforeinput", { data: text, inputType, ...values });
    if (!event.defaultPrevented) {
      const from = textarea.selectionStart;
      textarea.value = textarea.value.slice(0, from) + text + textarea.value.slice(textarea.selectionEnd);
      textarea.setSelectionRange(from + text.length, from + text.length);
      emit("input", { data: text, inputType, isComposing: values.isComposing });
    }
    return event;
  };
  const paste = (text) => {
    const event = emit("paste", { clipboardData: { getData: () => text } });
    if (!event.defaultPrevented) insert(text, "insertFromPaste");
    return event;
  };
  attachLiveSafetyGuard(textarea, { onSafeInput: (text) => accepted.push(text), ...options });
  return { textarea, box, accepted, emit, insert, paste };
}

const safeFirst = "The return went wide. ";
const contact = "Contact us at juniper-team@example.invalid. ";
const safeLast = "The next rally was excellent.";

test("a rejected typing completion keeps every previous character and the exact caret", () => {
  const phrase = safeFirst + contact;
  let blockedAt = 1;
  while (blockedAt <= phrase.length && realModeration(phrase.slice(0, blockedAt)).outcome !== "block") blockedAt += 1;
  assert.ok(blockedAt <= phrase.length, "fixture must contain a hard-block completion");
  const previous = phrase.slice(0, blockedAt - 1);
  const f = fixture(previous);
  const event = f.insert(phrase[blockedAt - 1]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(f.textarea.value, previous);
  assert.deepEqual([f.textarea.selectionStart, f.textarea.selectionEnd], [previous.length, previous.length]);
  assert.equal(f.textarea.scrollTop, 37);
  assert.match(f.box.innerHTML, /previous draft and selection were kept/);
  assert.ok(getLiveGuardIncident(f.textarea));
});

test("rejected selection replacement preserves selected text, suffix and backwards selection", () => {
  const previous = "First useful sentence. Selected original text. Last useful sentence.";
  const start = previous.indexOf("Selected");
  const end = previous.indexOf(" Last");
  const f = fixture(previous, start, end, "backward");
  assert.equal(f.paste(contact.trim()).defaultPrevented, true);
  assert.equal(f.textarea.value, previous);
  assert.deepEqual([f.textarea.selectionStart, f.textarea.selectionEnd, f.textarea.selectionDirection], [start, end, "backward"]);
  assert.equal(f.textarea.scrollLeft, 4);
});

test("bulk paste retains exact clean complete spans, rechecks the whole draft, and still requires author review", () => {
  const previous = "Earlier sporting point.\n";
  const f = fixture(previous);
  assert.equal(f.paste(safeFirst + contact + safeLast).defaultPrevented, true);
  const expected = previous + safeFirst + safeLast;
  assert.equal(f.textarea.value, expected);
  assert.deepEqual(f.accepted, [expected]);
  assert.ok(checked.includes(expected), "the entire reconstructed draft must be checked");
  assert.equal(realModeration(expected).outcome, "clean");
  assert.equal(getLiveGuardIncident(f.textarea).retained, "safe_sentences");
  assert.match(f.box.innerHTML, /Unchanged sentences that passed the check/);
  assert.match(f.box.innerHTML, /Review them before publishing/);
  assert.doesNotMatch(f.box.innerHTML, /juniper-team/);
});

test("retained guidance persists over time and clears only after an actual edit", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture("Existing useful point.");
  f.paste(" " + contact);
  t.mock.timers.tick(60_000);
  assert.equal(f.box.classList.contains("show"), true);
  f.emit("input", { inputType: "insertText", data: null });
  assert.equal(f.box.classList.contains("show"), true, "a duplicate input event is not an edit");
  f.insert(" Another useful point.");
  assert.equal(f.box.classList.contains("show"), false);
  assert.equal(getLiveGuardIncident(f.textarea), null);
});

test("bulk dictation beforeinput and non-cancellable input recover the same untouched safe spans", () => {
  for (const cancelable of [true, false]) {
    const f = fixture();
    f.insert(safeFirst + contact + safeLast, "insertReplacementText", { cancelable });
    assert.equal(f.textarea.value, safeFirst + safeLast);
    assert.equal(f.textarea.selectionStart, f.textarea.value.length);
    assert.equal(getLiveGuardIncident(f.textarea).retained, "safe_sentences");
  }
});

test("dictation without beforeinput restores the recorded selection or retains safe sentences", () => {
  const previous = "Keep this old sentence.\n";
  const f = fixture(previous);
  f.textarea.value = previous + safeFirst + contact + safeLast;
  f.textarea.setSelectionRange(f.textarea.value.length, f.textarea.value.length);
  f.emit("input", { inputType: "insertReplacementText", data: null });
  assert.equal(f.textarea.value, previous + safeFirst + safeLast);
  const g = fixture("First sentence stays. Selected text stays. Last sentence stays.", 22, 40, "backward");
  const saved = g.textarea.value;
  g.textarea.value = "Unrelated mutation. " + contact;
  g.textarea.setSelectionRange(0, 0);
  g.emit("input", { inputType: "insertReplacementText", data: null });
  assert.equal(g.textarea.value, saved);
  assert.deepEqual([g.textarea.selectionStart, g.textarea.selectionEnd, g.textarea.selectionDirection], [22, 40, "backward"]);
});

test("ambiguous boundaries, quotations, incomplete tails and review-needed spans retain the previous draft", () => {
  const previous = "Keep all existing words in this sentence.";
  const examples = [
    { start: 8, text: safeFirst + contact + safeLast },
    { text: 'The report said "' + safeFirst + contact + safeLast + '"' },
    { text: safeFirst + contact.trim().slice(0, -1) },
    { text: "You are an idiot. " + contact + safeLast },
  ];
  for (const example of examples) {
    const f = fixture(previous, example.start ?? previous.length);
    f.paste(example.text);
    assert.equal(f.textarea.value, previous, JSON.stringify(example));
    assert.equal(getLiveGuardIncident(f.textarea).retained, "previous");
  }
});

test("a reconstructed draft which fails the final combined check is never retained", () => {
  const previous = "Earlier good point. ";
  const inserted = "Keep this sentence. Block this sentence. Keep this ending.";
  const combined = previous + "Keep this sentence. Keep this ending.";
  classify = (text) => ({ outcome: text.includes("Block this sentence") || text === combined ? "block" : "clean", category: "fixture" });
  const f = fixture(previous);
  f.paste(inserted);
  assert.ok(checked.includes(combined));
  assert.equal(f.textarea.value, previous);
});

test("IME provisional input remains editable, but a blocked committed composition restores its start snapshot", () => {
  const previous = "First sentence stays. Selected original. Last sentence stays.";
  const start = previous.indexOf("Selected");
  const end = previous.indexOf(" Last");
  const f = fixture(previous, start, end, "backward");
  f.emit("compositionstart");
  f.textarea.value = previous.slice(0, start) + contact + previous.slice(end);
  f.emit("input", { inputType: "insertCompositionText", isComposing: true });
  assert.ok(f.textarea.value.includes("juniper-team"));
  assert.deepEqual(f.accepted, [], "provisional IME text is not saved as a safe draft");
  f.emit("compositionend", { data: contact });
  assert.equal(f.textarea.value, previous);
  assert.deepEqual([f.textarea.selectionStart, f.textarea.selectionEnd, f.textarea.selectionDirection], [start, end, "backward"]);
  assert.ok(getLiveGuardIncident(f.textarea));
  f.emit("input", { inputType: "insertFromComposition" });
  assert.equal(f.box.classList.contains("show"), true);
});

test("a safe completed IME edit is saved after composition ends", () => {
  const f = fixture("Useful sporting point. ");
  f.emit("compositionstart");
  f.textarea.value += "比赛很精彩。";
  f.textarea.setSelectionRange(f.textarea.value.length, f.textarea.value.length);
  f.emit("input", { isComposing: true });
  assert.deepEqual(f.accepted, []);
  f.emit("compositionend");
  assert.equal(f.accepted.at(-1), f.textarea.value);
  assert.equal(getLiveGuardIncident(f.textarea), null);
});

test("unsafe pre-existing drafts keep only defensible checked sentences and never the prohibited span", () => {
  const f = fixture(safeFirst + contact + safeLast);
  assert.equal(f.textarea.value, safeFirst + safeLast);
  assert.ok(getLiveGuardIncident(f.textarea));
  const g = fixture(contact.trim().slice(0, -1));
  assert.equal(g.textarea.value, "");
  assert.match(g.box.innerHTML, /previous draft and selection were kept/);
});

test("moving the selection before fallback input updates the restoration point", () => {
  const previous = "Keep this sentence and its ending.";
  const f = fixture(previous);
  f.textarea.setSelectionRange(5, 9, "backward");
  f.emit("select");
  f.textarea.value = previous.slice(0, 5) + contact + previous.slice(9);
  f.emit("input", { inputType: "insertText" });
  assert.equal(f.textarea.value, previous);
  assert.deepEqual([f.textarea.selectionStart, f.textarea.selectionEnd, f.textarea.selectionDirection], [5, 9, "backward"]);
});

test("unsupported monkey emoji pasted into safe copy preserves the complete draft without an abusive incident", () => {
  for (const emoji of ["🐒", "🐵\uFE0F", "🙈\uFE0E", "🙉", "👩\u200D🙊"]) {
    const previous = "Keep this safe sentence and its original ending.";
    const f = fixture(previous, 5, 9, "backward");
    f.paste(emoji);
    assert.equal(f.textarea.value, previous);
    assert.deepEqual([f.textarea.selectionStart, f.textarea.selectionEnd, f.textarea.selectionDirection], [5, 9, "backward"]);
    assert.match(f.box.innerHTML, /Remove the monkey emoji and try again\./);
    assert.doesNotMatch(f.box.innerHTML, /racis|hate|abuse|Text blocked/i);
    assert.equal(getLiveGuardIncident(f.textarea), null);
    f.insert("nice");
    assert.equal(f.box.classList.contains("show"), false);
  }
});

test("a pre-existing unsupported emoji draft is kept for correction rather than erased", () => {
  const original = "Keep my original draft 🐒 and its ending.";
  const f = fixture(original);
  assert.equal(f.textarea.value, original);
  assert.match(f.box.innerHTML, /Your draft is still here/);
  assert.equal(getLiveGuardIncident(f.textarea), null);
  const index = original.indexOf("🐒");
  f.textarea.setSelectionRange(index, index + "🐒".length);
  f.insert("");
  assert.equal(f.textarea.value, original.replace("🐒", ""));
  assert.equal(f.box.classList.contains("show"), false);
});

test("public-field emoji-only mode leaves other profile checks to the existing save boundary", () => {
  const f = fixture("", 0, 0, "none", {emojiOnly:true});
  const text = "Contact us at juniper-team@example.invalid";
  f.insert(text);
  assert.equal(f.textarea.value, text);
  f.insert(" 🙊");
  assert.equal(f.textarea.value, text);
  assert.equal(getLiveGuardIncident(f.textarea), null);
});
