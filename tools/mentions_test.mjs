import assert from "node:assert/strict";
import { test } from "node:test";
import { attachMentionSuggestions, mentionAtCaret, mentionSuggestions, renderMentions } from "../assets/js/lib/mentions.js";

const profiles = [
  { handle:"n1m", displayName:"Nimesh" },
  { handle:"k1ndworldhq", displayName:"K1ND.WORLD HQ" },
  { handle:"nicetennis", displayName:"Tennis Player" },
  { handle:"bad_handle", displayName:"Invalid Handle" },
  { id:"secret-staff-id", displayName:"No public handle" },
];
const profilePath = profile => `/user/${encodeURIComponent(profile.handle)}`;

test("matches a mention at the caret and replaces the full token", () => {
  const value = "Good point, (@N1M), thanks";
  const caret = value.indexOf("M");
  assert.deepEqual(mentionAtCaret(value, caret), {start:13, end:17, query:"n1"});
  assert.deepEqual(mentionAtCaret("Hi @", 4), {start:3, end:4, query:""});
  assert.equal(mentionAtCaret(value, caret, caret + 1), null);
  const lastLine = "Hello @n1m\n";
  assert.equal(mentionAtCaret(lastLine, lastLine.length), null);
  assert.equal(mentionAtCaret("@K1ndworldhq", "@K1ndworldhq".length), null);
  for (const value of ["hello@n1m", "https://link.test/@n1m", "é@n1m", "@n1m_try", "@n1m.extra", "@n1m@example"]) {
    assert.equal(mentionAtCaret(value, value.indexOf("@n1m") + 4), null);
  }
});

test("ranks exact handles, prefixes and name matches without revealing IDs", () => {
  assert.deepEqual(mentionSuggestions(profiles, "N1M").map(item => item.handle), ["n1m"]);
  assert.deepEqual(mentionSuggestions(profiles, "ni").map(item => item.handle), ["nicetennis", "n1m"]);
  assert.deepEqual(mentionSuggestions(profiles, "k1nd").map(item => item.handle), ["k1ndworldhq"]);
  assert.deepEqual(mentionSuggestions(profiles, "secret"), []);
  const many = Array.from({length:9}, (_, index) => ({handle:`person${index}`}));
  assert.equal(mentionSuggestions(many, "p").length, 5);
});

test("links only standalone known handles and escapes all surrounding text", () => {
  const value = "<b>Thanks</b> (@N1M), @k1ndworldhq!\n@unknown, mail@n1m, /@n1m, @n1m_extra @n1m.a @n1m@example @K1ndworldhq";
  assert.equal(renderMentions(value, profiles, profilePath),
    '&lt;b&gt;Thanks&lt;/b&gt; (<a class="mention-link" data-link href="/user/n1m">@N1M</a>), <a class="mention-link" data-link href="/user/k1ndworldhq">@k1ndworldhq</a>!\n@unknown, mail@n1m, /@n1m, @n1m_extra @n1m.a @n1m@example @K1ndworldhq');
});

class FakeInputEvent extends Event {
  constructor(type, options) {
    super(type, options);
    this.inputType = options.inputType;
    this.data = options.data;
  }
}

class FakeNode extends EventTarget {
  children = [];
  attributes = new Map();
  dataset = {};
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  scrollIntoView() {}
}

function composer(value, caret) {
  const textarea = new FakeNode();
  textarea.value = value;
  textarea.setSelectionRange = (start, end) => {
    textarea.selectionStart = start;
    textarea.selectionEnd = end;
  };
  textarea.setRangeText = (replacement, start, end) => {
    textarea.value = textarea.value.slice(0, start) + replacement + textarea.value.slice(end);
    textarea.setSelectionRange(start + replacement.length, start + replacement.length);
  };
  textarea.setSelectionRange(caret, caret);
  textarea.after = (...nodes) => { textarea.siblings = nodes; };
  textarea.ownerDocument = {
    activeElement:textarea,
    createElement:() => new FakeNode(),
    defaultView:{InputEvent:FakeInputEvent},
  };
  return textarea;
}

function key(textarea, key) {
  const event = Object.assign(new Event("keydown", {cancelable:true}), {key});
  textarea.dispatchEvent(event);
  return event.defaultPrevented;
}

test("keyboard selection keeps focus and sends one checked draft update", () => {
  const textarea = composer("Hello @n1, see you", 9);
  const updates = [];
  textarea.addEventListener("input", event => updates.push(event.data));
  attachMentionSuggestions(textarea, () => profiles);
  textarea.dispatchEvent(new Event("focus"));
  const [list, status] = textarea.siblings;
  assert.equal(list.hidden, false);
  assert.equal(status.textContent.startsWith("1 person found"), true);
  assert.equal(textarea.getAttribute("aria-controls"), list.id);
  assert.equal(key(textarea, "Enter"), false, "unselected Enter must still insert a line break");
  assert.equal(key(textarea, "ArrowDown"), true);
  assert.equal(textarea.getAttribute("aria-activedescendant"), list.children[0].id);
  assert.equal(key(textarea, "Enter"), true);
  assert.equal(textarea.value, "Hello @n1m, see you");
  assert.equal(textarea.selectionStart, 10);
  assert.equal(textarea.ownerDocument.activeElement, textarea);
  assert.deepEqual(updates, ["@n1m"]);
  assert.equal(list.hidden, true);
  assert.equal(textarea.getAttribute("aria-activedescendant"), undefined);
});

test("Escape dismisses suggestions and the safety guard can stop an insertion", () => {
  const textarea = composer("@n1", 3);
  textarea.addEventListener("beforeinput", event => event.preventDefault());
  attachMentionSuggestions(textarea, () => profiles);
  textarea.dispatchEvent(new Event("focus"));
  const [list] = textarea.siblings;
  assert.equal(key(textarea, "Escape"), true);
  textarea.dispatchEvent(new Event("click"));
  assert.equal(list.hidden, true);
  textarea.dispatchEvent(new Event("input"));
  assert.equal(list.hidden, false);
  key(textarea, "ArrowDown");
  key(textarea, "Enter");
  assert.equal(textarea.value, "@n1");
  assert.equal(textarea.selectionStart, 3);
  assert.equal(list.hidden, true);
});
