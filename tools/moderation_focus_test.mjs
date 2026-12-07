// node --experimental-test-module-mocks --test tools/moderation_focus_test.mjs
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
let user, authenticated, decision, onLog, outlet, publish, input, commentButtons, commentInputs, frames, overlays, focusCalls;
const documentEvents = new Map(), windowEvents = new Map();
mock.module(new URL("../store.js?v=4.24.1.brand1",lib), {exports:{
  useCurrentUser:() => user,isServerAuthenticated:() => authenticated,
  getBehaviourProfile:() => ({count:0}),logModerationEvent:() => onLog(),
}});
mock.module(new URL("../moderation.js?v=4.24.1.brand1",lib), {exports:{moderateContent:() => decision}});
mock.module(new URL("../serverEvidence.js?v=4.24.1.brand1",lib), {exports:{
  enforceOnServer:async () => ({...decision,receiptId:"fictional-receipt",signature:"fictional-signature",policyVersion:"fixture"}),
  commitPublicationOnServer:async () => ({authorized:true,publicationId:"fictional-publication"}),
}});
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1",lib), {exports:{serverRequest:async () => {throw new Error("No review deliveries are needed for these fictional focus fixtures");}}});
mock.module(new URL("ui.js",lib), {exports:{toast:() => {},sealSvg:() => ""}});
mock.module(new URL("router.js",lib), {exports:{navigate:path => {
  setPath(path);window.dispatchEvent({type:"k1nd:navigate"});new Node("H1").focus();
}}});
const { submitWithModeration } = await import(new URL("moderationFlow.js",lib));
const { openModal,closeModal } = await import(new URL("modal.js",lib));

