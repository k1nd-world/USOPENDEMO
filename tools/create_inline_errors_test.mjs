// node --experimental-test-module-mocks --test tools/create_inline_errors_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { dateForSchedule } from "../assets/js/lib/scheduledPosts.js";
import { MAX_PHOTO_BYTES, PHOTO_ACCEPT, PHOTO_TYPES, validatePhotoFile, PhotoAttachmentError } from "../assets/js/lib/photoAttachment.js";

const pages = new URL("../assets/js/pages/", import.meta.url);
const stub = (path, exports) => mock.module(new URL(path, pages), { exports });
const user = { id:"fictional-author", displayName:"Fictional Author", avatarUrl:"" };
const preparedPhoto = "data:image/png;base64,UFJFUEFSRUQ=";
let renderCreate, root, outlet, moderate, saved, calls, toasts, destination, sequence = 0;
let drafts, revisionSequence, storageStatus, currentUser, readers, photoPrepare, photoBind, publications, publishAccess, signedIn;
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => currentUser, canPublish:() => publishAccess, canComment:() => signedIn, isServerAuthenticated:() => signedIn, getState:() => ({profiles:[]}),
  addPost:(...args) => {publications.push(args);return saved;},
});
stub("../lib/moderationFlow.js?v=4.24.1.brand1", { submitWithModeration:async value => { calls.push(value); await moderate(value); } });
stub("../lib/liveGuard.js?v=4.24.1.brand1", { attachLiveSafetyGuard:(input, options) => { input.safeInput = options.onSafeInput; }, getLiveGuardIncident:() => null });
stub("../lib/ui.js", { toast:message => toasts.push(message), sealSvg:() => "" });
stub("../lib/router.js", { navigate:path => { destination = path; }, current:() => "/create" });
stub("../lib/scheduledPosts.js", { dateForSchedule, mountScheduledPosts:() => null,
  scheduledPostsHtml:() => '<details data-scheduled-posts><summary>Scheduled posts</summary></details>' });

stub("../lib/postDraftStore.js", {
  createPostDraftRevision:() => `revision-${++revisionSequence}`,
  loadPostDraft:async owner => ({ok:true,status:"saved",...drafts.get(owner.id)}),
  savePostDraft:async (owner,draft,revision) => {
    drafts.set(owner.id,{draft:{...draft,upload:draft.upload ? {...draft.upload} : null},revision});
    return {ok:storageStatus==="saved",status:storageStatus,revision};
  },
  clearPostDraft:async (owner,expected) => {
    const stored=drafts.get(owner.id);
    if (expected && stored?.revision && stored.revision!==expected) return {ok:true,cleared:false,reason:"changed"};
    drafts.delete(owner.id); return {ok:true,cleared:true,revision:`revision-${++revisionSequence}`};
  },
});
stub("../lib/photos.js", {
  DEMO_PHOTOS:{ sample:"data:image/png;base64,U0FNUExF" }, PHOTO_KEYS:["sample"], PHOTO_LABELS:{ sample:"Sample" }, PHOTO_ALTS:{ sample:"Fictional sample" },
  analysePhoto:() => ({ outcome:"clean" }),
});
stub("../mediaIntelligence.js?v=4.24.1.brand1", { analyseUploadedMedia:async () => ({ outcome:"clean" }) });
stub("../serverPlatform.js?v=4.24.1.brand1", { getCsrfToken:() => "fixture-csrf-token" });
stub("../lib/photoAttachment.js", {
  MAX_PHOTO_BYTES, PHOTO_ACCEPT, PHOTO_TYPES, validatePhotoFile, PhotoAttachmentError,
  prepareUploadedPhoto:upload => photoPrepare(upload), bindPublicationPhoto:(photo,analysis) => photoBind(photo,analysis),
});

