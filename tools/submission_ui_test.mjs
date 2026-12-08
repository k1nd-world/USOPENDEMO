// node --experimental-test-module-mocks --test tools/submission_ui_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
let user, authenticated, state, request, calls, cleanup;
mock.module(new URL("../store.js?v=4.24.1.brand1", lib), { exports:{
  useCurrentUser:() => user, isServerAuthenticated:() => authenticated,
  canPublish:actor => !!actor.canPost, getState:() => state,
  getProfile:id => ({ id, displayName:"Fictional Member" }),
} });
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), { exports:{
  serverRequest:async (path, options) => { calls.push({ path, options }); return request(path, options); },
} });
const { renderSubmissions } = await import(new URL("../pages/submissions.js", lib));
const { mountSubmissionReview } = await import(new URL("submissionReview.js", lib));
const { submissionKind, submissionPublicationHref, submissionContextHref } = await import(new URL("submissionPresentation.js", lib));

class Node {
  constructor() { this.isConnected = true; this.hidden = false; this.disabled = false; this.textContent = ""; this.value = ""; this.attrs = new Map(); this.events = new Map(); this.nodes = new Map(); this.html = ""; }
  set innerHTML(html) { this.html = html; }
  get innerHTML() { return this.html; }
  setAttribute(name, value) { this.attrs.set(name, value); }
  addEventListener(name, callback) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push(callback); }
  async fire(name, submitter) { for (const callback of this.events.get(name) || []) await callback({preventDefault(){},currentTarget:this,target:this,submitter}); }
  focus() { document.activeElement = this; }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Node()); return this.nodes.get(selector); }
  querySelectorAll() { return []; }
}
class Form extends Node {
  constructor(id, markup, parent) {
    super(); this.dataset = { submissionReview:id }; this.parent = parent;
    this.buttons = ["approved", "declined"].map(value => Object.assign(new Node(), {value}));
    this.elements = {reason:new Node()}; this.elements.reason.value = markup.match(/<textarea[^>]*>([^<]*)<\/textarea>/)?.[1] || "";
  }
  querySelectorAll(selector) { return selector === "button" ? this.buttons : []; }
  contains(node) { return node === this || node === this.elements.reason || this.buttons.includes(node); }
  remove() { this.isConnected = false; this.parent.forms = this.parent.forms.filter(form => form !== this); if (this.contains(document.activeElement)) document.activeElement = document.body; }
}
class List extends Node {
  constructor() { super(); this.forms = []; }
  set innerHTML(html) {
    this.html = html;
    this.forms = [...html.matchAll(/<form[^>]*data-submission-review="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)].map(match => new Form(match[1], match[2], this));
  }
  get innerHTML() { return this.html; }
  querySelectorAll(selector) { return selector === "[data-submission-review]" ? this.forms : []; }
}
class ReviewPanel extends Node {
  querySelector(selector) { if (selector === "[data-submission-review-list]" && !this.nodes.has(selector)) this.nodes.set(selector, new List()); return super.querySelector(selector); }
}
class Results extends Node {
  set innerHTML(html){this.html=html;this.cards=[...html.matchAll(/data-submission-id="([^"]+)"/g)].map(match=>Object.assign(new Node(),{dataset:{submissionId:match[1]},scrollIntoView(){this.scrolled=true;}}));}
  get innerHTML(){return this.html;}
  querySelectorAll(selector){return selector==="[data-submission-id]"?this.cards:[];}
}
class Outlet extends Node {
  constructor() { super(); this.section = new Node();this.section.nodes.set("[data-submission-results]",new Results()); }
  querySelector(selector) { return selector === ".submissions-wrap" ? this.section : null; }
}
const settle = async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); };
const row = (id, extra = {}) => ({ id, contentType:"comment", kind:"comment", status:"pending", receiptId:"fictional-receipt-" + id, userId:"fictional-author", postId:"p1", parentId:null, commentId:null, contentId:null, sport:"tennis", createdAt:"2026-12-07T12:00:00Z", reason:"Private while under review.", ...extra });
const node = (panel, name) => panel.querySelector(`[data-${name}]`);
async function mine() { const outlet = new Outlet(); renderSubmissions(outlet); await settle(); return outlet; }
async function owner() { const panel = new ReviewPanel(); cleanup = mountSubmissionReview(panel, () => authenticated); await settle(); return panel; }

beforeEach(() => {
  user = {id:"fictional-author",canPost:true}; authenticated = true; state = {reviewQueue:[]}; calls = []; cleanup = () => {};
  request = async () => ({ok:true,submissions:[]});
  globalThis.window = {location:{search:""}};
  globalThis.document = {body:{},activeElement:null}; document.activeElement = document.body;
  mock.timers.enable({apis:["setTimeout"]});
});
afterEach(() => {cleanup();mock.timers.reset();});

test("accepted comment/reply links point to the actual publication while pending context points to its parent", () => {
  assert.equal(submissionKind(row("reply", {parentId:"c7"})), "reply");
  assert.equal(submissionContextHref(row("reply", {parentId:"c7"})), "/feed?post=p1&reply=c7");
  assert.equal(submissionPublicationHref(row("reply", {status:"approved",parentId:"c7",commentId:"c_new"})), "/feed?post=p1&reply=c_new");
  assert.equal(submissionPublicationHref(row("comment", {status:"approved",contentId:"c_new"})), "/feed?post=p1&reply=c_new");
  assert.equal(submissionPublicationHref(row("pending", {commentId:"c_hidden"})), null);
  assert.equal(submissionPublicationHref(row("unsafe", {status:"approved",commentId:"https://fictional.invalid/"})), null);
  assert.equal(submissionPublicationHref(row("post", {contentType:"post",status:"approved",postId:"p_new"})), "/feed?post=p_new");
});

test("author history distinguishes private reply, approved comment and declined post without echoing originals", async () => {
  request = async () => ({ok:true,submissions:[
    row("reply", {kind:"reply",parentId:"c7",text:"SECRET-HELD-ORIGINAL"}),
    row("comment", {status:"approved",commentId:"c_new"}),
    row("post", {contentType:"post",status:"declined",postId:null,reason:"Please give the claim clearer supporting context."}),
  ]});
  window.location.search = "?sent=reply";
  const outlet = await mine(), section = outlet.section, html = node(section,"submission-results").innerHTML;
  assert.match(outlet.innerHTML, /posts, comments and replies/);
  assert.match(html, /Tennis reply|Tennis comment|Tennis post/);
  assert.match(html, /reply has been received and is private/);
  assert.match(html, /href="\/feed\?post=p1&amp;reply=c_new">View comment/);
  assert.match(html, /href="\/feed\?post=p1&amp;reply=c7">Return to conversation/);
  assert.match(html, /Write a new post/); assert.doesNotMatch(html, /SECRET-HELD-ORIGINAL/);
  assert.equal(node(section,"submission-feedback").textContent, "Reply received for review.");
  assert.equal(document.activeElement, section.querySelector("h1"));
});

test("guest, empty and legacy device history never pretend a contribution was delivered", async () => {
  authenticated = false; let outlet = await mine();
  assert.equal(calls.length, 0); assert.match(outlet.innerHTML, /sign-in\?next=submissions/);
  authenticated = true; state.reviewQueue = [{userId:user.id,contentType:"comment"}]; outlet = await mine();
  assert.match(outlet.innerHTML, /saved only on this device were not delivered/);
  assert.match(node(outlet.section,"submission-results").innerHTML, /No submissions sent for review yet/);
});

test("author errors persist and refresh recovers without allowing stale other-account results", async () => {
  request = async () => {throw new Error("Fictional unavailable service");};
  const outlet = await mine(), results = node(outlet.section,"submission-results"); mock.timers.tick(6000);
  assert.match(results.innerHTML, /couldn’t load/);
  request = async () => ({ok:true,submissions:[row("recovered")]});
  await node(outlet.section,"refresh-submissions").fire("click"); assert.match(results.innerHTML, /Under review/);
  let finish; request = () => new Promise(resolve => {finish = resolve;});
  const pending = node(outlet.section,"refresh-submissions").fire("click"); await settle();
  user = {id:"different-fictional-account"};
  finish({ok:true,submissions:[row("other",{reason:"OTHER-ACCOUNT-REASON",status:"declined"})]}); await pending;
  assert.doesNotMatch(results.innerHTML, /OTHER-ACCOUNT-REASON/);
});

test("decision case links focus only the exact returned submission and missing/guest targets stay private",async()=>{
  window.location.search="?case=sub_chosen";request=async()=>({ok:true,submissions:[row("sub_other"),row("sub_chosen",{status:"approved",kind:"reply",parentId:"c7",commentId:"c8"})]});
  let outlet=await mine(),results=node(outlet.section,"submission-results");
  assert.equal(document.activeElement.dataset.submissionId,"sub_chosen");assert.equal(document.activeElement.scrolled,true);
  assert.match(node(outlet.section,"submission-feedback").textContent,/Reply decision: Published/);
  window.location.search="?case=sub_not_mine";document.activeElement=document.body;outlet=await mine();
  assert.match(node(outlet.section,"submission-feedback").textContent,/not available to this account/);assert.doesNotMatch(node(outlet.section,"submission-results").innerHTML,/sub_not_mine/);
  authenticated=false;outlet=await mine();assert.match(outlet.innerHTML,/next=submissions&amp;case=sub_not_mine/);
});

test("a later keyboard choice wins over delayed submission-case focus",async()=>{
  window.location.search="?case=sub_chosen";let finish;request=()=>new Promise(resolve=>{finish=resolve;});
  const outlet=new Outlet();renderSubmissions(outlet);const chosen=new Node();chosen.focus();
  finish({ok:true,submissions:[row("sub_chosen",{status:"declined"})]});await settle();assert.equal(document.activeElement,chosen);
});

test("owner queue shows comment/reply context and approving one preserves another reason draft and focus", async () => {
  const rows = [row("first",{kind:"reply",parentId:"c7",text:"Fictional <claim>"}), row("second",{text:"Another fictional claim"})];
  request = async (_path, options) => options?.method === "POST" ? {ok:true,durable:true,submission:{...rows[0],status:"approved",commentId:"c_accepted"}} : {ok:true,submissions:rows};
  const panel = await owner(), list = node(panel,"submission-review-list");
  assert.match(list.innerHTML, /Reply · tennis/); assert.match(list.innerHTML, /post=p1&amp;reply=c7/);
  assert.match(list.innerHTML, /Fictional &lt;claim&gt;/);
  const [first, second] = list.forms;
  first.elements.reason.value = "Reviewed in context and appropriate to publish.";
  second.elements.reason.value = "Unsaved reason for the second fictional contribution.";
  second.elements.reason.focus();
  await first.fire("submit", first.buttons[0]);
  assert.equal(list.forms.length, 1); assert.equal(list.forms[0], second);
  assert.equal(second.elements.reason.value, "Unsaved reason for the second fictional contribution.");
  assert.equal(document.activeElement, second.elements.reason);
  assert.match(node(panel,"submission-decision-feedback").innerHTML, /post=p1&amp;reply=c_accepted/);
  assert.equal(node(panel,"submission-review-count").textContent, "1 pending");
});

test("owner delivery failure retains its reason, supports exact retry and requires durable matching decision", async () => {
  const source = row("first",{text:"Fictional claim"}); let attempts = 0;
  request = async (_path, options) => {
    if (!options?.method) return {ok:true,submissions:[source]};
    attempts++; if (attempts === 1) throw new Error("Fictional response lost; refresh to confirm.");
    return {ok:true,durable:true,submission:{...source,status:"declined"}};
  };
  const panel = await owner(), list = node(panel,"submission-review-list"), form = list.forms[0];
  form.elements.reason.value = "This contribution needs more context before publication.";
  await form.fire("submit", form.buttons[1]); mock.timers.tick(6000);
  assert.equal(form.querySelector("[data-submission-error]").hidden, false);
  assert.equal(list.forms.length, 1); assert.equal(form.elements.reason.value, "This contribution needs more context before publication.");
  await form.fire("submit", form.buttons[1]);
  const posts = calls.filter(call => call.options?.method === "POST");
  assert.equal(posts[0].options.body, posts[1].options.body); assert.equal(list.forms.length, 0);
  assert.match(node(panel,"submission-decision-feedback").innerHTML, /declined/);
});

test("unconfirmed owner decisions and failed loads are not shown as a clear or resolved queue", async () => {
  request = async () => {throw new Error("Fictional queue unavailable");};
  const panel = await owner();
  assert.equal(node(panel,"submission-review-load-error").hidden, false);
  assert.equal(node(panel,"submission-review-count").textContent, "Not confirmed");
  assert.doesNotMatch(node(panel,"submission-review-list").innerHTML, /No submitted contributions/);
  request = async (_path, options) => options?.method ? {ok:true,submission:{...row("first"),status:"approved"}} : {ok:true,submissions:[row("first")]};
  await node(panel,"submission-review-refresh").fire("click");
  const list = node(panel,"submission-review-list"), form = list.forms[0]; form.elements.reason.value = "An appropriate fictional reason for the author.";
  await form.fire("submit", form.buttons[0]);
  assert.equal(list.forms.length, 1); assert.match(form.querySelector("[data-submission-error]").textContent, /couldn’t confirm/);
  assert.equal(node(panel,"submission-decision-feedback").innerHTML, "");
});

test("review refresh preserves unsaved reasons and access loss ignores a pending response", async () => {
  request = async () => ({ok:true,submissions:[row("first")]});
  const panel = await owner(), list = node(panel,"submission-review-list");
  list.forms[0].elements.reason.value = "A reason being drafted while checking the current queue.";
  await node(panel,"submission-review-refresh").fire("click");
  assert.equal(list.forms[0].elements.reason.value, "A reason being drafted while checking the current queue.");
  let finish; request = () => new Promise(resolve => {finish = resolve;});
  const form = list.forms[0], pending = form.fire("submit", form.buttons[0]); await settle();
  authenticated = false; cleanup(); const previous = node(panel,"submission-decision-feedback").innerHTML;
  finish({ok:true,durable:true,submission:{...row("first"),status:"approved",commentId:"c_private"}}); await pending;
  assert.equal(node(panel,"submission-decision-feedback").innerHTML, previous);
});
