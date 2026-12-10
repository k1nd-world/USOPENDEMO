// node --experimental-test-module-mocks --test tools/notifications_close_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
let auth, request, calls, outlet, bell, frames, scrolls, focuses, entries, entryIndex;
const documentEvents = new Map(), windowEvents = new Map();
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), {exports:{
  getServerSession:() => auth,
  serverRequest:async (path, options) => {calls.push({path,options});return request(path,options);},
}});
mock.module(new URL("notificationBadge.js", lib), {exports:{applyNotificationCount:() => {}}});
const router = await import(new URL("router.js", lib));
const { renderNotifications } = await import(new URL("../pages/notifications.js", lib));

class Node {
  constructor(tagName = "DIV") { this.tagName = tagName; this.hidden = false; this.disabled = false; this.textContent = ""; this.innerHTML = ""; this.attrs = new Map(); this.events = new Map(); this.nodes = new Map(); this.isConnected = true; }
  setAttribute(name,value) {this.attrs.set(name,value);}
  getAttribute(name) {return this.attrs.get(name) ?? null;}
  hasAttribute(name) {return this.attrs.has(name);}
  addEventListener(name,callback) {this.events.set(name,[...this.events.get(name) || [],callback]);}
  async fire(name,extra={}) {for (const callback of this.events.get(name) || []) await callback({preventDefault(){},target:this,...extra});}
  focus(options) {document.activeElement = this;focuses.push({target:this,options});}
  querySelector(selector) {if (!this.nodes.has(selector)) this.nodes.set(selector,new Node(selector === "h1" ? "H1" : "DIV"));return this.nodes.get(selector);}
}
class Outlet extends Node {
  constructor() {super("MAIN");this.setAttribute("tabindex","-1");}
  set innerHTML(html) {if (this.section) this.section.isConnected = false;this.html = html;this.section = new Node();}
  get innerHTML() {return this.html;}
  querySelector(selector) {return selector === ".notifications-page" ? this.section : this.section.querySelector(selector);}
}
function setUrl(path) {
  const value = new URL(path,"https://fictional.invalid");
  window.location = {origin:value.origin,pathname:value.pathname,search:value.search,hash:value.hash};
}
globalThis.window = {
  addEventListener(name,callback) {windowEvents.set(name,[...windowEvents.get(name) || [],callback]);},
  dispatchEvent(event) {(windowEvents.get(event.type) || []).forEach(callback => callback(event));},
  scrollTo(x,y) {scrolls.push([x,y]);window.scrollX = x;window.scrollY = y;},
};
globalThis.document = {
  body:{},documentElement:{},activeElement:null,
  addEventListener(name,callback) {documentEvents.set(name,[...documentEvents.get(name) || [],callback]);},
  querySelector:selector => selector === "[data-notifications-link]" ? bell : null,
  getElementById:id => id === "outlet" ? outlet : null,
};
globalThis.CustomEvent = class {constructor(type,options) {this.type = type;this.detail = options.detail;}};
globalThis.requestAnimationFrame = callback => frames.push(callback);
globalThis.history = {
  get state() {return entries[entryIndex].state;},
  pushState(state,_title,path) {entries = entries.slice(0,entryIndex + 1);entries.push({path,state});entryIndex++;setUrl(path);},
  replaceState(state,_title,path) {entries[entryIndex] = {path,state};setUrl(path);},
  back() {throw new Error("Closing must not blindly return to external/stale browser history");},
};
const fullPath = () => window.location.pathname + window.location.search + window.location.hash;
const node = name => outlet.section.querySelector(`[data-notifications-${name}]`);
const settle = async () => {for (let i = 0; i < 14; i++) await Promise.resolve();};
const flush = () => {const ready = frames;frames = [];ready.forEach(callback => callback());};
function clickBell(extra = {}) {
  const event = {target:{closest:() => bell},button:0,defaultPrevented:false,preventDefault(){this.defaultPrevented = true;},...extra};
  (documentEvents.get("click") || []).forEach(callback => callback(event));
  return event;
}
function generic(outlet) {
  outlet.innerHTML = "<h1>Fictional route</h1>";
  outlet.querySelector("h1").textContent = "Fictional route";
}
router.registerRoute("/feed",generic);router.registerRoute("/profile",generic);router.registerRoute("/arena",generic);
router.registerPatternRoute("/user/:id",generic);router.registerRoute("/notifications",renderNotifications);
router.setNotFound(generic);

beforeEach(() => {
  calls = [];frames = [];scrolls = [];focuses = [];entries = [{path:"/feed",state:null}];entryIndex = 0;
  auth = {authenticated:true,user:{id:"fictional-member",personalProfile:true}};
  request = async () => ({ok:true,notifications:[],unread:0,nextCursor:null});
  setUrl("/feed");window.scrollX = 0;window.scrollY = 0;document.activeElement = document.body;
  outlet = new Outlet();bell = new Node("A");bell.setAttribute("href","/notifications");bell.setAttribute("data-link","");bell.setAttribute("data-notifications-link","");
  router.startRouter(outlet);scrolls = [];
});

