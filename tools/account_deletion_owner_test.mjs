import assert from "node:assert/strict";
import {afterEach, beforeEach, mock, test} from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const ENDPOINT = "/api/owner/account-deletions";
const OPEN = "del_fixture_open";
let allowed, requests, response, modal, panel, dispose;
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1", lib), {exports:{
  serverRequest:async (path, options) => {
    requests.push({path, options});
    return response(path, options);
  },
}});
mock.module(new URL("modal.js", lib), {exports:{
  openModal:definition => {
    modal = definition;
    return () => {
      modal = null;
      definition.onClose();
      definition.returnFocus()?.focus();
    };
  },
}});
const {mountAccountDeletionOwner} = await import(new URL("accountDeletionOwner.js", lib));

class Node {
  constructor() {
    this.events = new Map();
    this.isConnected = true;
    this.hidden = true;
    this.disabled = false;
    this.innerHTML = "";
    this.textContent = "";
  }
  setAttribute() {}
  removeAttribute(name) { delete this[name]; }
  fire(name) { return this.events.get(name)?.({target:this}); }
  addEventListener(name, handler) { this.events.set(name, handler); }
  focus() { document.activeElement = this; }
  click(target = this) { return this.events.get("click")?.({target}); }
}

const pending = (extra={}) => ({
  id:OPEN, handle:"fixturemember", state:"pending",
  requestedAt:"2026-12-10T11:30:00Z", dueAt:"2027-01-10T11:30:00Z", resolvedAt:null, ...extra,
});

const settle = async () => { for (let index = 0; index < 10; index++) await Promise.resolve(); };
const find = name => panel.querySelector("[data-erasure-" + name + "]");
function fulfilButton(id = OPEN) {
  const button = new Node();
  button.closest = () => button;
  button.dataset = {erasureFulfil:id};
  return button;
}
async function mount() {
  dispose = mountAccountDeletionOwner(panel, () => allowed);
  await settle();
}

beforeEach(() => {
  allowed = true;
  response = async () => ({ok:true,canFulfil:false,requests:[]});
  requests = [];
  modal = null;
  panel = new Node();
  const parts = new Map();
  panel.querySelector = key => {
    if (!parts.has(key)) parts.set(key, new Node());
    return parts.get(key);
  };
  globalThis.document = {activeElement:null};
});
afterEach(() => { dispose?.(); });

test("locked Owner has no queue markup or network access", async () => {
  allowed = false;
  await mount();
  assert.equal(requests.length,0);
  assert.equal(panel.innerHTML,"");
});

test("disabled gate shows safe pending and resolved rows without contact or receipt data", async () => {
  response = async () => ({ok:true, canFulfil:"true", requests:[
    pending({receipt:"member-bearer-fixture",email:"private@example.invalid",contact:"Private address"}),
    pending({id:"del_fixture_completed",state:"completed",handle:"resolvedhandle",resolvedAt:"2026-12-11T10:00:00Z"}),
    pending({id:"del_fixture_cancelled",state:"cancelled",handle:"cancelledhandle",resolvedAt:"2026-12-11T12:00:00Z"}),
  ]});
  await mount();
  assert.match(find("gate").textContent,/retention policy and private backup journal/);
  assert.equal(find("gate").hidden,false);
  assert.match(find("rows").innerHTML,/Open requests[\s\S]+@fixturemember[\s\S]+Response due/);
  assert.match(find("rows").innerHTML,/Resolved requests[\s\S]+Completed[\s\S]+Cancelled/);
  assert.doesNotMatch(find("rows").innerHTML,/member-bearer-fixture|private@example\.invalid|Private address|resolvedhandle|cancelledhandle|data-erasure-fulfil/);
  await find("rows").click(fulfilButton());
  assert.equal(modal,null);
  assert.equal(requests.length,1);
});

test("empty states and refresh recover from an unavailable queue without enabling fulfilment", async () => {
  response = async () => { throw new Error("Private backend context"); };
  await mount();
  assert.match(find("error").textContent,/Refresh to try again/);
  assert.equal(find("rows").innerHTML,"");
  assert.doesNotMatch(find("error").textContent,/backend context/);
  response = async () => ({ok:true, requests:[]});
  await find("refresh").click();
  assert.equal(find("error").hidden,true);
  assert.match(find("rows").innerHTML,/No account deletion requests are waiting/);
  assert.match(find("rows").innerHTML,/No completed or cancelled requests/);
  assert.equal(find("gate").hidden,false);
});

test("only explicit confirmation of the exact open row can fulfil once", async () => {
  let complete;
  response = async path => path === ENDPOINT ? {ok:true,canFulfil:true,requests:[pending(),
    pending({id:"del_fixture_without_handle",handle:null}),
    pending({id:"del_fixture_resolved",state:"completed"})]}
    : new Promise(resolve => { complete = resolve; });
  await mount();
  assert.equal(find("gate").hidden,true);
  assert.equal((find("rows").innerHTML.match(/data-erasure-fulfil/g) || []).length,1);
  await find("rows").click(fulfilButton("del_fixture_without_handle"));
  assert.equal(modal,null);
  await find("rows").click(fulfilButton("del_fixture_resolved"));
  assert.equal(modal,null);
  await find("rows").click(fulfilButton());
  assert.match(modal.bodyHtml,/@fixturemember/);
  assert.match(modal.bodyHtml,/permanent/);
  assert.equal(modal.buttons[0].label,"Keep request open");
  assert.equal(requests.length,1);
  const confirmation = modal.buttons[1].onClick;
  const sent = confirmation();
  await confirmation();
  assert.equal(requests.length,2);
  assert.equal(requests[1].path,ENDPOINT + "/fulfil");
  assert.deepEqual(JSON.parse(requests[1].options.body),{id:OPEN,confirm:true});
  complete({ok:true,request:pending({state:"completed",resolvedAt:"2026-12-12T10:00:00Z"})});
  await sent;
  assert.equal(modal,null);
  assert.equal(find("status").textContent,"Account deletion completed.");
  assert.equal(document.activeElement,find("status"));
  assert.doesNotMatch(find("rows").innerHTML,/@fixturemember/);
});

