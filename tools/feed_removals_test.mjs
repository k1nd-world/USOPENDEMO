import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { refreshRemovedContent, startFeedRemovals } from "../assets/js/lib/feedRemovals.js";

const settled = () => new Promise(resolve => setImmediate(resolve));

test("visible polling uses bounded known-ID requests, checks on return, and never applies unknown IDs", async t => {
  mock.timers.enable({apis:["setTimeout"]});
  t.after(() => mock.timers.reset());
  const visibility = new Map(), lifecycle = new Map(), requests = [], observed = [];
  globalThis.document = {hidden:false, addEventListener:(name, fn) => visibility.set(name, fn), removeEventListener:name => visibility.delete(name)};
  globalThis.window = {addEventListener:(name, fn) => lifecycle.set(name, fn), removeEventListener:name => lifecycle.delete(name)};
  const posts = Array.from({length:67}, (_, index) => ({id:`post-${index}`}));
  posts.push({id:"gone", moderationStatus:"removed"});
  const stop = startFeedRemovals({
    getContent:() => ({posts, comments:[{id:"local-reply"}, {id:"bad&identifier"}]}),
    request:async path => {
      requests.push(new URL(path, "https://fictional.invalid"));
      return {postIds:["post-1", "unasked"], commentIds:["local-reply", "unknown-reply"]};
    },
    apply:data => data,
    onChange:data => observed.push(data),
  });
  t.after(stop);
  await settled();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].pathname, "/api/feed/removals");
  assert.equal(requests[0].searchParams.size, 64);
  assert.deepEqual(requests[1].searchParams.getAll("comment"), ["local-reply"]);
  assert.equal(requests[1].searchParams.getAll("post").includes("gone"), false);
  assert.deepEqual(observed, [{postIds:["post-1"], commentIds:["local-reply"]}]);
  document.hidden = true;
  visibility.get("visibilitychange")();
  mock.timers.tick(31_000);
  await settled();
  assert.equal(requests.length, 2);
  document.hidden = false;
  visibility.get("visibilitychange")();
  await settled();
  assert.equal(requests.length, 4);
  stop();
  assert.equal(visibility.size, 0);
  assert.equal(lifecycle.size, 0);
});

test("an unrelated composer is never redrawn, while a surviving reply input regains focus and selection", () => {
  const documentBody = {}, sibling = {id:"post-surviving"}, hidden = {id:"comment-removed"};
  const plainText = tagName => ({
    tagName, selectionStart:2, selectionEnd:6, selectionDirection:"forward",
    getAttribute:name => name === "data-comment-input" ? "" : null,
  });
  let previousInput = {...plainText("TEXTAREA"), closest:() => sibling};
  const survivingInput = {...plainText("TEXTAREA"),
    focus:() => { document.activeElement = survivingInput; },
    setSelectionRange:(...args) => { survivingInput.selection = args; },
  };
  const outlet = {
    contains:element => [hidden, sibling, previousInput, survivingInput].includes(element),
    querySelector:() => null,
  };
  sibling.querySelectorAll = () => [previousInput];
  const nodes = new Map([["outlet", outlet], [sibling.id, sibling]]);
  globalThis.document = {
    activeElement:previousInput, body:documentBody,
    getElementById:id => nodes.get(id) || null,
  };
  refreshRemovedContent({postIds:[], commentIds:["removed"]}, () => assert.fail("An unrelated composer was redrawn"));
  nodes.set(hidden.id, hidden);
  refreshRemovedContent({postIds:[], commentIds:["removed"]}, () => {
    document.activeElement = documentBody;
    nodes.set(sibling.id, {...sibling, querySelectorAll:() => [survivingInput]});
  });
  assert.equal(document.activeElement, survivingInput);
  assert.deepEqual(survivingInput.selection, [2, 6, "forward"]);
});

test("a takedown clears an open expanded photo only for its exact post", () => {
  let cleared = false;
  const opened = {dataset:{openPhotoPost:"the-open-photo"}, remove:() => { cleared = true; }};
  globalThis.document = {querySelector:() => opened, getElementById:() => null};
  refreshRemovedContent({postIds:["another-post"], commentIds:[]}, () => {});
  assert.equal(cleared, false);
  refreshRemovedContent({postIds:["the-open-photo"], commentIds:[]}, () => {});
  assert.equal(cleared, true);
});

test("withdrawals purge nested public content and defeat stale bootstrap or feed payloads", async () => {
  delete globalThis.window;
  const writes = [];
  globalThis.localStorage = {getItem:() => null, setItem:(_key, value) => writes.push(value)};
  const store = await import("../assets/js/store.js?feed-removals-test");
  const open = {id:"open", publicationId:"pub_1"}, removed = {id:"gone", publicationId:"pub_2", content:"Withdrawn test message", imageUrl:"data:photo"};
  const root = {id:"root", postId:"open", content:"A removed comment."};
  const nested = {id:"nested", postId:"open", parentId:"root", content:"The descendant reply."};
  const other = {id:"other", postId:"open", content:"Visible other comment."};
  const attached = {id:"attached", postId:"gone", content:"A comment on the removed post."};
  let emissions = 0;
  store.subscribe(() => { emissions++; });
  store.hydrateServerPlatform({posts:[open, removed], comments:[root, nested, other, attached]});
  assert.deepEqual(store.applyServerRemovals({postIds:["gone"], commentIds:["root"]}), {
    postIds:["gone"], commentIds:["root", "nested", "attached"],
  });
  assert.equal(emissions, 1, "background removals must not trigger a whole-app store redraw");
  assert.doesNotMatch(writes.at(-1), /Withdrawn test message|data:photo|descendant reply/);
  const writeCount = writes.length;
  assert.deepEqual(store.applyServerRemovals({postIds:["gone"], commentIds:["missing"]}), {postIds:[], commentIds:[]});
  assert.equal(writes.length, writeCount);
  store.hydrateServerPlatform({posts:[open, removed], comments:[root, nested, other, attached]});
  assert.equal(store.getState().posts.find(item => item.id === "gone").content, undefined);
  assert.deepEqual(store.getState().comments.map(item => item.id), ["other"]);
  store.hydrateServerPlatform({posts:[open]});
  assert.deepEqual(store.appendServerFeedPosts({posts:[removed], comments:[attached], profiles:[]}), []);
});
