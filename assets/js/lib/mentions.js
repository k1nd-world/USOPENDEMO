import { escapeHtml, uid } from "./util.js";

const HANDLE = /^[a-z][a-z0-9]{2,23}$/u;
const HANDLE_CHARACTER = /[A-Za-z0-9]/u;
const MENTION_LEFT = /[\p{L}\p{M}\p{N}_@./\\+%=#-]/u;
const MENTION_RIGHT = /^[\p{L}\p{M}\p{N}_@/\\]|^[.-][\p{L}\p{N}]/u;
const MAX_SUGGESTIONS = 5;

function publicHandle(profile) {
  const handle = typeof profile?.handle === "string" ? profile.handle.toLowerCase() : "";
  return HANDLE.test(handle) ? handle : "";
}

export function mentionAtCaret(text, start, end = start) {
  if (!Number.isInteger(start) || start !== end || start < 1 || start > text.length) return null;
  const prefix = text.slice(0, start).match(/@([A-Za-z][A-Za-z0-9]{0,23})?$/u);
  if (!prefix || prefix.index + prefix[0].length !== start || MENTION_LEFT.test(text.charAt(prefix.index - 1))) return null;
  let tokenEnd = start;
  while (HANDLE_CHARACTER.test(text.charAt(tokenEnd))) tokenEnd += 1;
  if (tokenEnd - prefix.index > 25 || MENTION_RIGHT.test(text.slice(tokenEnd))) return null;
  return {start:prefix.index, end:tokenEnd, query:(prefix[1] || "").toLowerCase()};
}

export function mentionSuggestions(profiles, query) {
  const match = query.toLowerCase();
  const ranked = [];
  for (const profile of profiles) {
    const handle = publicHandle(profile);
    if (!handle) continue;
    const name = String(profile.displayName || handle);
    const words = name.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    const rank = handle === match ? 0 : handle.startsWith(match) ? 1 : words.some(word => word.startsWith(match)) ? 2 : -1;
    if (rank !== -1) ranked.push({handle, name, rank});
  }
  return ranked.sort((a, b) => a.rank - b.rank || a.handle.localeCompare(b.handle)).slice(0, MAX_SUGGESTIONS);
}

export function renderMentions(text, profiles, profilePath) {
  const value = String(text ?? "");
  if (!value.includes("@")) return escapeHtml(value);
  const byHandle = new Map();
  for (const profile of profiles) {
    const handle = publicHandle(profile);
    if (handle) byHandle.set(handle, profile);
  }
  const parts = [];
  let offset = 0;
  for (const token of value.matchAll(/@([A-Za-z][A-Za-z0-9]{2,23})/gu)) {
    const end = token.index + token[0].length;
    if (MENTION_LEFT.test(value.charAt(token.index - 1)) || MENTION_RIGHT.test(value.slice(end))) continue;
    const profile = byHandle.get(token[1].toLowerCase());
    if (!profile) continue;
    parts.push(escapeHtml(value.slice(offset, token.index)));
    parts.push(`<a class="mention-link" data-link href="${escapeHtml(profilePath(profile))}">${escapeHtml(token[0])}</a>`);
    offset = end;
  }
  parts.push(escapeHtml(value.slice(offset)));
  return parts.join("");
}

export function attachMentionSuggestions(textarea, getProfiles) {
  const doc = textarea?.ownerDocument;
  if (!doc?.defaultView || textarea.dataset.mentionsAttached) return;
  const list = doc.createElement("ul");
  list.id = uid("mention-options");
  list.className = "mention-options";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "People to tag");
  list.hidden = true;
  const status = doc.createElement("span");
  status.className = "mention-status";
  status.setAttribute("role", "status");
  const next = textarea.nextElementSibling;
  const anchor = next?.hasAttribute("data-live-guard-for") ? next : textarea;
  anchor.after(list, status);
  textarea.dataset.mentionsAttached = "true";
  textarea.setAttribute("aria-autocomplete", "list");
  textarea.setAttribute("aria-haspopup", "listbox");

  let token = null;
  let choices = [];
  let active = -1;
  let composing = false;
  let inserting = false;
  let dismissed = "";

  function close() {
    if (list.hidden) return;
    token = null;
    choices = [];
    active = -1;
    list.hidden = true;
    list.replaceChildren();
    status.textContent = "";
    textarea.removeAttribute("aria-controls");
    textarea.removeAttribute("aria-activedescendant");
  }

  function currentToken() {
    return mentionAtCaret(textarea.value, textarea.selectionStart, textarea.selectionEnd);
  }

  function refresh() {
    if (composing || doc.activeElement !== textarea) return;
    const nextToken = currentToken();
    if (!nextToken || dismissed === `${nextToken.start}:${nextToken.query}`) { close(); return; }
    if (token?.start === nextToken.start && token.query === nextToken.query && token.end === nextToken.end) return;
    const nextChoices = mentionSuggestions(getProfiles(), nextToken.query);
    if (!nextChoices.length) { close(); return; }
    close();
    token = nextToken;
    choices = nextChoices;
    list.replaceChildren(...choices.map(({handle, name}, index) => {
      const option = doc.createElement("li");
      option.id = `${list.id}-${index}`;
      option.dataset.mentionIndex = index;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      const displayName = doc.createElement("strong");
      displayName.textContent = name;
      const userHandle = doc.createElement("span");
      userHandle.textContent = `@${handle}`;
      option.append(displayName, userHandle);
      return option;
    }));
    list.hidden = false;
    textarea.setAttribute("aria-controls", list.id);
    status.textContent = `${choices.length} ${choices.length === 1 ? "person" : "people"} found. Use the arrow keys and Enter to tag someone.`;
  }

  function select(index) {
    const choice = choices[index];
    const range = currentToken();
    if (!choice || !range || !token || range.start !== token.start || range.query !== token.query || range.end !== token.end) {
      close();
      return;
    }
    const replacement = `@${choice.handle}${range.end === textarea.value.length ? " " : ""}`;
    const originalStart = textarea.selectionStart;
    textarea.setSelectionRange(range.start, range.end);
    // Keep an inserted tag on the same input path as typed text and drafts.
    const InputEvent = doc.defaultView.InputEvent;
    const event = {bubbles:true, inputType:"insertText", data:replacement};
    if (!textarea.dispatchEvent(new InputEvent("beforeinput", {...event, cancelable:true}))) {
      textarea.setSelectionRange(originalStart, originalStart);
      close();
      return;
    }
    textarea.setRangeText(replacement, range.start, range.end, "end");
    if (textarea.value.charAt(textarea.selectionEnd) === " ") {
      const afterSpace = textarea.selectionEnd + 1;
      textarea.setSelectionRange(afterSpace, afterSpace);
    }
    dismissed = `${range.start}:${choice.handle}`;
    close();
    inserting = true;
    textarea.dispatchEvent(new InputEvent("input", event));
    inserting = false;
  }

  textarea.addEventListener("input", (event) => {
    if (event.isComposing || inserting) return;
    dismissed = "";
    refresh();
  });
  textarea.addEventListener("compositionstart", () => { composing = true; close(); });
  textarea.addEventListener("compositionend", () => { composing = false; dismissed = ""; refresh(); });
  textarea.addEventListener("blur", close);
  textarea.addEventListener("focus", refresh);
  textarea.addEventListener("click", refresh);
  textarea.addEventListener("keyup", (event) => {
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) refresh();
  });
  textarea.addEventListener("keydown", (event) => {
    if (list.hidden || composing || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismissed = `${token.start}:${token.query}`;
      close();
    } else if (event.key === "Enter" && !event.shiftKey && active !== -1) {
      event.preventDefault();
      select(active);
    } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !event.shiftKey) {
      event.preventDefault();
      list.children[active]?.setAttribute("aria-selected", "false");
      active = event.key === "ArrowDown" ? (active + 1) % choices.length : active < 1 ? choices.length - 1 : active - 1;
      const option = list.children[active];
      option.setAttribute("aria-selected", "true");
      textarea.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({block:"nearest"});
    }
  });
  list.addEventListener("pointerdown", (event) => { if (event.pointerType !== "touch") event.preventDefault(); });
  list.addEventListener("mousedown", (event) => event.preventDefault());
  list.addEventListener("click", (event) => {
    const option = event.target.closest("[data-mention-index]");
    if (option) select(Number(option.dataset.mentionIndex));
  });
}
