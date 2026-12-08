import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { mountFeedUpdates } from "../assets/js/lib/feedUpdates.js";

const settle = () => new Promise(resolve => setImmediate(resolve));
let close;
afterEach(() => { close?.(); close = null; });

function setup(overrides = {}) {
  const nodes = {};
  for (const name of ["control", "button", "error", "status"]) nodes[name] = { hidden:true, textContent:"" };
  let click;
  const buttonAttributes = new Map();
  Object.assign(nodes.button, {
    addEventListener:(_name, callback) => { click = callback; },
    removeEventListener:() => {}, setAttribute:(key, value) => buttonAttributes.set(key, value),
    removeAttribute:key => buttonAttributes.delete(key),
  });
  const panel = {
    hasAttribute:() => true,
    querySelector:selector => selector === "[data-load-feed-updates]" ? nodes.button : nodes[selector.slice(19, -1)],
  };
  const root = {isConnected:true, querySelector:() => panel};
  const draft = { value:"Unsent match reply" };
  const events = new Map();
  globalThis.document = {
    hidden:!!overrides.hidden, activeElement:draft,
    addEventListener:(name, fn) => events.set(name, fn),
    removeEventListener:name => events.delete(name),
  };
  close = mountFeedUpdates(root, {
    checkForUpdates:async () => ({postIds:["known", "new"], hasMore:false}),
    loadUpdates:async () => ({ posts:["new"] }),
    knownPost:id => id === "known",
    applyUpdates:() => ({count:1, focusTarget:{ focus:() => assert.fail("Keep the reader’s active input") }}),
    ...overrides,
  });
  return { ...nodes, draft, root, events, buttonAttributes, click:() => click() };
}

test("background checks announce new posts and leave a focused reply untouched", async () => {
  let applications = 0;
  const page = setup({applyUpdates:() => { applications++; return {count:1}; }});
  await settle();
  assert.equal(page.control.hidden, false);
  assert.equal(page.status.textContent, "New posts are available.");
  assert.equal(document.activeElement, page.draft);
  assert.equal(page.draft.value, "Unsent match reply");
  assert.equal(applications, 0);
  await page.click();
  assert.equal(applications, 1);
  assert.equal(page.control.hidden, true);
  assert.equal(document.activeElement, page.draft);
});

test("a failed fetch leaves the button available to retry", async () => {
  let attempts = 0;
  const page = setup({loadUpdates:async () => {
    if (++attempts === 1) throw Error("Offline");
    return {posts:["new"]};
  }});
  await settle();
  await page.click();
  assert.equal(page.error.hidden, false);
  assert.match(page.button.textContent, /Retry/);
  await page.click();
  assert.equal(page.error.hidden, true);
  assert.equal(page.control.hidden, true);
});

test("a hidden tab waits for a visit and ignores a response after navigation", async () => {
  let calls = 0, resolve, signal;
  const page = setup({hidden:true, checkForUpdates:currentSignal => {
    calls++;
    signal = currentSignal;
    return new Promise(done => { resolve = done; });
  }});
  assert.equal(calls, 0);
  document.hidden = false;
  page.events.get("visibilitychange")();
  assert.equal(calls, 1);
  close();
  close = null;
  assert.equal(signal.aborted, true);
  resolve({postIds:["new"], hasMore:false});
  await settle();
  assert.equal(page.control.hidden, true);
});
