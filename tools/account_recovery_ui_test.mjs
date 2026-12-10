// node --experimental-test-module-mocks --test tools/account_recovery_ui_test.mjs
import assert from "node:assert/strict";
import {afterEach,beforeEach,mock,test} from "node:test";
const lib=new URL("../assets/js/lib/",import.meta.url);
let authenticated,user,request,calls,cleared,outlet,cleanups,events,clipboard,fixture=0;
const CODE="A".repeat(43);
mock.module(new URL("../store.js?v=4.24.1.brand1",lib),{exports:{isServerAuthenticated:()=>authenticated,useCurrentUser:()=>user}});
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1",lib),{exports:{
  serverRequest:async(path,options)=>{calls.push({path,options});return request(path,options);},
  clearRecoveredSession:handle=>{cleared.push(handle);if(authenticated&&user?.handle===handle)authenticated=false;},
}});
const {renderRecoverAccount}=await import(new URL("../pages/recoverAccount.js",lib));
const {mountRecoveryIssuer}=await import(new URL("recoveryIssuer.js",lib));
const {recoveryHref,recoverySignInHref}=await import(new URL("recoveryNavigation.js",lib));
class Node {
  constructor(){this.value="";this.checked=false;this.hidden=false;this.disabled=false;this.textContent="";this.html="";this.isConnected=true;this.events=new Map();this.attrs=new Map();this.nodes=new Map();this.classList={add(){}};this.selected=0;}
  set innerHTML(value){this.html=value;} get innerHTML(){return this.html;}
  setAttribute(name,value){this.attrs.set(name,value);}
  addEventListener(name,callback){this.events.set(name,[...this.events.get(name)||[],callback]);}
  async fire(name){for(const callback of this.events.get(name)||[])await callback({preventDefault(){},currentTarget:this,target:this});}
  focus(){document.activeElement=this;} select(){this.selected++;}
  querySelector(selector){if(!this.nodes.has(selector))this.nodes.set(selector,new Node());return this.nodes.get(selector);}
}
class Form extends Node{constructor(){super();this.elements=Object.fromEntries(["handle","code","newPassword","confirmation"].map(name=>[name,new Node()]));}}
class Outlet extends Node{
  set innerHTML(value){if(this.page)this.page.isConnected=false;this.html=value;this.page=new Node();this.form=new Form();this.nodes=new Map();this.page.nodes.set("[data-recovery-form]",this.form);}
  get innerHTML(){return this.html;}
  querySelector(selector){if(selector==="[data-account-recovery]")return this.page;if(selector==='[name="handle"]')return this.form.elements.handle;return super.querySelector(selector);}
}
const field=name=>outlet.form.elements[name], publicNode=name=>outlet.form.querySelector(`[data-recovery-${name}]`), node=(panel,name)=>panel.querySelector(`[data-recovery-${name}]`);
function fill(){field("handle").value=" @FictionalPlayer ";field("code").value=CODE;field("newPassword").value=field("confirmation").value="fictional new password";}
function render(){outlet=new Outlet();const cleanup=renderRecoverAccount(outlet);if(cleanup)cleanups.push(cleanup);return outlet;}
function issuer(){const panel=new Node();cleanups.push(mountRecoveryIssuer(panel,()=>authenticated));return panel;}
const settle=async()=>{for(let i=0;i<16;i++)await Promise.resolve();};
beforeEach(()=>{
  authenticated=false;user={id:"fictional-staff",handle:"fictionalstaff",personalProfile:true};calls=[];cleared=[];cleanups=[];clipboard=[];events=new Map();
  request=async path=>path.endsWith("/reset")?{ok:true,passwordReset:true,signInRequired:true}:{ok:true,code:CODE,recovery:{id:"fictional-recovery",handle:"fictionalplayer",createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+20*60000).toISOString()}};
  globalThis.window={location:{pathname:"/recover-account",search:"?fixture="+(++fixture)},addEventListener(name,callback){if(!events.has(name))events.set(name,new Set());events.get(name).add(callback);},removeEventListener(name,callback){events.get(name)?.delete(callback);}};
  globalThis.document={activeElement:null};
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:async value=>clipboard.push(value)}}});
  globalThis.localStorage=globalThis.sessionStorage={getItem(){throw Error("No recovery secrets in browser storage");},setItem(){throw Error("No recovery secrets in browser storage");}};
  mock.timers.enable({apis:["setTimeout","Date"],now:new Date("2026-12-08T12:00:00Z")});render();
});
afterEach(()=>{cleanups.forEach(cleanup=>cleanup());mock.timers.reset();});