test("an uncertain fulfilment locks further actions until a new server check", async () => {
  response = async path => path === ENDPOINT ? {ok:true,canFulfil:true,requests:[pending()]}
    : {ok:true,request:pending({id:"del_other",state:"completed"})};
  await mount();
  await find("rows").click(fulfilButton());
  await modal.buttons[1].onClick();
  assert.equal(modal,null);
  assert.match(find("error").textContent,/couldn’t confirm account deletion/);
  assert.equal(document.activeElement,find("error"));
  await find("rows").click(fulfilButton());
  assert.equal(requests.length,2);
  response = async () => ({ok:true,canFulfil:false,requests:[pending()]});
  await find("refresh").click();
  assert.equal(find("gate").hidden,false);
  assert.doesNotMatch(find("rows").innerHTML,/data-erasure-fulfil/);
});

test("losing the Owner grant before confirmation or response clears the private panel", async () => {
  response = async () => ({ok:true,canFulfil:true,requests:[pending()]});
  await mount();
  await find("rows").click(fulfilButton());
  const confirm = modal.buttons[1].onClick;
  allowed = false;
  dispose();
  assert.equal(modal,null);
  await confirm();
  assert.equal(requests.length,1);
  assert.equal(panel.innerHTML,"");

  let finish;
  allowed = true;
  response = () => new Promise(resolve => { finish = resolve; });
  await mount();
  const oldList = find("rows");
  dispose();
  finish({ok:true,canFulfil:true,requests:[pending()]});
  await settle();
  assert.equal(oldList.innerHTML,"");
  assert.equal(panel.innerHTML,"");
});

test("manual backup requires the exact saved file and explicit archival before deletion", async () => {
  const nodes = new Map();
  const part = key => {
    if (!nodes.has(key)) nodes.set(key, new Node());
    return nodes.get(key);
  };
  const body = {isConnected:true, querySelector:part, closest:() => ({querySelector:part})};
  document.querySelectorAll = () => [{isConnected:true}, body];
  const backup = '{"signed":"prepared-fictional"}\n';
  response = async (path, options) => {
    if (path === ENDPOINT) return {ok:true,backupMode:"checkpoint",canFulfil:true,requests:[pending()]};
    const input = JSON.parse(options.body);
    if (path.endsWith("/checkpoint")) {
      assert.deepEqual(input, {id:OPEN,confirm:true});
      return {ok:true,checkpoint:backup,filename:`k1nd-erasure-${OPEN}-prepared.json`};
    }
    if (input.checkpoint !== backup) throw Object.assign(new Error("Backup file could not be verified."), {status:400});
    assert.deepEqual(input, {id:OPEN,confirm:true,checkpoint:backup,archived:true});
    return {ok:true,request:pending({state:"completed",hasCheckpoint:true})};
  };
  const prepare = part("[data-erasure-prepare]"), archived = part("[data-erasure-archived]");
  const file = part("[data-erasure-checkpoint-file]"), download = part("[data-erasure-download]");
  const submit = part(".modal-actions .btn-danger");
  await mount();
  await find("rows").click(fulfilButton());
  assert.equal(document.activeElement,prepare);
  assert.equal(submit.disabled,true);
  await modal.buttons[1].onClick();
  assert.equal(requests.length,1);
  await prepare.click();
  assert.match(download.href,/^blob:/);
  assert.equal(download.download,`k1nd-erasure-${OPEN}-prepared.json`);
  assert.equal(part("[data-erasure-reopen]").hidden,true);
  download.click();
  assert.equal(part("[data-erasure-reopen]").hidden,false);
  file.files = [new File([backup.slice(0,-1)], "tampered.json")];
  await file.fire("change");
  assert.equal(submit.disabled,true);
  archived.checked = true;
  archived.fire("change");
  await modal.buttons[1].onClick();
  assert.match(part("[data-erasure-manual-error]").textContent,/could not be verified/);
  assert.ok(modal);
  file.files = [new File([backup], "k1nd-backup.json")];
  await file.fire("change");
  assert.equal(archived.checked,false);
  await modal.buttons[1].onClick();
  assert.equal(requests.filter(call => call.path.endsWith("/fulfil")).length,1);
  archived.checked = true;
  archived.fire("change");
  await modal.buttons[1].onClick();
  assert.equal(modal,null);
  assert.equal(file.value,"");
  assert.equal(download.href,undefined);
  assert.equal(document.activeElement,find("status"));
  assert.match(find("status").textContent,/Download the backup outcome/);
  assert.match(find("rows").innerHTML,/data-erasure-outcome/);
  assert.doesNotMatch(find("rows").innerHTML,/@fixturemember|prepared-fictional/);
});
