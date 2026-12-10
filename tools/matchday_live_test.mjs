// node --experimental-test-module-mocks --test tools/matchday_live_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

// Exercise the public page lifecycle with a small DOM double. Browser QA checks
// actual layout/virtual keyboards; these checks catch accidental composer
// remounts, duplicate handlers and stale network callbacks without a service.
let path, outlet, latest, summary, send, timers, sources, messages, joined, joinedSlug, previewRequest, joinRequest, leaveRequest, rewriteSuggestion, hiddenReactions, crossTabVisibility;
const pages = new URL("../assets/js/pages/", import.meta.url);
function stub(path, exports) { mock.module(new URL(path, pages), { exports }); }
stub("../store.js?v=4.24.1.brand1", { isAdmin:() => false, useCurrentUser:() => ({}) });
stub("../lib/moderationCopy.js", {
  moderationGuidance:() => "Edit the reaction.",
});
stub("../lib/safetyVisibility.js", {
  isSafetyHiddenReaction:id => hiddenReactions.has(id),
  subscribeSafetyVisibility(listener) {
    crossTabVisibility = listener;
    return () => { crossTabVisibility = null; };
  },
});
stub("../moderation.js?v=4.24.1.brand1", { moderateContent:() => ({rewrite:{suggestion:rewriteSuggestion}}) });
stub("../intentRewrite.js?v=4.24.1.brand1", { refineRewrite:() => null });
stub("../lib/ui.js", { toast:message => messages.push(message) });
stub("../lib/router.js", { current:() => path });
stub("../arenaPlatform.js?v=4.24.1.brand1", {
  audienceArenaEventsUrl:() => "/fictional-events",
  getArenaPublicPreview:() => previewRequest(),
  getArenaSessionState:() => ({authenticated:joined, participantId:"fictional-self", displayName:"River", badge:"Event verified",
    ...(joinedSlug ? {eventSlug:joinedSlug} : {roomCode:"K1ND23"})}),
  getAudienceArenaSummary:(...args) => summary(...args),
  hydrateArenaSession:async () => {},
  joinAudienceArena:(...args) => joinRequest(...args),
  leaveAudienceArena:() => leaveRequest(),
  resetAudienceArena:async () => {}, runAudienceArenaRehearsal:async () => {},
  updateAudienceArenaControls:async () => {},
  sendAudienceArenaMessage:(...args) => send(...args),
});
const { renderAudienceArena, closeMatchdayView } = await import(new URL("audienceArena.js", pages));