class Node {
  constructor() { this.value = ""; this.files = []; this.attrs = new Map(); this.events = new Map(); this.hidden = true; this.textContent = ""; this.innerHTML = ""; this.disabled = false; this.dataset = {}; this.classList = { toggle:() => {} }; }
  setAttribute(key, value) { this.attrs.set(key, value); }
  getAttribute(key) { return this.attrs.get(key) || null; }
  removeAttribute(key) { this.attrs.delete(key); }
  addEventListener(type, callback) { this.events.set(type, [...this.events.get(type) || [], callback]); }
  async fire(type, target=this) { for (const callback of this.events.get(type) || []) await callback({ target, currentTarget:this }); }
  focus() { this.focused=true; }
  click() { return this.fire("click"); }
}
class Root {
  constructor() { this.isConnected = true; this.nodes = new Map(); this.sample = new Node(); this.sample.dataset.photo = "sample"; this.events=new Map(); }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Node()); return this.nodes.get(selector); }
  querySelectorAll(selector) { return selector === "[data-photo]" ? [this.sample] : []; }
  addEventListener(type, callback) { this.events.set(type,callback); }
  contains(node) { return [...this.nodes.values()].includes(node) || node===this.sample; }
}
class Outlet {
  constructor() { this.root = new Root(); this.html = ""; }
  set innerHTML(value) {
    this.html=value;
    if (value.includes("data-post-input")) {
      this.root.querySelector("[data-post-input]").value=value.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)?.[1] || "";
      this.root.querySelector("[data-post-sport]").value=value.match(/value="([^"]+)" selected/)?.[1] || "tennis";
    }
  }
  get innerHTML() { return this.html; }
  querySelector() { return this.root; }
  contains(node) { return this.root===node; }
  replaceChildren(node) { this.root=node; }
}
const input = () => root.querySelector("[data-post-input]");
const upload = () => root.querySelector("[data-photo-upload]");
const action = () => root.querySelector("[data-post-submit]");
const error = () => root.querySelector("[data-post-error]");
const captionError = () => root.querySelector("[data-caption-error]");
const descriptionError = () => root.querySelector("[data-description-error]");
const uploadError = () => root.querySelector("[data-upload-error]");
const preview = () => root.querySelector("[data-upload-preview]");
function write(text) { input().value = text; input().safeInput(text); }
function photo(extra = {}) { return { name:"fictional.png", type:"image/png", size:1024, ...extra }; }
async function choose(file) { upload().files = [file]; await upload().fire("change"); }
function stillVisible(node) { const before = node.textContent; mock.timers.tick(5000); assert.equal(node.hidden, false); assert.equal(node.textContent, before); }

