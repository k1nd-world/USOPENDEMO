// node --experimental-test-module-mocks --test tools/create_inline_errors_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
const user = { id:"fictional-author", displayName:"Fictional Author", avatarUrl:"" };
let renderCreate, root, outlet, moderate, saved, calls, toasts, destination, sequence = 0;
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => user, canPublish:() => true, canComment:() => true, isServerAuthenticated:() => true,
  addPost:() => saved,
});
stub("../lib/moderationFlow.js?v=4.24.1.brand1", { submitWithModeration:async value => { calls.push(value); await moderate(value); } });
stub("../lib/liveGuard.js?v=4.24.1.brand1", { attachLiveSafetyGuard:(input, options) => { input.safeInput = options.onSafeInput; }, getLiveGuardIncident:() => null });
stub("../lib/ui.js", { toast:message => toasts.push(message), sealSvg:() => "" });
stub("../lib/router.js", { navigate:path => { destination = path; } });
stub("../lib/photos.js", {
  DEMO_PHOTOS:{ sample:"data:image/png;base64,U0FNUExF" }, PHOTO_KEYS:["sample"], PHOTO_LABELS:{ sample:"Sample" }, PHOTO_ALTS:{ sample:"Fictional sample" },
  analysePhoto:() => ({ outcome:"clean" }),
});
stub("../mediaIntelligence.js?v=4.24.1.brand1", { analyseUploadedMedia:async () => ({ outcome:"clean" }) });

class Node {
  constructor() { this.value = ""; this.files = []; this.attrs = new Map(); this.events = new Map(); this.hidden = true; this.textContent = ""; this.innerHTML = ""; this.disabled = false; this.dataset = {}; this.classList = { toggle:() => {} }; }
  setAttribute(key, value) { this.attrs.set(key, value); }
  removeAttribute(key) { this.attrs.delete(key); }
  addEventListener(type, callback) { this.events.set(type, [...this.events.get(type) || [], callback]); }
  async fire(type) { for (const callback of this.events.get(type) || []) await callback({ target:this, currentTarget:this }); }
  focus() {}
}
class Root {
  constructor() { this.isConnected = true; this.nodes = new Map(); this.sample = new Node(); this.sample.dataset.photo = "sample"; }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Node()); return this.nodes.get(selector); }
  querySelectorAll(selector) { return selector === "[data-photo]" ? [this.sample] : []; }
}
class Outlet {
  constructor() { this.root = new Root(); this.innerHTML = ""; }
  querySelector() { return this.root; }
}
const input = () => root.querySelector("[data-post-input]");
const upload = () => root.querySelector("[data-photo-upload]");
const action = () => root.querySelector("[data-post-submit]");
const error = () => root.querySelector("[data-post-error]");
const uploadError = () => root.querySelector("[data-upload-error]");
const preview = () => root.querySelector("[data-upload-preview]");
function write(text) { input().value = text; input().safeInput(text); }
function photo(extra = {}) { return { name:"fictional.png", type:"image/png", size:1024, ...extra }; }
async function choose(file) { upload().files = [file]; await upload().fire("change"); }
function stillVisible(node) { const before = node.textContent; mock.timers.tick(5000); assert.equal(node.hidden, false); assert.equal(node.textContent, before); }

beforeEach(async () => {
  calls = []; toasts = []; destination = null; saved = { ok:true }; moderate = async () => {};
  globalThis.FileReader = class {
    readAsDataURL(file) {
      queueMicrotask(() => {
        if (file.readError) this.onerror();
        else { this.result = file.corrupt ? "data:image/png;base64,BROKEN" : "data:image/png;base64,RklDVElPTkFM"; this.onload(); }
      });
    }
  };
  globalThis.Image = class {
    set src(value) { queueMicrotask(() => value.includes("BROKEN") ? this.onerror() : this.onload()); }
  };
  mock.timers.enable({ apis:["setTimeout"] });
  ({ renderCreate } = await import(new URL(`create.js?inline-fixture=${++sequence}`, pages)));
  outlet = new Outlet(); root = outlet.root; renderCreate(outlet);
});
afterEach(() => mock.timers.reset());