test("member form has short host/code guidance and only safe sign-in continuation",()=>{
  assert.match(outlet.innerHTML,/host or verified staff.*code expires in 20 minutes/);
  assert.match(outlet.innerHTML,/autocomplete="new-password" minlength="12" maxlength="128"/);assert.match(outlet.innerHTML,/name="code"[^>]*autocomplete="off"/);
  assert.equal(recoveryHref("?next=conversation&post=p2&reply=c7&from=u_coach&tab=replies&code=SECRET"),"/recover-account?next=conversation&post=p2&reply=c7&from=u_coach&tab=replies");
  assert.equal(recoverySignInHref("?next=appeals"),"/sign-in?next=appeals&account=personal");
  assert.equal(recoveryHref("?next=appeals&case=ap_focused&code=SECRET"),"/recover-account?next=appeals&case=ap_focused");
  assert.equal(recoverySignInHref("?next=submissions&case=sub_focused"),"/sign-in?next=submissions&case=sub_focused&account=personal");
  assert.equal(recoveryHref("?next=https://fictional.invalid&code=SECRET&password=SECRET"),"/recover-account");
  assert.equal(recoveryHref("?next=conversation&post=//fictional.invalid"),"/recover-account");
  assert.equal(recoveryHref("?next=delete-account&reference=PRIVATE&case=unrelated"),"/recover-account?next=delete-account");
  assert.equal(recoverySignInHref("?next=delete-account&reference=PRIVATE"),"/sign-in?next=delete-account&account=personal");
});
test("local handle/code/password/confirmation corrections focus the right field without a request",async()=>{
  await outlet.form.fire("submit");assert.equal(document.activeElement,field("handle"));
  fill();field("code").value="incomplete";await outlet.form.fire("submit");assert.equal(document.activeElement,field("code"));
  fill();field("newPassword").value="short";await outlet.form.fire("submit");assert.equal(document.activeElement,field("newPassword"));
  fill();field("confirmation").value="different fictional password";await outlet.form.fire("submit");assert.equal(document.activeElement,field("confirmation"));
  assert.equal(calls.length,0);assert.equal(field("confirmation").attrs.get("aria-invalid"),"true");await field("confirmation").fire("input");assert.equal(publicNode("error").hidden,true);
});
test("confirmed reset uses exact protected-form contract and clears secrets before success",async()=>{
  window.location.search="?next=conversation&post=p2&reply=c7&tab=replies";render();fill();const fields=outlet.form.elements;
  await outlet.form.fire("submit");assert.equal(calls[0].path,"/api/account-recovery/reset");assert.equal(calls[0].options.headers["X-K1ND-Recovery-Form"],"account-recovery");
  assert.deepEqual(JSON.parse(calls[0].options.body),{handle:"fictionalplayer",code:CODE,newPassword:"fictional new password"});
  assert.match(outlet.innerHTML,/Password reset/);assert.match(outlet.innerHTML,/next=conversation&amp;post=p2&amp;reply=c7&amp;tab=replies&amp;account=personal/);
  assert.equal(fields.code.value,"");assert.equal(fields.newPassword.value,"");assert.equal(fields.confirmation.value,"");assert.deepEqual(cleared,["fictionalplayer"]);
  assert.equal(document.activeElement,outlet.querySelector("[data-recovery-success]"));assert.doesNotMatch(outlet.innerHTML,new RegExp(CODE));
});
test("invalid-code and ambiguous interruption errors stay durable and give different recovery guidance",async()=>{
  fill();request=async()=>{throw Object.assign(Error("Generic invalid fixture"),{status:400,code:"recovery_invalid"});};
  await outlet.form.fire("submit");mock.timers.tick(6000);assert.match(publicNode("error").textContent,/code could not be used.*exact handle/);assert.doesNotMatch(publicNode("error").textContent,/Try signing in/);
  assert.equal(field("code").value,CODE);assert.equal(field("newPassword").value,"fictional new password");
  request=async()=>{throw Error("Fictional response lost");};await outlet.form.fire("submit");
  assert.match(publicNode("error").textContent,/connection or service was interrupted.*Try signing in with the new password first/);assert.equal(document.activeElement,publicNode("error"));
});
test("429 wait blocks immediate retries until retryAfter without clearing its explanation on input",async()=>{
  fill();request=async()=>{throw Object.assign(Error("Rate limited fixture"),{status:429,code:"recovery_rate_limited",retryAfter:900});};
  await outlet.form.fire("submit");assert.match(publicNode("error").textContent,/Wait 15 minutes before trying again/);assert.equal(publicNode("submit").disabled,true);
  await outlet.form.fire("submit");assert.equal(calls.length,1);await field("code").fire("input");assert.equal(publicNode("error").hidden,false);
  mock.timers.tick(900000);assert.equal(publicNode("submit").disabled,false);assert.equal(publicNode("error").hidden,true);assert.match(publicNode("status").textContent,/try again now/);
});
test("navigation clears transient secrets and discards late reset response/focus",async()=>{
  fill();let finish;request=()=>new Promise(resolve=>{finish=resolve;});const fields=outlet.form.elements,pending=outlet.form.fire("submit");await settle();await outlet.form.fire("submit");assert.equal(calls.length,1);
  events.get("k1nd:navigate").forEach(listener=>listener());const newFocus={};document.activeElement=newFocus;finish({ok:true,passwordReset:true,signInRequired:true});await pending;
  assert.equal(fields.code.value,"");assert.equal(fields.newPassword.value,"");assert.equal(fields.confirmation.value,"");assert.equal(document.activeElement,newFocus);assert.equal(cleared.length,0);
});
test("recovering another handle preserves the independent signed-in profile",async()=>{
  authenticated=true;fill();await outlet.form.fire("submit");assert.equal(authenticated,true);assert.match(outlet.innerHTML,/Your other signed-in profile stays active/);
});
test("issuer requires recipient verification and keeps the one-time code only in its current field",async()=>{
  authenticated=true;const panel=issuer();node(panel,"issue-handle").value=" @FictionalPlayer ";await node(panel,"issue-form").fire("submit");assert.equal(calls.length,0);assert.match(node(panel,"issue-error").textContent,/Verify that this person owns/);
  node(panel,"issue-verified").checked=true;await node(panel,"issue-form").fire("submit");assert.equal(calls[0].path,"/api/account-recovery/issue");assert.deepEqual(JSON.parse(calls[0].options.body),{handle:"fictionalplayer",verified:true});
  assert.equal(node(panel,"issued-code").value,CODE);assert.equal(node(panel,"issued-section").hidden,false);assert.doesNotMatch(panel.innerHTML,new RegExp(CODE));
  await node(panel,"issued-copy").fire("click");assert.deepEqual(clipboard,[CODE]);await node(panel,"issue-handle").fire("input");assert.equal(node(panel,"issued-code").value,"");assert.equal(node(panel,"issue-verified").checked,false);
});
test("issuer manual copying, hide and expiry release codes without browser persistence",async()=>{
  authenticated=true;const panel=issuer();node(panel,"issue-handle").value="fictionalplayer";node(panel,"issue-verified").checked=true;await node(panel,"issue-form").fire("submit");
  navigator.clipboard.writeText=async()=>{throw Error("Clipboard unavailable");};await node(panel,"issued-copy").fire("click");assert.match(node(panel,"issued-status").textContent,/copy the code manually/);
  await node(panel,"issued-hide").fire("click");assert.equal(node(panel,"issued-code").value,"");assert.equal(node(panel,"issued-section").hidden,true);
  node(panel,"issue-verified").checked=true;await node(panel,"issue-form").fire("submit");mock.timers.tick(20*60000+1);assert.equal(node(panel,"issued-code").value,"");assert.equal(node(panel,"issue-verified").checked,false);assert.match(node(panel,"issue-status").textContent,/expired/);
});
test("denied issuer, late response after leaving and malformed receipts never reveal a stale secret",async()=>{
  const denied=issuer();assert.match(denied.innerHTML,/only to authorized/);assert.equal(calls.length,0);authenticated=true;const panel=issuer();node(panel,"issue-handle").value="fictionalplayer";node(panel,"issue-verified").checked=true;
  let finish;request=()=>new Promise(resolve=>{finish=resolve;});const pending=node(panel,"issue-form").fire("submit");await settle();await node(panel,"issue-form").fire("submit");assert.equal(calls.length,1);
  events.get("k1nd:navigate").forEach(listener=>listener());finish({ok:true,code:CODE,recovery:{id:"fixture",handle:"fictionalplayer",expiresAt:new Date(Date.now()+600000).toISOString()}});await pending;assert.equal(node(panel,"issued-code").value,"");
  const fresh=issuer();node(fresh,"issue-handle").value="fictionalplayer";node(fresh,"issue-verified").checked=true;request=async()=>({ok:true,code:CODE,recovery:{id:"fixture",handle:"wrongprofile",expiresAt:new Date(Date.now()+600000).toISOString()}});
  await node(fresh,"issue-form").fire("submit");mock.timers.tick(6000);assert.equal(node(fresh,"issued-code").value,"");assert.equal(node(fresh,"issue-error").hidden,false);
});