test("bell opens Notifications with a visible accessible X and closes to the exact query/hash source", async () => {
  router.navigate("/feed?post=fictional-post&reply=fictional-reply#thread");window.scrollX = 12;window.scrollY = 680;
  const event = clickBell();assert.equal(event.defaultPrevented,true);await settle();
  assert.equal(fullPath(),"/notifications");
  assert.match(outlet.innerHTML,/aria-label="Close notifications"/);
  assert.match(outlet.innerHTML,/type="button"[^>]*data-notifications-close/);
  assert.equal(document.activeElement,outlet.section.querySelector("h1"));
  await node("close").fire("click");
  assert.equal(fullPath(),"/feed?post=fictional-post&reply=fictional-reply#thread");
  assert.equal(document.activeElement,bell);assert.deepEqual(focuses.at(-1).options,{preventScroll:true});
  flush();assert.deepEqual(scrolls.at(-1),[12,680]);assert.deepEqual(history.state,{});
});

test("a direct guest visit has the same close control and falls back to Feed with heading focus", async () => {
  auth = {authenticated:false,user:null};bell = null;router.navigate("/notifications?return=https://fictional-external.invalid/#bad");
  assert.match(outlet.innerHTML,/aria-label="Close notifications"/);assert.match(outlet.innerHTML,/sign-in\?next=notifications/);
  assert.equal(calls.length,0);await node("close").fire("click");
  assert.equal(fullPath(),"/feed");assert.equal(document.activeElement,outlet.section.querySelector("h1"));
  assert.equal(document.activeElement.getAttribute("tabindex"),"-1");
});

test("each bell visit replaces its source, direct entry does not reuse a previous Notifications return", async () => {
  router.navigate("/user/fictional?tab=replies#activity-reply-c7");clickBell();await node("close").fire("click");
  assert.equal(fullPath(),"/user/fictional?tab=replies#activity-reply-c7");
  router.navigate("/arena?view=conversation#reactions");clickBell();await node("close").fire("click");
  assert.equal(fullPath(),"/arena?view=conversation#reactions");
  router.navigate("/notifications");await node("close").fire("click");assert.equal(fullPath(),"/feed");
});

test("clicking the active bell preserves its original return and modified/new-tab clicks are native", async () => {
  router.navigate("/profile#about");clickBell();const state = history.state, count = entries.length;
  clickBell();assert.equal(entries.length,count);assert.equal(history.state,state);
  await node("close").fire("click");assert.equal(fullPath(),"/profile#about");
  for (const flags of [{ctrlKey:true},{metaKey:true},{shiftKey:true},{altKey:true},{button:1}]) {
    const event = clickBell(flags);assert.equal(event.defaultPrevented,false);assert.equal(fullPath(),"/profile#about");
  }
});

test("reload/redraw and history traversal retain only that entry’s source, closing clears it", async () => {
  router.navigate("/profile?view=edit#bio");clickBell();await settle();
  const saved = entries[entryIndex];router.render();await node("close").fire("click");
  assert.equal(fullPath(),"/profile?view=edit#bio");
  entries.push(saved);entryIndex = entries.length - 1;setUrl(saved.path);
  window.dispatchEvent({type:"popstate"});await node("close").fire("click");
  assert.equal(fullPath(),"/profile?view=edit#bio");assert.deepEqual(history.state,{});
});

test("invalid external, notification-loop, missing and unrecognized return metadata use Feed", async () => {
  for (const path of ["https://fictional-external.invalid/", "//fictional-external.invalid/", "/notifications?again=1", "/not-a-real-route", "/\\fictional-external.invalid/", null]) {
    router.navigate("/notifications");history.replaceState({k1ndNotificationsReturn:{version:1,path}},"","/notifications");
    await node("close").fire("click");assert.equal(fullPath(),"/feed");
  }
});

test("empty, error and in-flight Notifications retain a close action and late results cannot steal return focus", async () => {
  clickBell();await settle();
  assert.match(outlet.innerHTML,/Mentions, replies and review decisions will appear here/);
  assert.equal(node("intro-text").hidden,true);assert.equal(node("empty").hidden,false);assert.equal(node("more").hidden,true);
  request = async () => {throw new Error("Fictional unavailable service");};
  await node("refresh").fire("click");assert.equal(node("error").hidden,false);
  let finish;request = () => new Promise(resolve => {finish = resolve;});
  const pending = node("refresh").fire("click");await settle();const oldSection = outlet.section;
  await node("close").fire("click");assert.equal(fullPath(),"/feed");assert.equal(document.activeElement,bell);
  finish({ok:true,notifications:[],unread:0,nextCursor:null});await pending;flush();
  assert.equal(oldSection.isConnected,false);assert.equal(document.activeElement,bell);
});

