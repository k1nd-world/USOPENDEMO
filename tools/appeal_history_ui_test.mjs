import assert from 'node:assert/strict';
import {beforeEach,mock,test} from 'node:test';
let user, authenticated, history, load, send, pending, calls, persisted;
const decision={id:'server_rcpt_ui',receiptId:'rcpt_ui',userId:'fictional-a',contentType:'comment',eventType:'block',category:'personal_contact',createdAt:'2026-12-07T12:00:00Z'};
mock.module(new URL('../assets/js/store.js?v=4.24.1.brand1',import.meta.url),{exports:{useCurrentUser:()=>user,isServerAuthenticated:()=>authenticated,getState:()=>({appeals:[{id:'ap1',userId:'fictional-a',receiptId:null,status:'pending',statement:'Seeded fixture must not appear.'}]})}});
mock.module(new URL('../assets/js/serverEvidence.js?v=4.24.1.brand1',import.meta.url),{exports:{persistAppealOnServer:payload=>{calls.push(payload);return send(payload);}}});
mock.module(new URL('../assets/js/lib/memberSafety.js',import.meta.url),{exports:{
  getMemberAppeals:()=>load(),pendingMemberAppeals:owner=>pending.filter(item=>item.userId===owner),
  keepPendingMemberAppeal:(owner,item)=>{pending=pending.filter(row=>row.id!==item.id);pending.push(item);return persisted;},
  forgetPendingMemberAppeal:(owner,id)=>{pending=pending.filter(item=>item.userId!==owner||item.id!==id);return true;},
}});
const {renderAppeals}=await import('../assets/js/pages/appeals.js');
class Outlet {
  isConnected=true;
  set innerHTML(html) {
    this.html=html;
    const listen=()=>({listeners:{},isConnected:true,addEventListener(type,fn){this.listeners[type]=fn;},focus(){this.focused=true;if(globalThis.document)document.activeElement=this;},scrollIntoView(){this.scrolled=true;}});
    this.error={hidden:true,textContent:''};this.button={disabled:false,isConnected:false};
    this.form=html.includes('data-appeal-form')?{...listen(),values:{eventId:decision.id,statement:'Please reconsider this private quotation 🐒 in its sporting context.'},querySelector:selector=>selector.includes('error')?this.error:this.button}:null;
    this.refresh=listen();this.context={innerHTML:''};this.select=listen();
    this.retries=[...html.matchAll(/data-retry-appeal="([^"]+)"/g)].map(match=>({...listen(),dataset:{retryAppeal:match[1]},isConnected:false,disabled:false}));
    this.articles=[...html.matchAll(/data-appeal-id="([^"]+)"/g)].map(match=>({...listen(),dataset:{appealId:match[1]}}));
  }
  get innerHTML(){return this.html;}
  querySelector(selector){if(selector==='[data-appeal-form]')return this.form;if(selector.includes('refresh'))return this.refresh;if(selector.includes('context'))return this.context;if(selector.includes('eventId'))return this.select;if(selector.includes('error'))return this.error;return null;}
  querySelectorAll(selector){return selector==='[data-appeal-id]'?this.articles:selector==='[data-retry-appeal]'?this.retries:[];}
}
beforeEach(()=>{
  user={id:'fictional-a'};authenticated=true;pending=[];calls=[];persisted=true;
  globalThis.window={location:{pathname:'/appeals'}};
  globalThis.document={body:{},documentElement:{},activeElement:null};document.activeElement=document.body;
  globalThis.FormData=class{constructor(form){this.values=form.values;}get(key){return this.values[key];}};
  history={appeals:[],decisions:[decision]};load=async()=>history;
  send=async payload=>{assert.equal(pending[0].id,payload.appealId);history={...history,appeals:[{id:payload.appealId,receiptId:payload.receiptId,statement:payload.statement,status:'pending',durableStatus:'stored',createdAt:decision.createdAt}]};return {durable:true,appealId:payload.appealId};};
});
const submit=outlet=>{const form=outlet.form;return form.listeners.submit({preventDefault(){},currentTarget:form});};

