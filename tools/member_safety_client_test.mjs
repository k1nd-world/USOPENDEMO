import assert from "node:assert/strict";
import {beforeEach,mock,test} from "node:test";
let request, storage, blocked;
mock.module(new URL('../assets/js/serverPlatform.js?v=4.24.1.brand1',import.meta.url),{exports:{serverRequest:(...args) => request(...args)}});
const api = await import('../assets/js/lib/memberSafety.js');
beforeEach(() => {
  storage = new Map(); blocked = false;
  globalThis.localStorage = {getItem:key => storage.get(key) || null,setItem:(key,value) => {if(blocked) throw Error('Storage blocked'); storage.set(key,value);}};
  api.clearMemberSafetyCache();
  request = async () => ({ok:true});
});
const report = {id:'report_real',reporterId:'fictional-a',source:'server',targetType:'post',targetId:'fictional-post',reason:'Personal abuse',status:'open'};
const attempt = {id:'ap_fictional',userId:'fictional-a',receiptId:'rcpt_owned',statement:'Please reconsider this sporting context.',createdAt:'2026-12-07T12:00:00Z'};

test('only server-confirmed own reports enter cache, and switching owners removes old cache',() => {
  api.replaceMemberReportCache('fictional-a',[{...report,source:'device-local'},{...report,reporterId:'fictional-b'}]);
  assert.equal(api.getCachedMemberReport('fictional-a','post','fictional-post'),null);
  api.cacheMemberReport('fictional-a',report);
  assert.equal(api.getCachedMemberReport('fictional-a','post','fictional-post'),report);
  assert.equal(api.getCachedMemberReport('fictional-b','post','fictional-post'),null);
  api.replaceMemberReportCache('fictional-b',[]);
  assert.equal(api.getCachedMemberReport('fictional-a','post','fictional-post'),null);
});

test('a durable response is verified before reported state, including duplicate canonical reason',async () => {
  let sent;
  request = async (...args) => {sent=args;return {ok:true,durable:true,report,alreadyReported:true};};
  const result = await api.sendMemberReport('fictional-a',{targetType:'post',targetId:'fictional-post',reason:'Spam or off-topic'});
  assert.equal(result.report.reason,'Personal abuse');
  assert.equal(sent[0],'/api/reports');
  assert.equal(JSON.parse(sent[1].body).reason,'Spam or off-topic');
  assert.equal(api.getCachedMemberReport('fictional-a','post','fictional-post'),report);
  api.clearMemberSafetyCache();
  for (const value of [{ok:true,report},{ok:true,durable:true,report:{...report,reporterId:'fictional-b'}}]) {
    request=async()=>value;
    await assert.rejects(api.sendMemberReport('fictional-a',{}),/did not confirm/);
    assert.equal(api.getCachedMemberReport('fictional-a','post','fictional-post'),null);
  }
});

test('undelivered appeal identities survive reload independently by owner without confirmed history',async () => {
  assert.equal(api.keepPendingMemberAppeal('fictional-a',attempt),true);
  assert.equal(api.keepPendingMemberAppeal('fictional-a',{...attempt,id:'ap_next',receiptId:'rcpt_next'}),true);
  assert.equal(api.pendingMemberAppeals('fictional-a').length,2);
  assert.equal(api.pendingMemberAppeals('fictional-b').length,0);
  const reloaded=await import('../assets/js/lib/memberSafety.js?reload-fixture');
  assert.equal(reloaded.pendingMemberAppeals('fictional-a')[0].id,'ap_fictional');
  assert.equal(reloaded.pendingMemberAppeals('fictional-b').length,0);
  assert.equal(reloaded.forgetPendingMemberAppeal('fictional-a','ap_fictional'),true);
  api.clearMemberSafetyCache();
  assert.deepEqual(api.pendingMemberAppeals('fictional-a').map(row=>row.id),['ap_next']);
});

test('blocked storage is detectable and keeps the retry identity in this tab',() => {
  blocked=true;
  assert.equal(api.keepPendingMemberAppeal('fictional-a',attempt),false);
  assert.equal(api.pendingMemberAppeals('fictional-a')[0].statement,attempt.statement);
  assert.equal(api.forgetPendingMemberAppeal('fictional-a',attempt.id),false);
  assert.equal(api.pendingMemberAppeals('fictional-a').length,0);
  assert.equal(api.keepPendingMemberAppeal('fictional-b',attempt),false);
  assert.equal(api.keepPendingMemberAppeal('fictional-a',{...attempt,receiptId:null}),false);
});