function snapshot(revision, count=0) {
  return {
    revision, event:{id:"fictional-court",court:"Centre Court",round:"Quarter-final",score:{player:"Mara",opponent:"Sofia",sets:`6–4 ${revision}–2`}},
    state:{status:revision > 1 ? "paused" : "open",shieldLevel:"balanced"},
    roomStream:Array.from({length:count}, (_,i) => ({messageId:`message-${i}`,displayName:"Rory",safePreview:`Reaction ${i}`,outcome:"clean",deliveredToAthlete:true,category:"clean",latencyMs:1,createdAt:new Date().toISOString()})),
  };
}
const hostedEvent = {
  id:"fictional-hosted", slug:"fictional-cup", hosted:true, name:"Fictional Cup",
  court:"Main Court", status:"waiting", startsAt:"2026-12-09T18:30:00Z", timeZone:"Europe/London",
  score:{player:"Tara", opponent:"Jo"},
};
class Node {
  constructor(owner, kind) {
    this.owner=owner; this.kind=kind; this.listeners={}; this._html="";
    this.value=""; this.disabled=false; this.textContent=""; this.isConnected=true;
    this.selectionStart=0; this.selectionEnd=0; this.selectionDirection="none";
    this.scrollTop=0; this.scrollLeft=0; this.dataset={}; this.rows=[]; this.children={}; this.attributes={};
  }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  async fire(name, target=this) {
    for (const fn of this.listeners[name] || []) await fn({currentTarget:this,target,preventDefault(){}});
  }
  querySelector(selector) { return this.children[selector] || this.owner.querySelector(selector); }
  querySelectorAll(selector) {
    if (this.kind==="joinForm") return [this.owner.nodes.name,this.owner.nodes.roomCode].filter(node => selector!=="[aria-invalid]" || node.attributes["aria-invalid"]);
    return this.rows;
  }
  setAttribute(name,value) { this.attributes[name]=value; }
  getAttribute(name) { return this.attributes[name] || null; }
  removeAttribute(name) { delete this.attributes[name]; }
  requestSubmit() { return this.fire("submit"); }
  click() {
    if (this.kind==="rewriteButton") return this.owner.nodes.decision.fire("click",{closest:selector => selector==="[data-arena-rewrite]" ? this : null});
    return this.fire("click");
  }
  focus() { document.activeElement=this; }
  scrollIntoView(options) { this.scrollRequest=options; }
  get scrollHeight() { return this.rows.length*80; }
  getBoundingClientRect() {
    const count=this.owner.nodes.stream?.rows.length || 0;
    const top=(this.kind==="input" ? 700 + count*80 : this.kind==="row" ? 400+this.order*80-this.owner.nodes.stream.scrollTop : this.kind==="stream" ? 400 : 0)-window.scrollY;
    return {top,bottom:top+(this.kind==="stream" ? this.clientHeight || Math.max(70,count*80) : 70)};
  }
  set innerHTML(value) {
    this._html=value;
    if (this.kind==="decision") {
      if (value.includes("data-arena-rewrite")) this.owner.nodes.rewriteButton=new Node(this.owner,"rewriteButton");
      else delete this.owner.nodes.rewriteButton;
    }
    if (this.kind==="stream") {
      this.rows.forEach(row => { row.isConnected=false; });
      this.rows=[...value.matchAll(/data-arena-message-id="([^"]*)"/g)].map((match,order) => {
        const row=new Node(this.owner,"row"); row.dataset.arenaMessageId=match[1]; row.order=order; return row;
      });
    }
  }
  get innerHTML() { return this._html; }
}
class Outlet {
  constructor() { this.nodes={}; this.mounts=0; this._html=""; }
  set innerHTML(value) {
    Object.values(this.nodes).forEach(node => { node.isConnected=false; });
    if (Object.values(this.nodes).includes(document.activeElement)) document.activeElement={};
    this.nodes={}; this._html=value;
    if (value.includes("data-matchday-retry")) this.nodes.pageRetry=new Node(this,"pageRetry");
    if (value.includes("data-matchday-scores>")) {
      for (const name of ["scoresPanel","scoresDisclosure","scoresSummary","scoresFrame"]) this.nodes[name]=new Node(this,name);
      this.nodes.scoresDisclosure.open=false;
      this.nodes.scoresDisclosure.children.summary=this.nodes.scoresSummary;
    }
    if (value.includes("data-matchday-scores-jump")) this.nodes.scoresJump=new Node(this,"scoresJump");
    if (value.includes("data-arena-join>")) {
      for (const name of ["joinForm","submit","name","roomCode","joinError","joinErrorCopy","joinRetry"]) this.nodes[name]=new Node(this,name);
      this.nodes.name.value=value.match(/name="displayName" value="([^"]*)"/)?.[1] || "";
      this.nodes.roomCode.value=value.match(/name="roomCode" value="([^"]*)"/)?.[1] || "";
      this.nodes.joinError.children["[data-join-error-copy]"]=this.nodes.joinErrorCopy;
      this.nodes.joinError.hidden=true;
    }
    if (value.includes("data-matchday-room-closed")) {
      this.nodes.entryCloseout=new Node(this,"entryCloseout");
      this.nodes.entryCloseout.hidden=value.includes("data-matchday-room-closed hidden");
    }
    if (!value.includes("data-arena-message>")) return;
    this.mounts++;
    for (const name of ["input","form","submit","stream","conversationHeading","score","court","intro","status","decision","leave","jump","notices","focusStatus","connection"]) this.nodes[name]=new Node(this,name);
    if (value.includes("data-fan-closeout")) {
      this.nodes.closeout=new Node(this,"closeout");
      this.nodes.closeout.hidden=value.includes("data-fan-closeout hidden");
    }
    this.nodes.input.value=value.match(/<textarea[^>]*>([\s\S]*?)<\/textarea>/)?.[1] || "";
    for (const action of ["sync","send","rewrite","leave"]) {
      const region=new Node(this,`${action}Error`); region.hidden=true;
      for (const selector of ["[data-fan-error-copy]","[data-fan-retry]","[data-fan-rejoin]"]) region.children[selector]=new Node(this,selector);
      this.nodes[`${action}Error`]=region;
    }
    this.nodes.stream.innerHTML=value.match(/data-fan-stream[^>]*>([\s\S]*?)<\/div><\/section>/)?.[1] || "";
  }
  get innerHTML() { return this._html; }
  contains(node) { return Object.values(this.nodes).includes(node) && node.isConnected; }
  querySelector(selector) {
    const key={
      '[name="message"]':"input", '[data-arena-message]':"form",
      '[data-arena-message] button[type="submit"]':"submit", 'button[type="submit"]':"submit",
      '[data-fan-stream]':"stream", '#matchday-conversation-title':"conversationHeading",
      '[data-fan-score]':"score", '[data-fan-court]':"court",
      '[data-fan-intro]':"intro", '[data-fan-room-status]':"status", '[data-fan-decision]':"decision",
      '[data-arena-leave]':"leave",
      '[data-jump-to-reaction]':"jump",
      '[data-arena-rewrite]':"rewriteButton", '[data-matchday-retry]':"pageRetry",
      '[data-arena-join]':"joinForm", '[data-arena-join-error]':"joinError",
      '[data-arena-join]:not([hidden]) [name="roomCode"]':"roomCode",
      '[data-matchday-room-closed]':"entryCloseout",
      '[data-join-error-copy]':"joinErrorCopy", '[data-join-retry]':"joinRetry",
      '[name="displayName"]':"name", '[name="roomCode"]':"roomCode",
      '[data-matchday-scores-panel]':"scoresPanel", '[data-matchday-scores]':"scoresDisclosure",
      '[data-matchday-scores-frame]':"scoresFrame",
      '[data-matchday-scores-jump]':"scoresJump",
      '[data-arena-safety-notices]':"notices", '[data-focused-reaction-status]':"focusStatus",
      '[data-fan-connection]':"connection", '[data-fan-closeout]':"closeout",
    }[selector];
    const action=selector.match(/^\[data-fan-error="(\w+)"\]$/)?.[1];
    return this.nodes[key || (action && `${action}Error`)] || null;
  }
}
class Source {
  constructor() { this.listeners={}; this.closed=false; sources.push(this); }
  addEventListener(name, fn) { this.listeners[name]=fn; }
  close() { this.closed=true; }
  emit(arena) { this.listeners.arena({data:JSON.stringify({arena})}); }
}
for (const name of ["window","document","EventSource"]) {
  if (!(name in globalThis)) Object.defineProperty(globalThis,name,{value:undefined,writable:true,configurable:true});
}
beforeEach(t => {
  closeMatchdayView();
  path="/arena"; joined=true; joinedSlug=""; latest=snapshot(1); summary=async () => ({arena:latest});
  previewRequest=async () => ({arena:latest});
  joinRequest=async () => { joined=true; return {arena:latest}; };
  leaveRequest=async () => { joined=false; };
  timers=[]; sources=[]; messages=[]; hiddenReactions = new Set();
  const viewport={location:{search:""},scrollX:0,scrollY:600,innerHeight:900,EventSource:Source,
    scrollTo({left,top}) { this.scrollX=left; this.scrollY=top; }};
  t.mock.property(globalThis,"window",viewport);
  t.mock.property(globalThis,"document",{activeElement:{},body:{contains:el => el===outlet}});
  t.mock.property(globalThis,"EventSource",Source);
  t.mock.method(globalThis,"setTimeout",(fn,delay) => { const timer={fn,delay,cancelled:false}; timers.push(timer); return timer; });
  t.mock.method(globalThis,"clearTimeout",timer => { if (timer) timer.cancelled=true; });
  t.mock.property(globalThis,"FormData",class {
    constructor(form) { this.form=form; }
    get(name) { return this.form.owner.nodes[this.form.kind==="joinForm" ? name==="displayName" ? "name" : "roomCode" : "input"].value; }
  });
  outlet=new Outlet();
  send=async () => ({arena:snapshot(2,1),fanDecision:{outcome:"clean",deliveredToAthlete:true}});
  rewriteSuggestion="A safer reaction.";
});

