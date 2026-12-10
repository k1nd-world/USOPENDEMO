// node --experimental-test-module-mocks --test tools/messages_client_test.mjs
import assert from "node:assert/strict";
import {beforeEach, mock, test} from "node:test";
import {messagesHref, messagesSelection} from "../assets/js/lib/messageNavigation.js";

const CHAT = "dm_" + "a".repeat(32);
const OTHER = "dm_" + "b".repeat(32);
const RECEIVED = "dm_msg_" + "a".repeat(32);
const SENT = "dm_msg_" + "b".repeat(32);
const PERSON = {id:"fictional-peer",handle:"fixtureblair",displayName:"Fixture <Blair>"};
const incoming = {id:RECEIVED,sender:"peer",text:"Fixture-only opening <message>",createdAt:"2026-12-10T08:30:00Z"};
let auth, request, calls, modal, route, windowEvents, blockOptions;

const base = new URL("../assets/js/", import.meta.url);
mock.module(new URL("serverPlatform.js?v=4.24.1.brand1", base), {exports:{
  getServerSession:() => auth,
  serverRequest:async (path, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({path,body});
    return request(path, body);
  },
}});
mock.module(new URL("lib/memberBlocks.js", base), {exports:{confirmBlockProfile:(_profile, options) => {blockOptions = options;}}});
mock.module(new URL("lib/router.js", base), {exports:{navigate:path => {route = path;}}});
mock.module(new URL("lib/modal.js", base), {exports:{
  closeModal:() => {modal = null;},
  openModal:config => {modal = config; return () => {modal = null;};},
}});
const {inboxHtml, renderMessages} = await import(new URL("pages/messages.js", base));

class Element {
  constructor() {
    this.nodes = new Map();
    this.events = new Map();
    this.dataset = {};
    this.isConnected = true;
    this.innerHTML = "";
    this.hidden = false;
  }
  querySelector(selector) {
    if (!this.nodes.has(selector)) this.nodes.set(selector, new Element());
    return this.nodes.get(selector);
  }
  matches(selector) { return selector === "[data-message-form]"; }
  hasAttribute(name) { return this.dataset[name] === true; }
  closest() { return this; }
  contains() { return false; }
  focus() { document.activeElement = this; }
  scrollIntoView() {}
  addEventListener(kind, callback) { this.events.set(kind, callback); }
  fire(kind, target) { this.events.get(kind)({target, preventDefault(){}}); }
}

const seed = extra => ({id:CHAT,peer:PERSON,status:"open",incoming:true,unread:0,canMessage:true,
  preview:incoming.text,toneChecks:true,myToneChecks:true,messages:[incoming],...extra});
const payload = (thread, target = null) => ({ok:true,conversations:thread ? [thread] : [],thread,target});
const settle = async () => { for (let i = 0; i < 18; i++) await Promise.resolve(); };
function button(dataset) { return Object.assign(new Element(), {dataset}); }
function mount(path = "?chat=" + CHAT) {
  window.location.search = path;
  const outlet = new Element();
  renderMessages(outlet);
  const page = outlet.querySelector(".messages-workspace");
  const part = name => page.querySelector("[data-message-" + name + "]");
  return {outlet, page, part};
}

beforeEach(() => {
  auth = {authenticated:true,user:{id:"fictional-member",personalProfile:true}};
  request = async (path, body) => body ? {ok:true,thread:seed()} : payload(seed());
  calls = [];
  route = "";
  modal = null;
  blockOptions = null;
  windowEvents = new Map();
  globalThis.window = {
    location:{search:"",href:"https://fictional.invalid/messages?chat=" + CHAT},
    setTimeout:() => 1,
    clearTimeout() {},
    addEventListener:(name, cb) => windowEvents.set(name, cb),
    removeEventListener:name => windowEvents.delete(name),
    dispatchEvent:event => windowEvents.get(event.type)?.(event),
  };
  globalThis.document = {hidden:false,body:{},documentElement:{},activeElement:{},
    addEventListener() {}, removeEventListener() {}};
  globalThis.requestAnimationFrame = callback => callback();
});

test("accepts one exact chat or case-normalized handle and preserves the selected destination", () => {
  assert.deepEqual(messagesSelection("?next=messages&chat=" + CHAT), {chat:CHAT});
  assert.deepEqual(messagesSelection("?to=FixtureBlair"), {to:"fixtureblair"});
  assert.equal(messagesHref({chat:CHAT}), "/messages?chat=" + CHAT);
  for (const query of ["?chat=x", "?to=", "?to=%2F%2Fexample.com", "?to=alice&to=blair",
    "?chat=" + CHAT + "&to=fixtureblair", "?chat=" + CHAT + "&chat=" + OTHER]) assert.equal(messagesSelection(query), null);
});

test("guest direct links retain the chat without requesting private data", () => {
  auth = {authenticated:false,user:null};
  const {outlet} = mount();
  assert.match(outlet.innerHTML, new RegExp("/sign-in\\?next=messages&amp;chat=" + CHAT));
  assert.equal(calls.length,0);
});