class Node {
  constructor(tagName = "DIV",dataset = {}) {
    this.tagName = tagName;this.dataset = dataset;this.isConnected = true;this.parent = null;this.children = [];this.events = new Map();this.attrs = new Map();this.className = "";this.classes = new Set();this.style = {};this.hidden = false;this._disabled = false;
    this.classList = {add:name => this.classes.add(name),remove:name => this.classes.delete(name)};
  }
  set disabled(value) {this._disabled = value;if(value && document.activeElement === this) document.activeElement = document.body;}
  get disabled() {return this._disabled;}
  set innerHTML(html) {
    this.html = html;
    if (html.includes('role="dialog"')) {
      this.close = new Node("BUTTON");this.close.className = "modal-close";this.appendChild(this.close);
      this.actions = new Node();this.actions.className = "modal-actions";this.appendChild(this.actions);
    }
  }
  get innerHTML() {return this.html || "";}
  appendChild(node) {this.children.push(node);node.parent = this;node.isConnected = this.isConnected;if(node.className?.includes("modal-overlay")) overlays.push(node);return node;}
  addEventListener(name,callback) {if(!this.events.has(name))this.events.set(name,new Set());this.events.get(name).add(callback);}
  async fire(name,event = {}) {for(const callback of this.events.get(name) || [])await callback({target:this,preventDefault(){},...event});}
  querySelector(selector) {
    if(selector === ".modal-close")return this.close;
    if(selector === ".modal-actions")return this.actions;
    if(selector === ".btn-teal, .btn-primary")return this.children.find(node => /btn-teal|btn-primary/.test(node.className));
    if(selector === ".btn")return this.children.find(node => node.className.includes("btn"));
    if(selector === "[data-post-submit]")return publish;
    if(selector === "[data-post-input]")return input;
    return null;
  }
  querySelectorAll(selector) {
    if(selector === '[data-action="comment"]')return commentButtons;
    if(selector === "[data-comment-input]")return commentInputs;
    return this.close ? [this.close,...this.actions.children] : [];
  }
  contains(node) {for(let current = node;current;current = current.parent)if(current === this)return true;return false;}
  matches(selector) {return selector === "[data-post-input]" ? !!this.dataset.postInput : selector === "[data-comment-input]" ? !!this.dataset.commentInput : false;}
  setAttribute(name,value) {this.attrs.set(name,value);}
  getClientRects() {return this.isConnected && !this.hidden ? [{}] : [];}
  focus(options) {
    if(this.disabled || !this.isConnected || this.hidden)return;
    document.activeElement = this;focusCalls.push({target:this,options});document.dispatchEvent({type:"focusin",target:this});
  }
  remove() {
    if(this.contains(document.activeElement))document.activeElement = document.body;
    this.isConnected = false;this.children.forEach(node => {node.isConnected = false;node.children.forEach(child => {child.isConnected = false;});});
    if(this.parent)this.parent.children = this.parent.children.filter(node => node !== this);
  }
}
globalThis.window = {
  addEventListener(name,callback) {if(!windowEvents.has(name))windowEvents.set(name,new Set());windowEvents.get(name).add(callback);},
  removeEventListener(name,callback) {windowEvents.get(name)?.delete(callback);},
  dispatchEvent(event) {[...windowEvents.get(event.type) || []].forEach(callback => callback(event));},
};
globalThis.document = {
  body:null,documentElement:{},activeElement:null,
  createElement:tag => new Node(tag.toUpperCase()),
  getElementById:id => id === "outlet" ? outlet : null,
  addEventListener(name,callback) {if(!documentEvents.has(name))documentEvents.set(name,new Set());documentEvents.get(name).add(callback);},
  removeEventListener(name,callback) {documentEvents.get(name)?.delete(callback);},
  dispatchEvent(event) {[...documentEvents.get(event.type) || []].forEach(callback => callback(event));},
};
globalThis.requestAnimationFrame = callback => frames.push(callback);
function setPath(path) {const url = new URL(path,"https://fictional.invalid");window.location = {pathname:url.pathname,search:url.search,hash:url.hash};}
function flush() {const ready = frames;frames = [];ready.forEach(callback => callback());}
function drain() {for(let i = 0;frames.length && i < 8;i++)flush();}
const overlay = () => overlays.at(-1);
async function click(node) {node.focus();await node.fire("click");}
async function submit(contentType = "post",extra = {}) {
  await submitWithModeration({user,contentType,text:"A fictional moderation focus fixture.",postId:contentType === "comment" ? "p1" : undefined,onPublish:() => {},onEditRequest:() => input.focus(),...extra});
}
beforeEach(() => {
  user = {id:"fictional-author"};authenticated = true;decision = {outcome:"warning",category:"abuse",reason:"Fictional warning fixture"};onLog = () => {};
  frames = [];overlays = [];focusCalls = [];documentEvents.clear();document.body = new Node("BODY");document.activeElement = document.body;
  outlet = new Node("MAIN");publish = new Node("BUTTON",{postSubmit:true});input = new Node("TEXTAREA",{postInput:true});
  commentButtons = [new Node("BUTTON",{action:"comment",id:"p1"})];commentInputs = [new Node("TEXTAREA",{commentInput:true,id:"p1"})];
  setPath("/create");mock.timers.enable({apis:["setTimeout"]});
});
afterEach(() => {authenticated = false;window.dispatchEvent({type:"k1nd:navigate"});closeModal();drain();mock.timers.tick(200);mock.timers.reset();});

test("Create X dismiss returns to Publish after a disabled launcher re-enables, preserving the draft", async () => {
  input.value = "Unsaved fictional draft";publish.focus();publish.disabled = true;
  assert.equal(document.activeElement,document.body);
  await submit();flush();await click(overlay().close);
  assert.notEqual(document.activeElement,publish);
  publish.disabled = false;flush();
  assert.equal(document.activeElement,publish);assert.equal(input.value,"Unsaved fictional draft");
  assert.deepEqual(focusCalls.at(-1).options,{preventScroll:true});
});