test("a guest sees a clear no-event state, with Feed, sample room and Tour scores available", async () => {
  joined=false;
  await renderAudienceArena(outlet);
  assert.match(outlet.innerHTML,/No hosted match right now/);
  assert.match(outlet.innerHTML,/href="\/feed">Browse the feed/);
  assert.match(outlet.innerHTML,/href="\/arena\?sample">Open a sample match/);
  assert.match(outlet.innerHTML,/<summary>Tour scores<\/summary>/);
  assert.doesNotMatch(outlet.innerHTML,/data-arena-join|Centre Court|<iframe/);
  const reaction = "arena_msg_abcdef0123456789abcdef0123456789";
  window.location.search = `?reaction=${reaction}`;
  await renderAudienceArena(outlet);
  assert.match(outlet.innerHTML,new RegExp(`href="/arena\\?sample&amp;reaction=${reaction}">`));
});

test("Matchday opens the hosted join form directly and an explicit join focuses the conversation", async () => {
  joined=false;
  previewRequest=async () => ({arena:{...latest,featuredEvent:hostedEvent}});
  await renderAudienceArena(outlet);
  assert.match(outlet.innerHTML,/<h1[^>]*>Fictional Cup<\/h1>/);
  assert.match(outlet.innerHTML,/<strong>Tara<\/strong> <span>vs<\/span> <strong>Jo<\/strong>/);
  assert.match(outlet.innerHTML,/Start time<\/span> <time datetime="2026-12-09T18:30:00Z">[^<]*18:30 GMT/);
  assert.match(outlet.innerHTML,/Waiting to start/);
  assert.equal(outlet.innerHTML.split(">Join match</button>").length - 1, 1);
  assert.doesNotMatch(outlet.innerHTML,/Centre Court|Sample match|Open match page/);
  assert.ok(outlet.nodes.joinForm);
  outlet.nodes.name.value="River";
  outlet.nodes.roomCode.value="TESTROOM3456";
  joinRequest=async (...args) => {
    assert.deepEqual(args,["River","TESTROOM3456",hostedEvent.slug]);
    joined=true;
    return {arena:{...latest,event:hostedEvent}};
  };
  await outlet.nodes.joinForm.fire("submit");
  assert.equal(document.activeElement,outlet.nodes.conversationHeading);
  assert.ok(outlet.nodes.input);
  assert.match(outlet.innerHTML,/Reactions open when the host starts the match/);
});