test('eligible server decisions are shown without seeded local fixtures',async()=>{
  const outlet=new Outlet();await renderAppeals(outlet);
  assert.match(outlet.innerHTML,/Comment blocked|Comment Blocked/i);
  assert.match(outlet.innerHTML,/personal contact details/);
  assert.doesNotMatch(outlet.innerHTML,/Seeded fixture|ap1|originalText/);
});
test('statement and immutable identity are retained before delivery and confirmed history is focused',async()=>{
  const outlet=new Outlet();await renderAppeals(outlet);await submit(outlet);
  assert.equal(calls.length,1);assert.match(calls[0].appealId,/^ap_/);assert.match(calls[0].statement,/🐒/);
  assert.equal(calls[0].receiptId,decision.receiptId);assert.equal(pending.length,0);
  assert.match(outlet.innerHTML,/Awaiting review|Delivery confirmed/);assert.equal(outlet.articles[0].focused,true);
});
test('unconfirmed delivery keeps statement and retries exactly one saved identity',async()=>{
  send=async()=>{throw Error('Lost connection');};
  const outlet=new Outlet();await renderAppeals(outlet);await submit(outlet);
  assert.match(outlet.innerHTML,/Delivery is not confirmed/);assert.match(outlet.innerHTML,/private quotation 🐒/);
  assert.equal(outlet.retries.length,1);assert.equal(outlet.retries[0].disabled,false);
  const original=calls[0];send=async payload=>{history={...history,appeals:[{id:payload.appealId,receiptId:payload.receiptId,statement:payload.statement,status:'pending',durableStatus:'stored',createdAt:decision.createdAt}]};return {durable:true,appealId:payload.appealId};};
  await outlet.retries[0].listeners.click();assert.deepEqual(calls[1],original);assert.equal(pending.length,0);
});
test('response loss reconciles an existing server receipt instead of another staff case',async()=>{
  send=async payload=>{history={...history,appeals:[{id:'ap_other_device',receiptId:payload.receiptId,statement:payload.statement,status:'upheld',durableStatus:'stored',reason:'The original decision was confirmed after review.',createdAt:decision.createdAt}]};throw Error('Response lost');};
  const outlet=new Outlet();await renderAppeals(outlet);await submit(outlet);
  assert.equal(calls.length,1);assert.equal(pending.length,0);assert.match(outlet.innerHTML,/Decision upheld/);assert.doesNotMatch(outlet.innerHTML,/Delivery unconfirmed/);
});
test('storage failure is honest and account change cannot paint a late private response',async()=>{
  persisted=false;send=async()=>{throw Error('Offline');};
  const outlet=new Outlet();await renderAppeals(outlet);await submit(outlet);
  assert.match(outlet.innerHTML,/kept in this tab|could not save it for a reload/);
  let finish;load=()=>new Promise(resolve=>{finish=resolve;});
  const other=new Outlet();const loading=renderAppeals(other);user={id:'fictional-b'};finish(history);await loading;
  assert.doesNotMatch(other.innerHTML,/private quotation|personal contact details/);
});

test('notification case opens the exact confirmed appeal, with generic missing-case and guest continuation',async()=>{
  history.appeals=[{id:'ap_first',receiptId:'rcpt_first',statement:'Another private appeal.',status:'upheld',durableStatus:'stored',createdAt:decision.createdAt},{id:'ap_chosen',receiptId:'rcpt_chosen',statement:'Chosen private appeal.',status:'overturned',durableStatus:'stored',createdAt:decision.createdAt}];
  window.location.search='?case=ap_chosen';let outlet=new Outlet();await renderAppeals(outlet);
  assert.equal(document.activeElement.dataset.appealId,'ap_chosen');assert.equal(document.activeElement.scrolled,true);
  window.location.search='?case=ap_other_account';document.activeElement=document.body;outlet=new Outlet();await renderAppeals(outlet);
  assert.match(outlet.innerHTML,/This appeal is not available to this account/);assert.doesNotMatch(outlet.innerHTML,/data-appeal-id="ap_other_account"/);
  authenticated=false;outlet=new Outlet();await renderAppeals(outlet);assert.match(outlet.innerHTML,/next=appeals&amp;case=ap_other_account/);
});

test('a later keyboard focus choice is not stolen when the appeal case loads',async()=>{
  window.location.search='?case=ap_delayed';let finish;load=()=>new Promise(resolve=>{finish=resolve;});
  const outlet=new Outlet(),pendingRender=renderAppeals(outlet),chosen={isConnected:true,tagName:'TEXTAREA'};document.activeElement=chosen;
  finish({appeals:[{id:'ap_delayed',receiptId:'rcpt_delayed',statement:'A private appeal fixture.',status:'upheld',durableStatus:'stored',createdAt:decision.createdAt}],decisions:[]});await pendingRender;
  assert.equal(document.activeElement,chosen);assert.notEqual(outlet.articles[0].focused,true);
});