test("Create and Feed resolve a remounted logical launcher rather than a detached opener", async () => {
  publish.focus();const oldPublish = publish;
  onLog = () => {oldPublish.isConnected = false;publish = new Node("BUTTON",{postSubmit:true});document.activeElement = document.body;};
  await submit();await click(overlay().close);assert.equal(document.activeElement,publish);assert.notEqual(document.activeElement,oldPublish);
  setPath("/feed?post=p1#thread");const oldComment = commentButtons[0];oldComment.focus();
  onLog = () => {oldComment.isConnected = false;commentButtons = [new Node("BUTTON",{action:"comment",id:"p2"}),new Node("BUTTON",{action:"comment",id:"p1"})];document.activeElement = document.body;};
  await submit("comment");await click(overlay().close);
  assert.equal(document.activeElement,commentButtons[1]);assert.notEqual(document.activeElement,oldComment);
});

test("Escape, backdrop and the Close action use the same composer return path", async () => {
  for(const mode of ["escape","backdrop","close"]) {
    document.activeElement = document.body;onLog = () => {};await submit();
    if(mode === "escape")document.dispatchEvent({type:"keydown",key:"Escape",target:document.activeElement});
    else if(mode === "backdrop")await overlay().fire("mousedown");
    else await click(overlay().actions.children.find(node => node.textContent === "Close"));
    assert.equal(document.activeElement,publish,mode);mock.timers.tick(141);
  }
});

test("Edit action focus and action/navigation destinations are preserved", async () => {
  await submit();await click(overlay().actions.children.find(node => node.textContent === "Edit post"));
  assert.equal(document.activeElement,input);drain();assert.equal(document.activeElement,input);
  decision = {outcome:"block",category:"abuse",reason:"Fictional block fixture"};await submit();
  await click(overlay().actions.children.find(node => node.textContent === "Appeal decision"));
  const heading = document.activeElement;drain();assert.equal(heading.tagName,"H1");assert.equal(document.activeElement,heading);assert.equal(window.location.pathname,"/appeals");
});

test("later input/focus and a new modal cancel deferred composer restoration", async () => {
  publish.disabled = true;await submit();await click(overlay().close);
  const chosen = new Node("TEXTAREA");chosen.focus();publish.disabled = false;drain();assert.equal(document.activeElement,chosen);
  publish.disabled = true;await submit();await click(overlay().close);
  openModal({title:"New fictional dialog",buttons:[{label:"Continue"}]});const newFocus = document.activeElement;
  publish.disabled = false;drain();assert.equal(document.activeElement,newFocus);
});

test("later pointer intent and explicit navigation, including away-and-back, prevent stale focus", async () => {
  publish.disabled = true;await submit();await click(overlay().close);
  document.dispatchEvent({type:"pointerdown",target:document.body});publish.disabled = false;drain();assert.notEqual(document.activeElement,publish);
  await submit();const close = overlay().close;
  setPath("/profile");window.dispatchEvent({type:"k1nd:navigate"});setPath("/create");window.dispatchEvent({type:"k1nd:navigate"});
  await click(close);drain();assert.notEqual(document.activeElement,publish);
});

test("account changes and absent/hidden composers do not receive focus or schedule endless retries", async () => {
  await submit();user = {id:"different-fictional-author"};await click(overlay().close);drain();assert.notEqual(document.activeElement,publish);assert.equal(frames.length,0);
  user = {id:"fictional-author"};await submit();publish.hidden = true;input.isConnected = false;await click(overlay().close);drain();assert.notEqual(document.activeElement,publish);assert.equal(frames.length,0);
});

test("failed dialog actions stay open, and successful actions may select another logical target", async () => {
  openModal({title:"Fictional dialog",returnFocus:() => publish,buttons:[{label:"Try again",onClick:() => false},{label:"Edit",onClick:() => input.focus()}]});
  const dialog = overlay();await click(dialog.actions.children[0]);assert.equal(dialog.isConnected,true);
  await click(dialog.actions.children[1]);drain();assert.equal(document.activeElement,input);
});