test("an explicit sample route offers sample entry and loads Sportmicro only when opened", async () => {
  joined=false;
  window.location.search="?sample";
  previewRequest=async () => ({arena:{...latest,featuredEvent:hostedEvent}});
  await renderAudienceArena(outlet);
  const { scoresPanel, scoresDisclosure, scoresSummary, scoresFrame, scoresJump, roomCode }=outlet.nodes;
  assert.match(outlet.innerHTML,/Sample match/);
  assert.doesNotMatch(outlet.innerHTML,/Fictional Cup/);
  assert.match(outlet.innerHTML,/See live tour scores<\/button>[\s\S]*<form class="arena-join-card"/);
  assert.match(outlet.innerHTML,/Get the room code from your event host\. It’s separate from a profile invitation\./);
  assert.match(outlet.innerHTML,/href="https:\/\/sportmicro\.com\/embed\/livescore\?sport=tennis" target="_blank" rel="noopener noreferrer">Open scoreboard on Sportmicro/);
  assert.doesNotMatch(outlet.innerHTML,/<iframe/);
  roomCode.value="UNSENT";
  await scoresJump.click();
  assert.equal(scoresDisclosure.open,true);
  assert.equal(document.activeElement,scoresSummary);
  assert.deepEqual(scoresPanel.scrollRequest,{block:"start"});
  assert.equal(roomCode.value,"UNSENT");
  await scoresDisclosure.fire("toggle");
  assert.match(scoresFrame.innerHTML,/<iframe src="https:\/\/sportmicro\.com\/embed\/livescore\?sport=tennis" title="Live tennis scores by Sportmicro" loading="lazy" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer">/);
  scoresDisclosure.open=false;
  await scoresDisclosure.fire("toggle");
  assert.equal(scoresFrame.innerHTML,"");
  assert.equal(document.activeElement,scoresSummary);
});

test("SSE updates score, stream and room status without replacing the focused composer", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input, form=outlet.nodes.form;
  const { scoresDisclosure, scoresFrame }=outlet.nodes;
  assert.match(outlet.innerHTML,/Sample score[\s\S]*Match conversation[\s\S]*Your reaction[\s\S]*<summary>Tour scores<\/summary>/);
  assert.doesNotMatch(outlet.innerHTML,/<iframe/);
  scoresDisclosure.open=true;
  await scoresDisclosure.fire("toggle");
  const liveScoreboard=scoresFrame.innerHTML;
  input.value="A reaction still being composed."; input.selectionStart=2; input.selectionEnd=10; input.selectionDirection="backward"; input.focus();
  await input.fire("input");
  const top=input.getBoundingClientRect().top;
  sources[0].emit(snapshot(2,1));
  sources[0].emit(snapshot(3,2));
  assert.equal(outlet.mounts,1);
  assert.equal(outlet.nodes.scoresFrame,scoresFrame);
  assert.equal(scoresFrame.innerHTML,liveScoreboard);
  assert.equal(outlet.nodes.input,input); assert.equal(outlet.nodes.form,form);
  assert.equal(document.activeElement,input);
  assert.equal(input.value,"A reaction still being composed.");
  assert.deepEqual([input.selectionStart,input.selectionEnd,input.selectionDirection],[2,10,"backward"]);
  assert.equal(input.getBoundingClientRect().top,top);
  assert.equal(input.listeners.input.length,1); assert.equal(form.listeners.submit.length,1);
  assert.match(outlet.nodes.score.innerHTML,/data-matchday-current-games>3/);
  assert.match(outlet.nodes.score.innerHTML,/data-matchday-sets-won>1/);
  assert.match(outlet.nodes.score.innerHTML,/Sofia/);
  assert.equal(outlet.nodes.stream.rows.length,2);
  assert.match(outlet.nodes.status.innerHTML,/paused/);
  sources[0].emit(snapshot(2,0));
  assert.equal(outlet.nodes.stream.rows.length,2,"older SSE snapshot cannot roll the room back");
});

test("a report links only to the exact public reaction and reporter hiding survives a live snapshot", async () => {
  const other = "arena_msg_0123456789abcdef0123456789abcdef";
  const own = "arena_msg_9876543210abcdef9876543210abcdef";
  const privateId = "arena_msg_1234567890abcdef1234567890abcdef";
  const initial = snapshot(1, 3);
  Object.assign(initial.roomStream[0], {messageId:other, participantId:"fictional-other"});
  Object.assign(initial.roomStream[1], {messageId:own, participantId:"fictional-self"});
  Object.assign(initial.roomStream[2], {messageId:privateId, participantId:"fictional-self", deliveredToAthlete:false});
  latest = initial;
  await renderAudienceArena(outlet);
  assert.match(outlet.nodes.stream.innerHTML, new RegExp(`href="/safety\\?reaction=${other}"`));
  assert.doesNotMatch(outlet.nodes.stream.innerHTML, new RegExp(`(?:reaction=${own}|reaction=${privateId}|K1ND23)`));
  hiddenReactions.add(other);
  crossTabVisibility();
  assert.doesNotMatch(outlet.nodes.stream.innerHTML, new RegExp(other));
  sources[0].emit({...initial, revision:2, reactionSafetyNotices:[{
    reactionId:own, state:"held", changedAt:"2026-12-08T16:30:00Z",
  }]});
  assert.doesNotMatch(outlet.nodes.stream.innerHTML, new RegExp(other));
  assert.match(outlet.nodes.notices.innerHTML,/The safety team hid one of your reactions/);
  assert.match(outlet.nodes.stream.innerHTML, new RegExp(own));
  closeMatchdayView();
  assert.equal(crossTabVisibility,null);
});

test("a linked older reaction uses the joined room’s exact result and receives focus", async () => {
  const reactionId = "arena_msg_abcdef0123456789abcdef0123456789";
  window.location.search = `?reaction=${reactionId}`;
  summary = async (view, room, reaction) => {
    assert.deepEqual([view, room, reaction], ["fan", "", reactionId]);
    const focusedReaction = {...snapshot(1, 1).roomStream[0], messageId:reaction, safePreview:"Earlier sporting point"};
    return {arena:{...snapshot(1), focusedReaction}};
  };
  await renderAudienceArena(outlet);
  assert.equal(document.activeElement.dataset.arenaMessageId, reactionId);
  assert.match(outlet.nodes.stream.innerHTML,/Earlier sporting point/);
  assert.deepEqual(document.activeElement.scrollRequest,{block:"center"});
  sources[0].emit(snapshot(2));
  assert.match(outlet.nodes.focusStatus.innerHTML,/isn’t available in your current match room/);
});

