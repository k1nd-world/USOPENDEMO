// node --experimental-test-module-mocks --test tools/report_dialog_test.mjs
import assert from "node:assert/strict";
import {beforeEach, mock, test} from "node:test";

let authenticated, currentUser, reports, calls, save, dialogs, active;
const user = {id:"fictional-reporter"};
mock.module(new URL("../assets/js/store.js?v=4.24.1.brand1", import.meta.url), {exports:{
  isServerAuthenticated:() => authenticated,
  useCurrentUser:() => currentUser,
  getReportFor:(userId, type, id) => reports.get(JSON.stringify([userId,type,id])) || null,
  addReport:async (...args) => { calls.push(args); return save(...args); },
}});
mock.module(new URL("../assets/js/lib/memberSafety.js", import.meta.url), {exports:{
  getCachedMemberReport:(userId,type,id) => reports.get(JSON.stringify([userId,type,id])) || null,
  sendMemberReport:async (owner,payload) => { calls.push([owner,payload]); return save({id:owner},payload.targetType,payload.targetId,payload.reason); },
}});
mock.module(new URL("../assets/js/lib/modal.js", import.meta.url), {exports:{openModal:(options) => {
  if (active && !active.closed) active.close();
  const error = {hidden:true,textContent:""};
  const firstRadio = {focusCalls:0,focus() { this.focusCalls += 1; }};
  const body = {selected:null,error,firstRadio,change:null,
    querySelector(selector) {
      if (selector === "[data-report-error]") return error;
      if (selector.includes(":checked")) return this.selected ? {value:this.selected} : null;
      if (selector.includes("radio")) return firstRadio;
      return null;
    },
    addEventListener(_type, listener) { this.change = listener; },
  };
  const panel = {querySelector:() => body};
  const entry = {options,body,closed:false,button:{textContent:"Confirm report",closest:() => panel},
    close() { if (!this.closed) { this.closed = true; options.onClose?.(); } },
  };
  dialogs.push(entry); active = entry;
  return () => entry.close();
}}});
const {openReportDialog, reportExcerpt, savedReportFor} = await import("../assets/js/lib/reportDialog.js");

beforeEach(() => {
  authenticated = true; currentUser = user; reports = new Map(); calls = []; dialogs = []; active = null;
  globalThis.window = {location:{pathname:"/feed",search:"",hash:""}};
  globalThis.document = {querySelector:() => active?.body || null};
  save = async (viewer,type,id,reason) => {
    const report = {id:"r_fixture",reporterId:viewer.id,targetType:type,targetId:id,reason,status:"open",source:"server",createdAt:"2026-12-07T12:00:00Z"};
    reports.set(JSON.stringify([viewer.id,type,id]), report);
    return {ok:true,report,durable:true,alreadyReported:false};
  };
});

function open(options = {}) {
  openReportDialog({user,targetType:"post",targetId:"p_fixture",text:"A fictional public sporting point.",author:"Fictional Player",...options});
  return active;
}
function confirm(entry) { return entry.options.buttons.find(button => button.label === "Confirm report").onClick(entry.button); }

test("reason selection is accessible and no report is saved until explicit confirmation", async () => {
  const entry = open();
  assert.match(entry.options.bodyHtml, /<fieldset/);
  assert.match(entry.options.bodyHtml, /<legend>Choose a reason<\/legend>/);
  assert.equal((entry.options.bodyHtml.match(/type="radio"/g) || []).length, 4);
  assert.equal(entry.body.firstRadio.focusCalls, 1);
  assert.equal(await confirm(entry), false);
  assert.equal(calls.length, 0);
  assert.match(entry.body.error.textContent, /Choose a reason/);
  entry.body.selected = "Personal abuse";
  entry.body.change();
  assert.equal(entry.body.error.hidden, true);
  assert.equal(calls.length, 0);
  await confirm(entry);
  assert.equal(calls.length, 1);
  assert.equal(active.options.title, "Report sent");
  assert.match(active.options.bodyHtml, /Your reason<\/dt><dd>Personal abuse/);
  assert.match(active.options.bodyHtml, /sent privately to the moderation team/);
  assert.deepEqual(active.options.buttons.map(button => button.label), ["Close"]);
});