test("upload size/type errors remain beside the control and preserve the previous image", async () => {
  write("A fictional match caption."); await choose(photo());
  const previous = preview().innerHTML;
  await choose(photo({ size:2 * 1024 * 1024 }));
  assert.match(uploadError().textContent, /smaller than 1.5 MB/);
  assert.equal(upload().attrs.get("aria-invalid"), "true");
  assert.equal(upload().attrs.get("aria-describedby"), "post-upload-error");
  stillVisible(uploadError());
  assert.equal(preview().innerHTML, previous);
  await choose(photo({ name:"fictional.txt", type:"text/plain" }));
  assert.match(uploadError().textContent, /PNG, JPEG, WebP or GIF/);
  assert.equal(preview().innerHTML, previous);
  assert.equal(input().value, "A fictional match caption.");
  await choose(photo({ name:"replacement.png" }));
  assert.equal(uploadError().hidden, true);
  assert.equal(upload().attrs.get("aria-invalid"), "false");
  assert.match(preview().innerHTML, /replacement.png/);
  assert.deepEqual(toasts, []);
});

test("FileReader and image decoding failures keep the draft and clear after correction", async () => {
  write("Fictional tennis analysis."); await choose(photo());
  const previous = preview().innerHTML;
  await choose(photo({ readError:true }));
  assert.match(uploadError().textContent, /couldn’t read/); stillVisible(uploadError());
  assert.equal(preview().innerHTML, previous);
  await choose(photo({ corrupt:true }));
  assert.match(uploadError().textContent, /couldn’t open/); stillVisible(uploadError());
  assert.equal(preview().innerHTML, previous);
  await root.sample.fire("click");
  assert.equal(uploadError().hidden, true);
  assert.equal(input().value, "Fictional tennis analysis.");
  assert.deepEqual(toasts, []);
});

test("empty post error is persistent, associated with the text and clears on editing", async () => {
  await action().fire("click");
  assert.match(error().textContent, /Write something or add a photo/); stillVisible(error());
  assert.equal(input().attrs.get("aria-invalid"), "true");
  assert.equal(input().attrs.get("aria-describedby"), "post-action-error");
  write("A corrected fictional draft.");
  assert.equal(error().hidden, true);
  assert.equal(input().attrs.get("aria-invalid"), "false");
  assert.deepEqual(toasts, []);
});

test("check/publish/review failure callbacks persist by Publish while preserving text and media", async () => {
  write("Fictional match analysis."); await choose(photo());
  const previous = preview().innerHTML;
  for (const stage of ["check", "publish", "review"]) {
    moderate = async options => options.onActionError(`Fictional ${stage} delivery failed. Try again.`, { stage });
    await action().fire("click");
    assert.match(error().textContent, new RegExp(stage)); stillVisible(error());
    assert.equal(action().attrs.get("aria-describedby"), "post-action-error");
    assert.equal(input().attrs.get("aria-invalid"), "false");
    assert.equal(input().value, "Fictional match analysis.");
    assert.equal(preview().innerHTML, previous);
    assert.equal(calls.at(-1).imageUrl, "data:image/png;base64,RklDVElPTkFM");
    write("Fictional match analysis.");
    assert.equal(error().hidden, true);
  }
  assert.deepEqual(toasts, []);
});

test("unexpected check and local publication failures recover without clearing the draft", async () => {
  write("A recoverable fictional draft."); await choose(photo());
  moderate = async () => { throw new Error("fictional network failure"); };
  await action().fire("click");
  assert.match(error().textContent, /couldn’t finish the check/); stillVisible(error());
  const rerendered = new Outlet(); renderCreate(rerendered);
  assert.match(rerendered.innerHTML, /couldn’t finish the check/);
  assert.match(rerendered.innerHTML, /fictional.png/);
  saved = { ok:false }; moderate = async options => options.onPublish(options.text);
  await action().fire("click");
  assert.match(error().textContent, /couldn’t confirm this post/); stillVisible(error());
  assert.equal(input().value, "A recoverable fictional draft.");
  saved = { ok:true };
  await action().fire("click");
  assert.equal(error().hidden, true);
  assert.equal(destination, "/feed");
  assert.deepEqual(toasts, ["Posted to the feed"]);
});

test("a late failure does not overwrite a corrected draft's error state", async () => {
  write("The initial fictional draft.");
  let release, options;
  moderate = value => { options = value; return new Promise(resolve => { release = resolve; }); };
  const pending = action().fire("click");
  await Promise.resolve();
  write("A newer fictional draft.");
  options.onActionError("Old request failed.", { stage:"check" });
  release(); await pending;
  assert.equal(error().textContent, "");
  assert.equal(input().value, "A newer fictional draft.");
});