test("polling fallback preserves input identity and ignores an older in-flight response", async () => {
  window.EventSource=null;
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input; input.value="Unsent draft"; input.focus();
  latest=snapshot(2,1);
  await timers.find(timer => !timer.cancelled).fn();
  assert.equal(outlet.nodes.input,input); assert.equal(document.activeElement,input);
  assert.equal(input.value,"Unsent draft"); assert.equal(outlet.nodes.stream.rows.length,1);
  let resolve;
  summary=() => new Promise(done => {resolve=done;});
  const poll=timers.at(-1).fn();
  path="/feed"; closeMatchdayView();
  resolve({arena:snapshot(3,2)}); await poll;
  assert.equal(outlet.nodes.stream.rows.length,1);
  assert.equal(timers.filter(timer => !timer.cancelled).length,0,"in-flight poll did not schedule another timer after close");
});

test("closed SSE callbacks cannot alter a new visit or close its live source", async () => {
  await renderAudienceArena(outlet);
  const old=sources[0];
  closeMatchdayView(); await renderAudienceArena(outlet);
  assert.equal(old.closed,true);
  old.emit(snapshot(9,9)); old.onerror();
  assert.equal(outlet.nodes.stream.rows.length,0);
  assert.equal(sources[1].closed,false);
  sources[1].emit(snapshot(2,1));
  assert.equal(outlet.nodes.stream.rows.length,1);
});

test("own clean/warning/review results keep the composer and preserve newer typing", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input, form=outlet.nodes.form;
  input.value="Original reaction"; await input.fire("input");
  await form.fire("submit");
  assert.equal(input.value,""); assert.equal(outlet.nodes.input,input);
  assert.match(outlet.nodes.decision.innerHTML,/data-fan-delivery-status>Delivered/);
  for (const outcome of ["warning","review"]) {
    input.value="Draft needs editing";
    send=async () => ({arena:snapshot(3),fanDecision:{outcome,deliveredToAthlete:false}});
    await form.fire("submit");
    assert.equal(input.value,"Draft needs editing");
    assert.match(outlet.nodes.decision.innerHTML,/Edit reaction/);
    assert.match(outlet.nodes.decision.innerHTML,/Send this version/);
  }
  let resolve;
  send=() => new Promise(done => {resolve=done;});
  input.value="Submitted draft";
  const pending=form.fire("submit");
  input.value="Newer unsent thought"; await input.fire("input");
  resolve({arena:snapshot(4,2),fanDecision:{outcome:"clean",deliveredToAthlete:true}});
  await pending;
  assert.equal(input.value,"Newer unsent thought");
  assert.equal(outlet.nodes.submit.disabled,false);
});

test("sending and live messages cannot repaint after leaving the route", async () => {
  await renderAudienceArena(outlet);
  let resolve;
  send=() => new Promise(done => {resolve=done;});
  outlet.nodes.input.value="Pending reaction";
  const pending=outlet.nodes.form.fire("submit");
  path="/feed"; closeMatchdayView();
  resolve({arena:snapshot(5,5),fanDecision:{outcome:"clean",deliveredToAthlete:true}});
  await pending;
  sources[0].emit(snapshot(6,6));
  assert.equal(outlet.mounts,1);
  assert.equal(outlet.nodes.stream.rows.length,0);
  assert.equal(outlet.nodes.input.value,"Pending reaction");
});

test("edit and rewrite controls remain active, and Leave invalidates the old stream", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input;
  input.value="Original reaction";
  send=async () => ({arena:snapshot(2),fanDecision:{outcome:"review",deliveredToAthlete:false}});
  await outlet.nodes.form.fire("submit");
  await outlet.nodes.decision.fire("click",{closest:selector => selector==="[data-edit-reaction]" ? {} : null});
  assert.equal(document.activeElement,input);
  const rewriteButton={disabled:false};
  send=async (text,sourceKind) => {
    assert.equal(text,"A safer reaction."); assert.equal(sourceKind,"accepted_rewrite");
    return {arena:snapshot(3,1),fanDecision:{outcome:"clean",deliveredToAthlete:true}};
  };
  await outlet.nodes.decision.fire("click",{closest:selector => selector==="[data-arena-rewrite]" ? rewriteButton : null});
  assert.equal(input.value,""); assert.equal(outlet.nodes.input,input);
  assert.match(outlet.nodes.decision.innerHTML,/data-fan-delivery-status>Delivered/);
  const source=sources[0];
  await outlet.nodes.leave.fire("click");
  await Promise.resolve();
  assert.equal(source.closed,true);
  assert.match(outlet.innerHTML,/No hosted match right now/);
  source.emit(snapshot(9,9));
  assert.match(outlet.innerHTML,/No hosted match right now/);
});

