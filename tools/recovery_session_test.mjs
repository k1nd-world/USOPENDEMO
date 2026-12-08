// node --experimental-test-module-mocks --test tools/recovery_session_test.mjs
import assert from "node:assert/strict";
import {beforeEach,mock,test} from "node:test";
const js=new URL("../assets/js/",import.meta.url);
let actor,identities,safetyClears,ownerUpdates,fetchCalls,payload;
mock.module(new URL("store.js?v=4.24.1.brand1",js),{exports:{
  commitSocialSnapshot(){},getLegacySocialPreferences:()=>({likedPostIds:[],followedProfileIds:[]}),hydrateServerIdentity:user=>{identities.push(user);actor=user;},hydrateServerPlatform(){},getProfile:()=>actor,useCurrentUser:()=>actor,
}});
mock.module(new URL("lib/memberSafety.js",js),{exports:{clearMemberSafetyCache:()=>safetyClears++,replaceMemberReportCache(){}}});
mock.module(new URL("lib/staffAccess.js",js),{exports:{setStaffAccessConfig(){}}});
mock.module(new URL("lib/ownerAccess.js",js),{exports:{setOwnerAccess:(...args)=>ownerUpdates.push(args)}});
const {bootstrapServerPlatform,clearRecoveredSession,getServerSession,serverRequest}=await import(new URL("serverPlatform.js",js));
beforeEach(async()=>{
  identities=[];safetyClears=0;ownerUpdates=[];fetchCalls=[];payload={ok:true,session:{authenticated:true,user:{id:"fictional-current",handle:"fictionalplayer",personalProfile:true},csrfToken:"fixture-csrf"}};
  globalThis.fetch=async(path,options)=>{fetchCalls.push({path,options});return{ok:true,status:200,json:async()=>payload};};await bootstrapServerPlatform();identities=[];ownerUpdates=[];fetchCalls=[];
});
test("matching recovered personal handle clears normal cached identity without a logout request",()=>{
  assert.equal(clearRecoveredSession(" @FictionalPlayer "),true);assert.equal(getServerSession().authenticated,false);assert.equal(getServerSession().csrfToken,null);assert.deepEqual(identities,[null]);assert.equal(safetyClears,1);assert.deepEqual(ownerUpdates,[[null,null]]);assert.equal(fetchCalls.length,0);
});
test("different profile, staff identity and mismatched current actor are never force signed out",async()=>{
  assert.equal(clearRecoveredSession("anotherplayer"),false);assert.equal(getServerSession().authenticated,true);assert.equal(safetyClears,0);actor={id:"different-current",handle:"fictionalplayer",personalProfile:true};assert.equal(clearRecoveredSession("fictionalplayer"),false);
  payload={ok:true,session:{authenticated:true,user:{id:"fictional-staff",handle:"staffplayer",personalProfile:false},csrfToken:"fixture-csrf"}};await bootstrapServerPlatform();assert.equal(clearRecoveredSession("staffplayer"),false);assert.equal(getServerSession().authenticated,true);
});
test("server errors expose non-secret status and retry timing for recovery guidance",async()=>{
  globalThis.fetch=async()=>({ok:false,status:429,json:async()=>({ok:false,error:"Wait before trying again.",code:"recovery_rate_limited",retryAfter:900})});
  await assert.rejects(serverRequest("/api/account-recovery/reset",{method:"POST",body:"{}"}),error=>error.status===429&&error.code==="recovery_rate_limited"&&error.retryAfter===900);
});