test("closing scroll restoration is cancelled by later navigation or a new keyboard focus choice", async () => {
  window.scrollY = 800;clickBell();await node("close").fire("click");
  const chosen = new Node("BUTTON");chosen.focus();scrolls = [];flush();assert.deepEqual(scrolls,[]);
  clickBell();await node("close").fire("click");router.navigate("/arena");scrolls = [];flush();assert.deepEqual(scrolls,[]);
});

test("private decision rows use fixed wording and exact own-case links without originals or reviewer identity",async()=>{
  request=async()=>({ok:true,unread:5,nextCursor:null,notifications:[
    {id:51,kind:"submission_approved",caseType:"submission",caseId:"sub_reply",contentKind:"reply",actorName:"PRIVATE-REVIEWER",originalText:"RESTRICTED-ORIGINAL",url:"https://fictional-external.invalid/"},
    {id:50,kind:"submission_declined",caseType:"submission",caseId:"sub_comment",contentKind:"comment"},
    {id:49,kind:"appeal_upheld",caseType:"appeal",caseId:"ap_upheld"},
    {id:48,kind:"appeal_overturned",caseType:"appeal",caseId:"ap_overturned"},
    {id:47,kind:"appeal_corrected",caseType:"appeal",caseId:"ap_corrected"},
    {id:46,kind:"mention",actorName:"Fictional Reader",postId:"p1",replyId:"c7"},
  ]});
  router.navigate("/notifications");await settle();const html=node("list").innerHTML;
  assert.match(html,/Your reply was approved and published/);assert.match(html,/Your comment was not approved for publication/);
  assert.match(html,/original decision was upheld/);assert.match(html,/original decision was overturned/);assert.match(html,/decision category was corrected/);
  assert.match(html,/href="\/submissions\?case=sub_reply"/);assert.match(html,/href="\/appeals\?case=ap_corrected"/);
  assert.match(html,/Fictional Reader<\/b> mentioned you/);assert.match(html,/href="\/feed\?post=p1&amp;reply=c7"/);
  assert.doesNotMatch(html,/PRIVATE-REVIEWER|RESTRICTED-ORIGINAL|fictional-external/);
});

test("opening an unread decision marks only its own notification then follows the private case link",async()=>{
  let assigned;
  request=async(path)=>path.endsWith("/read")?{ok:true,unread:0}:{ok:true,unread:1,nextCursor:null,notifications:[{id:41,kind:"submission_declined",caseType:"submission",caseId:"sub_own",contentKind:"post"}]};
  router.navigate("/notifications");await settle();window.location.assign=href=>{assigned=href;};
  const link=new Node("A");link.dataset={notificationId:"41"};link.classList={contains:name=>name==="notification-unread"};link.closest=()=>link;link.setAttribute("href","/submissions?case=sub_own");
  await node("list").fire("click",{target:link,button:0});
  assert.deepEqual(JSON.parse(calls.at(-1).options.body),{id:41});assert.equal(assigned,"/submissions?case=sub_own");
});

test("explicit route navigation sets the heading title and focus while deep links own their focus", () => {
  router.navigate("/profile");
  flush();
  assert.equal(document.title, "Fictional route · K1ND.WORLD");
  assert.equal(document.activeElement, outlet.section.querySelector("h1"));
  assert.equal(document.activeElement.getAttribute("tabindex"), "-1");

  document.activeElement = document.body;
  router.navigate("/feed?post=fictional-conversation");
  flush();
  assert.equal(document.activeElement, document.body);

  router.navigate("/arena");
  const chosen = new Node("BUTTON");
  chosen.focus();
  flush();
  assert.equal(document.activeElement, chosen);
});

test("profile photo alerts use the exact owner review link inside the unread activity group", async () => {
  const version = "2c8aab97a9ef42b88d03fdb42a040158";
  request = async path => path.endsWith("/read") ? {ok:true,unread:0}
    : {ok:true,unread:1,nextCursor:null,notifications:[
      {id:29,kind:"avatar_pending",caseType:"avatar",caseId:version,actorName:"Fictional Member",url:"https://private.invalid"},
      {id:28,kind:"avatar_pending",caseType:"avatar",caseId:"invalid",actorName:"Fictional Invalid Profile"},
      {id:27,kind:"reply",actorName:"Fictional Reader",postId:"p1",replyId:"c7",readAt:"2026-12-10T09:48:03Z"},
    ]};
  router.navigate("/notifications");
  await settle();
  const list = node("list");
  assert.match(list.innerHTML, /<h2>Unread<\/h2>[\s\S]*?Fictional Member<\/b> has a profile photo waiting for review/);
  assert.ok(list.innerHTML.includes(`href="/owner?avatar=${version}"`));
  assert.match(list.innerHTML, /<h2>Read<\/h2>[\s\S]*?Fictional Reader<\/b> replied/);
  assert.doesNotMatch(list.innerHTML, /private\.invalid|Invalid Profile/);
});