function failure(status,message) { return Object.assign(new Error(message),{status}); }
function errorCopy(region) { return region.children["[data-fan-error-copy]"].textContent; }
async function recover(region, rejoin=false) {
  const selector=rejoin ? "[data-fan-rejoin]" : "[data-fan-retry]";
  await region.fire("click",{closest:key => key===selector ? region.children[selector] : null});
  await Promise.resolve();
}

test("invalid room code stays beside its input and clears when edited", async () => {
  joined=false; window.location.search="?sample"; await renderAudienceArena(outlet);
  outlet.nodes.name.value="River"; outlet.nodes.roomCode.value="WRONG";
  joinRequest=async () => { throw failure(403,"That Arena room code is not active."); };
  await outlet.nodes.joinForm.fire("submit");
  assert.equal(outlet.nodes.joinError.hidden,false);
  assert.match(outlet.nodes.joinErrorCopy.textContent,/code isn’t active/);
  assert.equal(outlet.nodes.roomCode.attributes["aria-invalid"],"true");
  assert.equal(document.activeElement,outlet.nodes.roomCode);
  assert.equal(outlet.nodes.name.attributes["aria-invalid"],undefined);
  assert.match(outlet.innerHTML,/name="roomCode"[^>]*aria-describedby="[^"]*matchday-join-error/);
  assert.match(outlet.innerHTML,/id="matchday-join-error" role="alert"/);
  assert.equal(outlet.nodes.roomCode.value,"WRONG");
  await outlet.nodes.name.fire("input");
  assert.equal(outlet.nodes.joinError.hidden,false,"editing another field does not dismiss the room-code error");
  await outlet.nodes.roomCode.fire("input");
  assert.equal(outlet.nodes.joinError.hidden,true);
  assert.equal(outlet.nodes.roomCode.attributes["aria-invalid"],undefined);
  assert.deepEqual(messages,[],"failure does not depend on a toast");
});

test("initial service and join failures offer Retry and keep entered details", async () => {
  previewRequest=async () => {throw failure(503,"Unavailable");};
  await renderAudienceArena(outlet);
  assert.match(outlet.innerHTML,/Matchday is unavailable/);
  assert.doesNotMatch(outlet.innerHTML,/Sign in/);
  previewRequest=async () => ({arena:latest}); joined=false; window.location.search="?sample";
  await outlet.nodes.pageRetry.fire("click");
  outlet.nodes.name.value="River"; outlet.nodes.roomCode.value="K1ND23";
  joinRequest=async () => {throw failure(503,"Unavailable");};
  await outlet.nodes.joinForm.fire("submit");
  assert.equal(outlet.nodes.joinError.hidden,false);
  assert.match(outlet.nodes.joinErrorCopy.textContent,/details are still here/);
  assert.equal(outlet.nodes.joinRetry.hidden,false);
  assert.equal(outlet.nodes.name.value,"River"); assert.equal(outlet.nodes.roomCode.value,"K1ND23");
  joinRequest=async () => {joined=true; return {arena:latest};};
  await outlet.nodes.joinRetry.fire("click");
  assert.ok(outlet.nodes.input);
});

test("send failure survives live updates, preserves draft and can be retried", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input; input.value="Unsent reaction"; input.focus();
  input.selectionStart=3; input.selectionEnd=8;
  send=async () => {throw failure(503,"Unavailable");};
  await outlet.nodes.form.fire("submit");
  const region=outlet.nodes.sendError;
  assert.equal(region.hidden,false); assert.match(errorCopy(region),/couldn’t confirm your reaction/);
  assert.match(outlet.innerHTML,/aria-describedby="matchday-send-error"/);
  sources[0].emit(snapshot(2,1));
  assert.equal(region.hidden,false); assert.equal(document.activeElement,input);
  assert.equal(input.value,"Unsent reaction"); assert.deepEqual([input.selectionStart,input.selectionEnd],[3,8]);
  send=async () => ({arena:snapshot(3,2),fanDecision:{outcome:"clean",deliveredToAthlete:true}});
  await recover(region);
  assert.equal(region.hidden,true); assert.equal(input.value,"");
  assert.match(outlet.nodes.decision.innerHTML,/data-fan-delivery-status>Delivered/);
});

test("rewrite and Leave failures stay near their own controls", async () => {
  await renderAudienceArena(outlet);
  outlet.nodes.input.value="Original reaction";
  send=async () => ({arena:snapshot(2),fanDecision:{outcome:"review",deliveredToAthlete:false}});
  await outlet.nodes.form.fire("submit");
  send=async () => {throw failure(503,"Unavailable");};
  await outlet.nodes.rewriteButton.click();
  assert.equal(outlet.nodes.rewriteError.hidden,false);
  assert.equal(outlet.nodes.sendError.hidden,true);
  assert.match(errorCopy(outlet.nodes.rewriteError),/original draft is still here/);
  assert.equal(outlet.nodes.input.value,"Original reaction");
  send=async () => ({arena:snapshot(3,1),fanDecision:{outcome:"clean",deliveredToAthlete:true}});
  await recover(outlet.nodes.rewriteError);
  assert.equal(outlet.nodes.rewriteError.hidden,true);
  assert.equal(outlet.nodes.input.value,"");
  leaveRequest=async () => {throw failure(503,"Unavailable");};
  await outlet.nodes.leave.fire("click");
  assert.equal(outlet.nodes.leaveError.hidden,false);
  assert.match(errorCopy(outlet.nodes.leaveError),/confirm that you left/);
  assert.equal(outlet.nodes.leave.disabled,false);
});