test("Cancel and header/Escape close paths save nothing and run the close hook", () => {
  let closed = 0;
  const entry = open({onClose:() => { closed += 1; }});
  entry.body.selected = "Hate or discrimination";
  assert.ok(entry.options.buttons.find(button => button.label === "Cancel"));
  entry.close();
  assert.equal(calls.length, 0);
  assert.equal(closed, 1);
});

test("saved reports reopen read-only with their actual saved reason", () => {
  const report = {id:"r_existing",reason:"Spam or off-topic"};
  reports.set(JSON.stringify([user.id,"post","p_fixture"]), report);
  assert.equal(savedReportFor(user.id,"post","p_fixture"), report);
  const entry = open();
  assert.equal(entry.options.title, "Report sent");
  assert.doesNotMatch(entry.options.bodyHtml, /type="radio"/);
  assert.deepEqual(entry.options.buttons.map(button => button.label), ["Close"]);
  assert.equal(calls.length, 0);
});

test("escaped excerpt and author cannot create markup; photo-only posts keep useful image context", () => {
  let entry = open({text:'<img src=x onerror="bad()"> & a long point '.repeat(20),author:'<script>bad()</script>'});
  assert.doesNotMatch(entry.options.bodyHtml, /<script>|<img src=x/);
  assert.match(entry.options.bodyHtml, /&lt;img/);
  assert.ok(Array.from(reportExcerpt("x".repeat(1000))).length <= 180);
  entry.close();
  entry = open({text:"📷",imageUrl:"/assets/images/player-action.jpg",imageAlt:"Fictional tennis player on a blue court"});
  assert.match(entry.options.bodyHtml, /Post by <strong>Fictional Player/);
  assert.match(entry.options.bodyHtml, /<img src="\/assets\/images\/player-action.jpg"/);
  assert.match(entry.options.bodyHtml, /blue court/);
  assert.doesNotMatch(entry.options.bodyHtml, /<blockquote>📷/);
  entry.close();
  entry = open({imageUrl:'javascript:bad()',text:"A normal post"});
  assert.doesNotMatch(entry.options.bodyHtml, /src="javascript:/);
});

test("delivery failure keeps the selected reason, gives retry, and does not show a false saved state", async () => {
  const entry = open();
  entry.body.selected = "Threat or safety concern";
  save = async () => ({ok:false,error:"We couldn’t save on this device. Try again."});
  assert.equal(await confirm(entry), false);
  assert.equal(active, entry);
  assert.equal(entry.body.selected, "Threat or safety concern");
  assert.equal(entry.body.error.hidden, false);
  assert.match(entry.body.error.textContent, /Try again/);
  assert.equal(entry.button.textContent, "Confirm report");
  assert.equal(dialogs.length, 1);
});

test("duplicate confirmation during a pending save submits once and closing does not reopen a modal", async () => {
  let resolve;
  let savedInfo;
  save = () => new Promise(done => { resolve = done; });
  const entry = open({onSaved:(_report, info) => { savedInfo = info; }});
  entry.body.selected = "Personal abuse";
  const pending = confirm(entry);
  assert.equal(await confirm(entry), false);
  assert.equal(calls.length, 1);
  entry.close();
  resolve({ok:true,durable:true,report:{id:"r_once",reason:"Personal abuse"}});
  await pending;
  assert.equal(dialogs.length, 1);
  assert.equal(savedInfo.dialogClosed, true);
});

test("an existing concurrent report displays the stored reason instead of saving a second reason", async () => {
  const entry = open();
  entry.body.selected = "Personal abuse";
  save = async () => ({ok:true,durable:true,alreadyReported:true,report:{id:"r_other_tab",reason:"Spam or off-topic"}});
  await confirm(entry);
  assert.match(active.options.bodyHtml, /<dd>Spam or off-topic<\/dd>/);
  assert.doesNotMatch(active.options.bodyHtml, /<dd>Personal abuse<\/dd>/);
});

test("account/page changes cannot save, reopen confirmation, or move focus to another account", async () => {
  authenticated = false;
  assert.equal(openReportDialog({user,targetType:"post",targetId:"p_fixture"}), false);
  assert.equal(dialogs.length, 0);
  authenticated = true;
  let closed = 0;
  const entry = open({onClose:() => { closed += 1; }});
  entry.body.selected = "Personal abuse";
  currentUser = {id:"different-account"};
  await confirm(entry);
  assert.equal(calls.length, 0);
  assert.match(entry.body.error.textContent, /account or page changed/);
  entry.close();
  assert.equal(closed, 0);
});