test("the inbox groups requests privately and escapes previews with exact links", () => {
  const html = inboxHtml([seed({status:"requested",unread:2}), seed({id:OTHER}), {id:"not-a-chat"}], OTHER);
  assert.match(html, /<h3>Requests<\/h3>[\s\S]+Message request[\s\S]+2 unread/);
  assert.match(html, new RegExp("chat=" + OTHER + '" aria-current="page"'));
  assert.match(html, /Fixture-only opening &lt;message&gt;/);
  assert.doesNotMatch(html, /<message>|not-a-chat/);
});

test("unaccepted inbound requests conceal the introduction, and a lost mutual follow keeps reports available", async () => {
  request = async () => payload(seed({status:"requested",canMessage:false}));
  const {part} = mount();
  await settle();
  assert.match(part("notice").innerHTML, /both follow each other/);
  assert.match(part("notice").innerHTML, />Decline</);
  assert.doesNotMatch(part("notice").innerHTML, />Accept</);
  assert.equal(part("log").innerHTML,"");
  assert.equal(part("compose").innerHTML,"");
  request = async () => payload(seed({canMessage:false}));
  windowEvents.get("focus")();
  await settle();
  assert.match(part("log").innerHTML, /data-message-report="/);
  assert.equal(part("compose").innerHTML,"");
});

test("new one-way contact presents guidance and allows a request only once mutual", async () => {
  request = async () => payload(null,{...PERSON,canMessage:false});
  const {part} = mount("?to=fixtureblair");
  await settle();
  assert.match(part("notice").innerHTML, /Open profile/);
  assert.equal(part("compose").innerHTML,"");
  request = async () => payload(null,{...PERSON,canMessage:true});
  windowEvents.get("focus")();
  await settle();
  assert.match(part("compose").innerHTML, /Send request/);
});

test("failed sends keep the draft and retry with the same id until delivery", async () => {
  const {page, part} = mount();
  await settle();
  const form = new Element();
  const draft = new Element();
  draft.value = "Nice point!";
  form.elements = {message:draft};
  request = async () => { throw new Error("Tone checks paused this message."); };
  page.fire("submit", form);
  await settle();
  const first = calls.at(-1).body;
  assert.equal(first.chat, CHAT);
  assert.equal(first.text, draft.value);
  assert.match(first.requestId, /^[0-9a-f-]{36}$/);
  assert.match(form.querySelector("#private-message-error").textContent, /Tone checks paused/);
  request = async () => ({ok:true,thread:seed({messages:[incoming,{id:SENT,sender:"me",text:first.text}]})});
  page.fire("submit", form);
  await settle();
  assert.equal(calls.at(-1).body.requestId,first.requestId);
  assert.equal(draft.value,"");
  assert.match(part("log").innerHTML,/Nice point!/);
  assert.equal(part("status").textContent,"Message sent.");
  assert.equal(route,"");
});

test("an invalid or changed selected thread never renders returned private text", async () => {
  request = async () => payload(seed({id:OTHER}));
  const {part} = mount();
  await settle();
  assert.match(part("error").textContent,/confirm the selected conversation/);
  assert.equal(part("log").innerHTML,"");
});

test("quiet block or session loss removes old content and exact message reporting", async () => {
  const {part,page} = mount();
  await settle();
  page.fire("click",button({messageReport:RECEIVED}));
  assert.equal(modal.title,"Report this message");
  assert.match(modal.bodyHtml,/Fixture-only opening &lt;message&gt;/);
  request = async () => { throw Object.assign(new Error("This conversation is unavailable."), {status:404}); };
  windowEvents.get("focus")();
  await settle();
  assert.equal(modal,null);
  assert.equal(part("log").innerHTML,"");
  assert.match(part("error").textContent,/conversation is unavailable/);
});

test("Block returns to inbox after a shell redraw but cannot redirect a later navigation", async () => {
  const {page} = mount();
  const trigger = button({messageAction:"block"});
  trigger.removeAttribute = () => {};
  await settle();
  page.fire("click",trigger);
  page.isConnected = false;
  blockOptions.onBlocked();
  assert.equal(route,"/messages");
  route = "";
  window.location.href = "https://fictional.invalid/feed";
  blockOptions.onBlocked();
  assert.equal(route,"");
});

test("a deleted member has private read-only history without identity or account actions", async () => {
  const peer = {...PERSON, deleted:true, avatarUrl:"/assets/images/private-old.jpg"};
  const mine = {id:SENT, sender:"me", text:"My retained message"};
  request = async () => payload(seed({peer,status:"closed",canMessage:false,messages:[incoming,mine]}));
  const {part} = mount();
  await settle();
  assert.match(part("header").innerHTML, /<h2 tabindex="-1">Deleted member<\/h2>/);
  assert.doesNotMatch(part("header").innerHTML, /fixtureblair|private-old|Block|Conversation options|href="\/user/);
  assert.match(part("notice").innerHTML, /This conversation is closed/);
  assert.match(part("log").innerHTML, /My retained message/);
  assert.doesNotMatch(part("log").innerHTML, /opening|data-message-report/);
  assert.equal(part("compose").innerHTML, "");
});