test("expired pass offers Rejoin and carries the draft into the new pass", async () => {
  await renderAudienceArena(outlet);
  outlet.nodes.input.value="Keep this reaction"; await outlet.nodes.input.fire("input");
  send=async () => {throw failure(401,"Join the Live Audience Arena first.");};
  await outlet.nodes.form.fire("submit");
  const region=outlet.nodes.sendError;
  assert.equal(region.hidden,false); assert.match(errorCopy(region),/pass has expired/);
  assert.equal(region.children["[data-fan-retry]"].hidden,true);
  assert.equal(region.children["[data-fan-rejoin]"].hidden,false);
  assert.equal(sources[0].closed,true);
  await outlet.nodes.input.fire("input");
  assert.equal(region.hidden,false,"editing cannot recover an expired pass");
  await recover(region,true);
  assert.match(outlet.innerHTML,/Rejoin Matchday/);
  assert.equal(outlet.nodes.name.value,"River"); assert.equal(outlet.nodes.roomCode.value,"K1ND23");
  assert.equal(document.activeElement,outlet.nodes.roomCode);
  await outlet.nodes.joinForm.fire("submit");
  assert.equal(outlet.nodes.input.value,"Keep this reaction");
});

test("sync failure has local recovery and a paused room is not reported as expiry", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input; input.value="Draft survives connection loss";
  summary=async () => {throw failure(503,"Unavailable");};
  await timers.find(timer => !timer.cancelled).fn();
  assert.equal(outlet.nodes.syncError.hidden,false);
  assert.match(errorCopy(outlet.nodes.syncError),/connection is unavailable/);
  summary=async () => ({arena:snapshot(2,1)});
  await recover(outlet.nodes.syncError);
  assert.equal(outlet.nodes.syncError.hidden,true); assert.equal(outlet.nodes.input,input);
  send=async () => {throw failure(403,"The presenter has paused new Arena messages.");};
  await outlet.nodes.form.fire("submit");
  assert.match(errorCopy(outlet.nodes.sendError),/room is paused/);
  assert.equal(outlet.nodes.sendError.children["[data-fan-retry]"].hidden,false);
  assert.equal(outlet.nodes.sendError.children["[data-fan-rejoin]"].hidden,true);
  assert.equal(input.value,"Draft survives connection loss");
});

test("the live stream backs off polling, reports a dropped connection and restores updates without replacing the draft", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input;
  input.value="My unfinished reaction"; input.focus();
  assert.equal(timers.at(-1).delay,1250);
  sources[0].emit(snapshot(2,1));
  assert.equal(timers.at(-1).delay,10000);
  sources[0].onerror();
  assert.match(outlet.nodes.connection.textContent,/Reconnecting to the match/);
  assert.equal(timers.at(-1).delay,1250);
  summary=async () => ({arena:snapshot(3,2)});
  await timers.at(-1).fn();
  assert.equal(outlet.nodes.connection.textContent,"");
  assert.equal(outlet.nodes.input,input);
  assert.equal(document.activeElement,input);
  assert.equal(input.value,"My unfinished reaction");
  assert.equal(outlet.nodes.stream.rows.length,2);
  assert.equal(sources.length,1,"working fallback respects the live stream retry delay");
});

test("finishing an attended match shows an onward link, preserves the draft and closes reactions", async () => {
  joinedSlug=hostedEvent.slug;
  window.location.search=`?event=${joinedSlug}`;
  latest={...snapshot(1),event:{...hostedEvent,status:"live"}};
  previewRequest=async () => ({arena:{...latest,event:hostedEvent}});
  await renderAudienceArena(outlet);
  const { input, jump, closeout, submit }=outlet.nodes;
  input.value="Unsent words";
  input.focus();
  assert.match(outlet.innerHTML,/<a class="text-link" data-link href="\/feed">Back to the feed<\/a>/);
  assert.equal(closeout.hidden,true);
  sources[0].emit({...snapshot(2),event:{...hostedEvent,status:"finished"}});
  assert.equal(closeout.hidden,false);
  assert.equal(jump.hidden,true);
  assert.equal(submit.disabled,true);
  assert.equal(input.readOnly,true);
  assert.equal(outlet.nodes.input,input);
  assert.equal(input.value,"Unsent words");
  assert.equal(document.activeElement,input);
});

test("entry explains closed room access and offers the community feed", async () => {
  joined=false; window.location.search="?sample"; await renderAudienceArena(outlet);
  assert.match(outlet.innerHTML,/id="matchday-room-code-help">Get the room code from your event host\. It’s separate from a profile invitation/);
  assert.match(outlet.innerHTML,/href="\/feed">Browse the community feed/);
  assert.match(outlet.innerHTML,/aria-describedby="matchday-room-code-help matchday-join-error"/);
  assert.equal((outlet.innerHTML.match(/<h1\b/g) || []).length, 1);
  assert.ok(outlet.innerHTML.indexOf('name="roomCode"') < outlet.innerHTML.indexOf('name="displayName"'));
});