beforeEach(async () => {
  drafts=new Map(); revisionSequence=0; storageStatus="saved"; currentUser=user; readers=[];
  publishAccess = true; signedIn = true;
  publications=[];
  photoPrepare=async upload => ({file:upload.file,imageUrl:upload.dataUrl});
  photoBind=async (_,analysis) => ({imageUrl:preparedPhoto,analysis});
  calls = []; toasts = []; destination = null; saved = { ok:true }; moderate = async () => {};
  globalThis.FileReader = class {
    readAsDataURL(file) {
      readers.push(this);
      if (file.deferred) { this.file=file; return; }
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
  outlet = new Outlet(); root = outlet.root; await renderCreate(outlet);
});
afterEach(() => mock.timers.reset());

test("the composer leads with public identity and sport, and photo policy stays one tap away", async () => {
  const html = outlet.innerHTML;
  assert.ok(html.indexOf("Public feed") < html.indexOf("data-post-input"));
  assert.ok(html.indexOf("data-post-sport") < html.indexOf("data-post-input"));
  assert.match(html, /href="\/submissions">My submissions/);
  assert.match(html, /aria-controls="post-photo-rules">Photo rules/);
  assert.match(html, /id="post-photo-rules" data-photo-rules hidden/);
  assert.match(html, /No pornography or sexually intimate images\. <a[^>]*href="\/about">Community standards<\/a>/);
  const toggle = root.querySelector("[data-photo-rules-toggle]");
  const rules = root.querySelector("[data-photo-rules]");
  assert.equal(root.querySelector("[data-draft-status]").textContent, "");
  await toggle.click();
  assert.equal(rules.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  await toggle.click();
  assert.equal(rules.hidden, true);
});

test("Create tells paused personal profiles they can reply and explains sign-in for guests", async () => {
  currentUser = {...user, personalProfile:true};
  publishAccess = false;
  await renderCreate(outlet);
  assert.match(outlet.innerHTML, /Posting is paused[\s\S]*You can still reply in the feed/);
  assert.match(outlet.innerHTML, /href="\/feed">Go to the feed/);
  assert.doesNotMatch(outlet.innerHTML, /data-post-input|pilot conversation|publisher invitation/);
  signedIn = false;
  await renderCreate(outlet);
  assert.match(outlet.innerHTML, /Sign in with your personal profile to start a post/);
  assert.match(outlet.innerHTML, /href="\/profile">Create your profile<\/a> to post and reply/);
});

test("upload size/type errors remain beside the control and preserve the previous image", async () => {
  write("A fictional match caption."); await choose(photo());
  const previous = preview().innerHTML;
  await choose(photo({ size:33 * 1024 * 1024 }));
  assert.match(uploadError().textContent, /up to 32 MB/);
  assert.equal(upload().attrs.get("aria-invalid"), "true");
  assert.equal(upload().attrs.get("aria-describedby"), "post-photo-help post-upload-error");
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

test("empty composer keeps Discard out of the action order until there is a draft", async () => {
  const discard = root.querySelector("[data-draft-discard]");
  assert.equal(discard.hidden, true);
  assert.equal(discard.disabled, true);
  write("A fictional sporting point.");
  assert.equal(discard.hidden, false);
  assert.equal(discard.disabled, false);
  await discard.fire("click");
  assert.equal(discard.hidden, true);
  assert.equal(discard.disabled, true);
  assert.equal(input().value, "");
});

test("publishing permission alone does not claim verified identity", async () => {
  assert.doesNotMatch(outlet.innerHTML, /\bVerified\b/);
  currentUser = {...user, verificationStatus:"verified_adult"};
  ({renderCreate} = await import(new URL(`create.js?inline-fixture=${++sequence}`, pages)));
  outlet = new Outlet(); root = outlet.root; await renderCreate(outlet);
  assert.match(outlet.innerHTML, /\bVerified\b/);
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
  assert.match(captionError().textContent, /Write something or add a photo/); stillVisible(captionError());
  assert.equal(input().attrs.get("aria-invalid"), "true");
  assert.equal(input().attrs.get("aria-describedby"), "post-mention-help post-caption-error");
  assert.equal(input().focused, true);
  write("A corrected fictional draft.");
  assert.equal(captionError().hidden, true);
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
    assert.equal(calls.at(-1).imageUrl, preparedPhoto);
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
  const rerendered = new Outlet(); await renderCreate(rerendered);
  assert.equal(rerendered.root,root);
  assert.match(error().textContent, /couldn’t finish the check/);
  assert.match(preview().innerHTML, /fictional.png/);
  saved = { ok:false }; moderate = async options => options.onPublish(options.text);
  await action().fire("click");
  assert.match(error().textContent, /couldn’t confirm this post/); stillVisible(error());
  assert.equal(input().value, "A recoverable fictional draft.");
  saved = { ok:true };
  await action().fire("click");
  assert.equal(error().hidden, true);
  assert.equal(destination, "/feed");
  assert.deepEqual(toasts, ["Posted to the feed."]);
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

const removePhoto = () => root.querySelector("[data-photo-remove]");
const photoLabel = () => root.querySelector("[data-photo-upload-label]");
async function reopen() {
  ({renderCreate}=await import(new URL(`create.js?inline-fixture=${++sequence}`,pages)));
  outlet=new Outlet(); root=outlet.root; await renderCreate(outlet);
}

test("optional photo description survives reopening and publishing opens its exact post", async () => {
  write("A fictional photo caption.");
  await choose(photo({name:"private-device-name.png"}));
  const description = root.querySelector("[data-photo-description]");
  description.value = " A tennis ball near the white service line. ";
  await description.fire("input");
  await reopen();
  assert.match(root.querySelector("[data-photo-description]").value, /tennis ball/);
  saved = {ok:true, post:{id:"published-fixture"}};
  moderate = async options => options.onPublish(options.text);
  await action().fire("click");
  assert.equal(calls.at(-1).imageAlt, "A tennis ball near the white service line.");
  assert.equal(destination, "/feed?post=published-fixture");
});

test("replacing a photo keeps the caption and description editable, including after reopening", async () => {
  write("A caption for the tennis photo.");
  await choose(photo());
  root.querySelector("[data-photo-description]").value = "A tennis ball near the line.";
  await root.querySelector("[data-photo-description]").fire("input");
  await choose(photo({name:"private-device-replacement.png"}));
  await reopen();
  assert.equal(root.querySelector("[data-photo-description]").value, "A tennis ball near the line.");
  assert.equal(input().value, "A caption for the tennis photo.");
  assert.match(preview().innerHTML, /private-device-replacement.png/);
  root.querySelector("[data-photo-description]").value = "A tennis ball on a grass court.";
  await root.querySelector("[data-photo-description]").fire("input");
  await action().fire("click");
  assert.equal(calls.at(-1).imageAlt, "A tennis ball on a grass court.");
  await removePhoto().fire("click");
  await choose(photo({name:"private-device-name.png"}));
  await action().fire("click");
  assert.equal(calls.at(-1).imageAlt, "Photo attached to this post");
  assert.equal(root.querySelector("[data-photo-description]").value, "");
});

test("photo, caption and publication progress follow actual awaited stages", async () => {
  write("A fictional caption."); await choose(photo());
  const status = root.querySelector("[data-publish-progress]");
  let go;
  photoPrepare = upload => new Promise(resolve => { go = () => resolve({file:upload.file,imageUrl:upload.dataUrl}); });
  const sequence = [];
  moderate = async options => {
    options.onProgress("caption"); sequence.push(status.textContent);
    options.onProgress("publish"); sequence.push(status.textContent);
  };
  const sending = action().fire("click");
  assert.equal(status.textContent, "Checking photo…");
  assert.equal(action().disabled, true);
  await action().fire("click");
  assert.equal(calls.length, 0);
  go(); await sending;
  assert.deepEqual(sequence, ["Checking caption…", "Publishing post…"]);
  assert.equal(calls.length, 1);
  assert.equal(status.textContent, "");
  assert.equal(action().disabled, false);
});

test("attachment and description failures point to the right control and retain the draft on retry", async () => {
  write("A fictional caption."); await choose(photo());
  const description = root.querySelector("[data-photo-description]");
  description.value = "A fictional description."; await description.fire("input");
  moderate = async options => options.onActionError("The photo check is unavailable.", {stage:"check",field:"photo",invalid:false});
  await action().fire("click");
  assert.equal(upload().attrs.get("aria-invalid"), "false");
  assert.match(upload().attrs.get("aria-describedby"), /post-upload-error/);
  assert.equal(error().hidden, true); stillVisible(uploadError());
  write("An edited fictional caption.");
  assert.equal(uploadError().hidden, false);
  moderate = async options => options.onActionError("Review the photo description.", {stage:"publish",field:"description",focus:true});
  await action().fire("click");
  assert.match(descriptionError().textContent, /photo description/);
  assert.equal(description.attrs.get("aria-invalid"), "true");
  assert.match(description.attrs.get("aria-describedby"), /post-photo-description-error/);
  assert.equal(description.focused, true);
  assert.equal(description.value, "A fictional description.");
  assert.equal(input().value, "An edited fictional caption.");
});

test("sample and uploaded photos have one visible current preview and explicit removal", async () => {
  assert.equal(photoLabel().textContent, "Add photo");
  assert.equal(removePhoto().hidden, true);
  assert.ok(outlet.innerHTML.indexOf("data-post-sport") < outlet.innerHTML.indexOf("data-post-input"));
  write("A caption stays through photo changes.");
  await root.sample.fire("click");
  assert.match(preview().innerHTML,/Fictional sample/);
  assert.equal(removePhoto().hidden, false);
  assert.equal(photoLabel().textContent, "Replace photo");
  await choose(photo());
  assert.match(preview().innerHTML,/Selected image: fictional\.png/);
  assert.doesNotMatch(preview().innerHTML,/Fictional sample/);
  await choose(undefined);
  assert.match(preview().innerHTML,/fictional.png/);
  await removePhoto().fire("click");
  assert.equal(preview().innerHTML,"");
  assert.equal(removePhoto().hidden, true);
  assert.equal(photoLabel().textContent, "Add photo");
  assert.equal(input().value,"A caption stays through photo changes.");
  assert.equal(drafts.get(user.id).draft.upload,null);
  assert.equal(upload().focused,true);
});

test("an old file read cannot bring back a removed photo or override a sample selection", async () => {
  await choose(photo());
  upload().files=[photo({name:"late.png",deferred:true})];
  const pending=upload().fire("change");
  await Promise.resolve();
  const reader=readers.at(-1);
  await removePhoto().fire("click");
  reader.result="data:image/png;base64,TEFURQ=="; reader.onload(); await pending;
  assert.equal(preview().innerHTML,"");
  upload().files=[photo({name:"second-late.png",deferred:true})];
  const second=upload().fire("change");
  await Promise.resolve();
  const next=readers.at(-1);
  await root.sample.fire("click");
  next.result="data:image/png;base64,TEFURQ=="; next.onload(); await second;
  assert.match(preview().innerHTML,/Fictional sample/);
  assert.doesNotMatch(preview().innerHTML,/second-late/);
});

test("discard and account changes invalidate a pending first upload", async () => {
  upload().files=[photo({deferred:true})];
  const pending=upload().fire("change");
  await Promise.resolve();
  const reader=readers.at(-1);
  assert.equal(root.querySelector("[data-draft-discard]").disabled,false);
  await root.querySelector("[data-draft-discard]").fire("click");
  reader.result="data:image/png;base64,TEFURQ=="; reader.onload(); await pending;
  assert.equal(preview().innerHTML,"");
  upload().files=[photo({deferred:true})];
  const second=upload().fire("change");
  await Promise.resolve();
  const next=readers.at(-1);
  currentUser={...user,id:"another-fictional-author"};
  outlet=new Outlet(); root=outlet.root; await renderCreate(outlet);
  next.result="data:image/png;base64,TEFURQ=="; next.onload(); await second;
  assert.equal(preview().innerHTML,""); assert.equal(input().value,"");
  assert.equal(drafts.has(currentUser.id),false);
});

test("reload restores text, sport and photo while switching accounts reveals no previous draft", async () => {
  write("A saved fictional caption.");
  root.querySelector("[data-post-sport]").value="football";
  await root.querySelector("[data-post-sport]").fire("change");
  await choose(photo()); await reopen();
  assert.equal(input().value,"A saved fictional caption.");
  assert.equal(root.querySelector("[data-post-sport]").value,"football");
  assert.match(preview().innerHTML,/fictional.png/);
  assert.match(root.querySelector("[data-draft-status]").textContent,/restored/);
  currentUser={...user,id:"another-fictional-author"};
  outlet=new Outlet(); root=outlet.root; await renderCreate(outlet);
  assert.equal(input().value,""); assert.equal(preview().innerHTML,"");
  currentUser=user; outlet=new Outlet(); root=outlet.root; await renderCreate(outlet);
  assert.equal(input().value,"A saved fictional caption.");
});

test("ordinary remount reuses the composer input and attachment controls", async () => {
  write("An in-progress caption."); await choose(photo());
  const oldInput=input(), oldUpload=upload();
  oldInput.selectionStart=2; oldInput.selectionEnd=6;
  const replacement=new Outlet(); await renderCreate(replacement);
  assert.equal(replacement.root,root); assert.equal(input(),oldInput); assert.equal(upload(),oldUpload);
  assert.deepEqual([input().selectionStart,input().selectionEnd],[2,6]);
  assert.equal(input().value,"An in-progress caption.");
});

test("save failure is visible and retry recovers without losing the in-tab draft", async () => {
  storageStatus="unavailable"; write("Keep this in the tab."); await Promise.resolve();
  const status=root.querySelector("[data-draft-status]");
  assert.match(status.textContent,/this tab only/);
  assert.equal(root.querySelector("[data-draft-save-retry]").hidden,false);
  storageStatus="saved"; await root.querySelector("[data-draft-save-retry]").fire("click");
  assert.match(status.textContent,/saved on this device/);
  assert.equal(input().value,"Keep this in the tab.");
});

test("discard is explicit and newer edits survive an older publication or review result", async () => {
  write("Discard this draft."); await choose(photo());
  await root.querySelector("[data-draft-discard]").fire("click");
  assert.equal(input().value,""); assert.equal(preview().innerHTML,"");
  assert.equal(drafts.has(user.id),false);
  assert.match(root.querySelector("[data-draft-status]").textContent,/discarded/);
  for (const outcome of ["publish","review"]) {
    write(`An older ${outcome} draft.`);
    let release, options;
    moderate=value => {options=value; return new Promise(resolve => {release=resolve;});};
    const pending=action().fire("click"); await Promise.resolve();
    write(`A newer ${outcome} draft.`);
    if (outcome==="publish") await options.onPublish(options.text);
    else await options.onReviewSubmitted({id:"fictional-held-post"});
    release(); await pending;
    assert.equal(input().value,`A newer ${outcome} draft.`);
    assert.equal(drafts.get(user.id).draft.text,`A newer ${outcome} draft.`);
    assert.equal(destination,null);
  }
});

test("publication uses the verified server attachment and proof failures preserve the draft", async () => {
  write("A photo publication caption."); await choose(photo());
  const before=preview().innerHTML;
  photoBind=() => {throw new PhotoAttachmentError("The photo check did not match this image. Choose it again.");};
  await action().fire("click");
  assert.equal(calls.length,0); assert.match(uploadError().textContent,/did not match/);
  assert.equal(input().value,"A photo publication caption."); assert.equal(preview().innerHTML,before);
  photoBind=async (source,analysis) => {
    assert.equal(source.imageUrl,"data:image/png;base64,RklDVElPTkFM");
    return {imageUrl:preparedPhoto,analysis};
  };
  moderate=async options => options.onPublish(options.text,{status:"clean"});
  await action().fire("click");
  assert.equal(calls.at(-1).imageUrl,preparedPhoto);
  assert.equal(publications.at(-1)[2].imageUrl,preparedPhoto);
  assert.equal(destination,"/feed");
});

test("opening Photo rules does not switch a scheduled post back to immediate publication", async () => {
  currentUser = {...user, personalProfile:true};
  ({renderCreate} = await import(new URL(`create.js?inline-fixture=${++sequence}`, pages)));
  outlet = new Outlet(); root = outlet.root; await renderCreate(outlet);
  const schedule = root.querySelector("[data-schedule-options]");
  const time = root.querySelector("[data-schedule-time]");
  const scheduleError = root.querySelector("[data-schedule-error]");
  const toggle = root.querySelector("[data-schedule-toggle]");
  const rulesToggle = root.querySelector("[data-photo-rules-toggle]");
  const rules = root.querySelector("[data-photo-rules]");
  write("A fictional match is scheduled for later.");
  await toggle.click();
  assert.equal(schedule.hidden, false);
  assert.equal(action().textContent, "Schedule post");
  await rulesToggle.click();
  assert.equal(rules.hidden, false);
  assert.equal(schedule.hidden, false);
  assert.equal(action().textContent, "Schedule post");
  await action().click();
  assert.equal(time.focused, true);
  assert.match(scheduleError.textContent, /future date/);
  assert.equal(calls.length, 0);
  assert.equal(input().value, "A fictional match is scheduled for later.");
  await toggle.click();
  assert.equal(schedule.hidden, true);
  assert.equal(scheduleError.hidden, true);
  assert.equal(action().textContent, "Publish");
  assert.match(outlet.innerHTML, /data-scheduled-posts/);
});