test("Jump to reaction focuses the existing input without changing draft or selection", async () => {
  latest=snapshot(1,18); await renderAudienceArena(outlet);
  const input=outlet.nodes.input;
  input.value="My unsent reaction"; input.selectionStart=3; input.selectionEnd=8;
  await outlet.nodes.jump.fire("click");
  assert.equal(document.activeElement,input);
  assert.deepEqual(input.scrollRequest,{block:"center",behavior:"instant"});
  assert.equal(input.value,"My unsent reaction");
  assert.deepEqual([input.selectionStart,input.selectionEnd],[3,8]);
  assert.match(outlet.innerHTML,/data-jump-to-reaction aria-controls="matchday-reaction-input"/);
  assert.match(outlet.innerHTML,/data-fan-stream role="region" aria-labelledby="matchday-conversation-title" tabindex="0"/);
  sources[0].emit(snapshot(2,18));
  assert.equal(outlet.nodes.input,input); assert.equal(document.activeElement,input);
});

test("a bounded conversation keeps the current message in place during a new reaction", async () => {
  latest=snapshot(1,5); await renderAudienceArena(outlet);
  const stream=outlet.nodes.stream, input=outlet.nodes.input;
  window.scrollY=350; stream.clientHeight=160; stream.scrollTop=80; stream.focus();
  const reading=stream.rows[1], before=reading.getBoundingClientRect().top;
  sources[0].emit(snapshot(2,6));
  const after=stream.rows.find(row => row.dataset.arenaMessageId===reading.dataset.arenaMessageId);
  assert.equal(after.getBoundingClientRect().top,before);
  assert.equal(stream.scrollTop,160); assert.equal(window.scrollY,350);
  assert.equal(outlet.nodes.input,input); assert.equal(document.activeElement,stream);
});

test("the five unsupported emoji stay in the reaction draft and never reach the service", async () => {
  await renderAudienceArena(outlet);
  let requests=0;
  send=async () => {requests++; return {arena:snapshot(2),fanDecision:{outcome:"clean",deliveredToAthlete:true}};};
  const input=outlet.nodes.input;
  for (const emoji of ["🐒","🐵","🙈","🙉","🙊"]) {
    input.value=`A reaction ${emoji}`; input.selectionStart=2; input.selectionEnd=5;
    await outlet.nodes.form.fire("submit");
    assert.equal(requests,0); assert.equal(input.value,`A reaction ${emoji}`);
    assert.deepEqual([input.selectionStart,input.selectionEnd],[2,5]);
    assert.equal(input.attributes["aria-invalid"],"true");
    assert.equal(errorCopy(outlet.nodes.sendError),"Remove the monkey emoji and try again.");
    assert.equal(outlet.nodes.sendError.children["[data-fan-retry]"].hidden,true);
    assert.doesNotMatch(outlet.nodes.decision.innerHTML,/blocked|abuse|unavailable/i);
  }
  input.value="A reaction 🎾"; await input.fire("input");
  assert.equal(outlet.nodes.sendError.hidden,true); assert.equal(input.attributes["aria-invalid"],undefined);
  await outlet.nodes.form.fire("submit");
  assert.equal(requests,1);
});

test("unsupported suggested versions and authoritative validation preserve the original draft", async () => {
  await renderAudienceArena(outlet);
  const input=outlet.nodes.input;
  input.value="Original reaction"; rewriteSuggestion="Suggested reaction 🐒";
  let requests=0;
  send=async () => {requests++; return {arena:snapshot(2),fanDecision:{outcome:"review",deliveredToAthlete:false}};};
  await outlet.nodes.form.fire("submit");
  await outlet.nodes.rewriteButton.click();
  assert.equal(requests,1); assert.equal(input.value,"Original reaction");
  assert.equal(errorCopy(outlet.nodes.rewriteError),"Remove the monkey emoji and try again.");
  send=async () => {throw Object.assign(failure(400,"Remove the monkey emoji and try again."),{code:"unsupported_emoji"});};
  await outlet.nodes.form.fire("submit");
  assert.equal(input.value,"Original reaction");
  assert.equal(errorCopy(outlet.nodes.sendError),"Remove the monkey emoji and try again.");
  assert.equal(input.attributes["aria-invalid"],"true");
});

test("public reactions use delivery labels without timings or private withheld metadata", async () => {
  await renderAudienceArena(outlet);
  const next=snapshot(2,3);
  Object.assign(next.roomStream[0],{outcome:"warning",deliveredToAthlete:false,category:"private-policy-category",safePreview:"[withheld · evidence private-digest]",latencyMs:543});
  Object.assign(next.roomStream[1],{outcome:"review",deliveredToAthlete:false,safePreview:"[withheld · evidence another-private-digest]"});
  sources[0].emit(next);
  const html=outlet.nodes.stream.innerHTML;
  assert.match(html,/Withheld/); assert.match(html,/Needs review/); assert.match(html,/Delivered/);
  assert.doesNotMatch(html,/Edit reaction|private-policy|private-digest|\d+ms|Reached athlete/);
  outlet.nodes.input.value="Author's draft";
  send=async () => ({arena:next,fanDecision:{outcome:"warning",deliveredToAthlete:false}});
  await outlet.nodes.form.fire("submit");
  assert.match(outlet.nodes.decision.innerHTML,/data-fan-delivery-status>Withheld/);
  assert.match(outlet.nodes.decision.innerHTML,/Edit the reaction\./);
  assert.match(outlet.nodes.decision.innerHTML,/data-edit-reaction>Edit reaction/);
});
