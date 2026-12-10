// node --experimental-test-module-mocks --test tools/public_profile_follow_test.mjs
import assert from "node:assert/strict";
import {beforeEach,mock,test} from "node:test";
const pages=new URL("../assets/js/pages/",import.meta.url);
let viewer,profile,state,authenticated,following,muted,blocked,muteRevision,session,outlet,frames,calls,request,destination;
mock.module(new URL("../store.js?v=4.24.1.brand1",pages),{exports:{
  useCurrentUser:()=>viewer,isServerAuthenticated:()=>authenticated,getState:()=>state,
  getProfile:id=>state.profiles.find(person=>person.id===id),getProfileByHandle:handle=>state.profiles.find(person=>person.handle===handle),
  profilePath:person=>"/user/"+person.handle,isFollowing:()=>following,getFollowerCount:()=>following?3:2,getFollowingCount:()=>1,
  getFollowers:()=>[viewer],getFollowing:()=>[viewer],hasLiked:()=>false,getLikeCount:()=>0,
  commitSocialSnapshot:(social,_userId,notify=true)=>{
    if (social.kind==="mute") { muted=social.active; if (!notify) muteRevision++; }
    else following=social.active;
    if(notify)render();
  },
  hydrateServerPlatform:()=>render(),
  currentMuteRevision:()=>muteRevision,isProfileMuted:id=>authenticated&&muted&&id===profile.id,
  isProfileBlocked:id=>authenticated&&blocked&&id===profile.id,
  isProfileHidden:id=>authenticated&&(muted||blocked)&&id===profile.id,
}});
mock.module(new URL("../serverPlatform.js?v=4.24.1.brand1",pages),{exports:{
  getServerSession:()=>session,
  serverRequest:async path=>path==="/api/platform/bootstrap" ? {session,social:{muteRevision}} : {unread:0},
  updateSocialPreference:async(kind,targetId,active)=>{calls.push({kind,targetId,active});return request(kind,targetId,active);},
}});
mock.module(new URL("../lib/router.js",pages),{exports:{navigate:path=>{destination=path;setUrl(path);render();}}});
mock.module(new URL("../lib/publicExperience.js?v=4.24.1.brand1",pages),{exports:{isPublicExperience:()=>true}});
mock.module(new URL("../lib/conversationShare.js",pages),{exports:{conversationShareStatusHtml:"",conversationShareButton:()=>"",shareConversation(){}}});
mock.module(new URL("../lib/postPhoto.js",pages),{exports:{postPhotoHtml:()=>"",openPostPhoto(){}}});
const {renderPublicProfile}=await import(new URL("publicProfile.js",pages));
const {hideReportedLink,setSafetyVisibility}=await import(new URL("../lib/safetyVisibility.js",pages));
class Node{
  constructor(dataset={}){this.dataset=dataset;this.isConnected=true;this.attrs=new Map();this.hidden=true;this.textContent="";}
  setAttribute(name,value){this.attrs.set(name,value);}removeAttribute(name){this.attrs.delete(name);}
  focus(options){document.activeElement=this;this.lastFocus=options;}
  closest(selector){if(selector==="[data-follow-user]")return this.dataset.followUser?this:null;if(selector==="[data-mute-profile]")return this.dataset.muteProfile?this:null;if(selector==="[data-profile-tab]")return this.dataset.profileTab?this:null;if(selector===".post, .public-profile-header")return this.header;return null;}
}
class Root{
  constructor(html){this.html=html;this.isConnected=true;this.error=new Node();this.status=new Node();this.header={querySelector:()=>this.error};
    const id=html.match(/<button[^>]+data-follow-user="([^"]+)"/)?.[1];this.follow=id?new Node({followUser:id}):null;if(this.follow)this.follow.header=this.header;
    const muteId=html.match(/data-mute-profile="([^"]+)"/)?.[1];this.mute=muteId?new Node({muteProfile:muteId}):null;
    this.tabs=[...html.matchAll(/data-profile-tab="([^"]+)"/g)].map(match=>new Node({profileTab:match[1]}));}
  addEventListener(name,callback){if(name==="click")this.click=callback;}
  querySelector(){return this.error;}
  querySelectorAll(){return this.mute?[this.mute]:[];}
}
class Outlet{
  set innerHTML(html){if(this.root){this.root.isConnected=false;for(const node of [this.root.follow,this.root.mute].filter(Boolean)){node.isConnected=false;if(document.activeElement===node)document.activeElement=document.body;}}this.html=html;this.root=new Root(html);}
  get innerHTML(){return this.html;}querySelector(){return this.root;}contains(){return false;}
}
function setUrl(path){const url=new URL(path,"https://fictional.invalid");window.location={pathname:url.pathname,search:url.search,hash:url.hash,href:url.href};}
function render(){renderPublicProfile(outlet,{id:profile.id});}
function click(control){control.focus();outlet.root.click({target:control});}
const settle=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
const flush=()=>{const ready=frames;frames=[];ready.forEach(callback=>callback());};
beforeEach(()=>{
  viewer={id:"fictional-viewer",handle:"viewer",displayName:"Fictional Viewer",personalProfile:true};profile={id:"fictional-profile",handle:"fictionalplayer",displayName:"Fictional Player",bio:"A fictional tennis profile.",verificationStatus:"verified_adult",createdAt:"2026-12-01T12:00:00Z",avatarUrl:"/fictional.jpg"};
  state={profiles:[viewer,profile],posts:[{id:"p1",authorId:profile.id,content:"A fictional match observation.",sport:"tennis",createdAt:"2026-12-07T12:00:00Z"}],comments:[]};
  authenticated=true;session={authenticated,user:viewer};following=false;muted=false;blocked=false;muteRevision=0;frames=[];calls=[];destination=null;request=async(kind,_targetId,active)=>({social:{kind,active}});
  globalThis.window={addEventListener(){}};setUrl("/user/fictionalplayer?tab=posts");
  globalThis.document={body:{},documentElement:{},activeElement:null,getElementById:()=>null,
    querySelector:selector=>selector==="[data-mute-status]"?outlet.root.status:null,
    querySelectorAll:selector=>{const node=selector==="[data-mute-profile]"?outlet.root.mute:outlet.root.follow;return node?[node]:[];}};
  document.activeElement=document.body;
  globalThis.requestAnimationFrame=callback=>frames.push(callback);outlet=new Outlet();render();
});

test("identity h1 leads a single compact Follow on the same name row",()=>{
  const html=outlet.innerHTML,name=html.match(/<div class="public-profile-name-row">([\s\S]*?)<div class="public-profile-handle">/)?.[1];
  assert.ok(name);assert.match(name,/<h1>Fictional Player<\/h1>/);
  assert.match(html,/<div class="public-profile-handle"><span>@fictionalplayer<\/span><span class="seal"/);
  assert.ok(name.indexOf("<h1>")<name.indexOf("data-follow-user"));
  assert.match(name,/<button type="button" class="follow-action follow-action--profile"[^>]+aria-pressed="false"[^>]*>Follow<\/button>/);
  assert.doesNotMatch(name,/<(?:button|a)[^>]*class="[^"]*\bbtn\b/);assert.doesNotMatch(html,/public-profile-actions|lbl-following|lbl-unfollow/);
  assert.match(html,/<b data-follower-count>2<\/b> followers/);assert.match(html,/Profile sections/);
});
test("Following has one stable visible label and an explicit accessible Unfollow action",()=>{
  following=true;render();const html=outlet.innerHTML;
  assert.match(html,/class="follow-action follow-action--profile is-following"[^>]*data-follow-user="fictional-profile"[^>]*aria-pressed="true"[^>]*aria-label="Following Fictional Player\. Unfollow">Following<\/button>/);
  assert.doesNotMatch(html,/Following ✓|lbl-following|lbl-unfollow|>Unfollow<\/span>/);
});
test("guest compact Follow preserves exact profile/tab sign-in context without a mutation control",()=>{
  authenticated=false;setUrl("/user/fictionalplayer?tab=followers");render();const html=outlet.innerHTML;
  assert.match(html, /href="\/safety\?profile=fictionalplayer">[\s\S]*?<span>Report profile<\/span><\/a>/);
  assert.match(html,/<a class="follow-action follow-action--profile" data-link href="\/sign-in\?next=public-profile&amp;profile=fictionalplayer&amp;tab=followers" aria-label="Sign in to follow Fictional Player">Follow<\/a>/);
  assert.doesNotMatch(html,/data-follow-user|public-profile-actions/);assert.equal(calls.length,0);
});
test("own profile keeps one Manage link and no Follow while full names remain escaped and complete",()=>{
  viewer=profile;render();assert.match(outlet.innerHTML,/class="public-profile-actions"><a class="btn btn-ghost" data-link href="\/profile">Manage my profile/);assert.doesNotMatch(outlet.innerHTML,/follow-action|data-follow-user/);
  viewer=state.profiles[0];profile.displayName='A Very Long Fictional <Player> Name';render();assert.match(outlet.innerHTML,/<h1>A Very Long Fictional &lt;Player&gt; Name<\/h1>/);
});
test("eligible signed-in members can message and block another personal profile",()=>{
  profile.personalProfile=true;
  render();
  assert.match(outlet.innerHTML, /data-block-profile>[\s\S]*?<span>Block account<\/span>/);
  assert.match(outlet.innerHTML, /href="\/messages\?to=fictionalplayer" aria-label="Message Fictional Player"/);
  blocked=true;
  render();
  assert.match(outlet.innerHTML, /We couldn't find that user/);
  assert.doesNotMatch(outlet.innerHTML, /Fictional Player|data-block-profile|\/messages\?to=/);
  authenticated=false;
  render();
  assert.doesNotMatch(outlet.innerHTML, /data-block-profile|\/messages\?to=/);
});
test("the exact photo report belongs to another profile’s visible managed photo version",()=>{
  const version = "abe25600337f4a66845d65db49d6a83b";
  const path = "/api/profile/avatars/" + version + ".jpg";
  const report = new RegExp('href="/safety\\?avatar=' + version + '">[\\s\\S]*?<span>Report profile photo</span></a>');
  const person = viewer;
  setSafetyVisibility("fictional-avatar-reporter");
  profile.avatarUrl = path;
  authenticated = false;
  render();
  assert.match(outlet.innerHTML, report);
  assert.match(outlet.innerHTML, /Report profile<\/span><\/a>/);
  authenticated = true;
  viewer = profile;
  render();
  assert.doesNotMatch(outlet.innerHTML, report);
  viewer = person;
  hideReportedLink(path);
  render();
  assert.doesNotMatch(outlet.innerHTML, report);
  assert.doesNotMatch(outlet.innerHTML, new RegExp(version));
  for (const invalid of ["/assets/images/profile-avatar.svg", path + "?extra=1", path.replace("/avatars/", "/avatars/pending/")]) {
    profile.avatarUrl = invalid;
    render();
    assert.doesNotMatch(outlet.innerHTML, /Report profile photo/);
  }
  setSafetyVisibility(null);
});
test("own published posts offer management only to their signed-in author",()=>{
  state.posts[0].publicationId="fictional-publication";
  render();assert.doesNotMatch(outlet.innerHTML,/data-action="post-actions"/);
  viewer=profile;render();assert.match(outlet.innerHTML,/data-action="post-actions" data-id="p1"/);
  authenticated=false;render();assert.doesNotMatch(outlet.innerHTML,/data-action="post-actions"/);
});
test("successful compact Follow keeps the logical control focused after remount and updates counts",async()=>{
  const original=outlet.root.follow;click(original);await settle();flush();
  assert.deepEqual(calls,[{kind:"follow",targetId:profile.id,active:true}]);assert.equal(following,true);assert.notEqual(outlet.root.follow,original);assert.equal(document.activeElement,outlet.root.follow);assert.deepEqual(outlet.root.follow.lastFocus,{preventScroll:true});
  assert.match(outlet.innerHTML,/>Following<\/button>/);assert.match(outlet.innerHTML,/<b data-follower-count>3<\/b> followers/);
});
test("failed Follow keeps state/focus with its inline error, and pending double-click sends once",async()=>{
  let finish;request=()=>new Promise((_resolve,reject)=>{finish=reject;});const original=outlet.root.follow;click(original);click(original);assert.equal(calls.length,1);
  finish(new Error("Fictional follow could not be saved."));await settle();flush();assert.equal(following,false);assert.equal(document.activeElement,original);assert.equal(outlet.root.error.hidden,false);assert.match(outlet.root.error.textContent,/could not be saved/);assert.equal(original.attrs.has("aria-busy"),false);
});
test("later focus wins and follower/tab routes retain their exact destination",async()=>{
  let finish;request=()=>new Promise(resolve=>{finish=resolve;});click(outlet.root.follow);const chosen=new Node();chosen.focus();finish({social:{active:true}});await settle();flush();assert.equal(document.activeElement,chosen);
  click(outlet.root.tabs.find(node=>node.dataset.profileTab==="followers"));assert.equal(destination,"/user/fictionalplayer?tab=followers");
  click(outlet.root.tabs.find(node=>node.dataset.profileTab==="replies"));assert.equal(destination,"/user/fictionalplayer?tab=replies");
});

test("public post conversation action keeps its exact accessible link with only icon/count visible",()=>{
  assert.match(outlet.innerHTML,/href="\/feed\?post=p1&amp;from=fictional-profile&amp;tab=posts" aria-label="View conversation, 0 comments">[\s\S]*?<span>0<\/span><\/a>/);
  assert.doesNotMatch(outlet.innerHTML,/<span>View conversation<\/span>/);
});

test("personal mute hides public-profile activity and announces both changes with keyboard focus",async()=>{
  assert.match(outlet.innerHTML,/aria-label="Mute profile for Fictional Player">Mute profile<\/button>/);
  click(outlet.root.mute);await settle();flush();
  assert.deepEqual(calls,[{kind:"mute",targetId:profile.id,active:true}]);
  assert.match(outlet.innerHTML,/You muted this profile/);
  assert.doesNotMatch(outlet.innerHTML,/A fictional match observation/);
  assert.equal(outlet.root.status.textContent,"Fictional Player muted.");
  assert.equal(document.activeElement,outlet.root.mute);
  click(outlet.root.mute);await settle();flush();
  assert.equal(calls[1].active,false);
  assert.match(outlet.innerHTML,/A fictional match observation/);
  assert.equal(outlet.root.status.textContent,"Fictional Player unmuted.");
  assert.equal(document.activeElement,outlet.root.mute);
});

test("profile mute is unavailable for guests, shared demo accounts and on your own profile",()=>{
  authenticated=false;render();assert.doesNotMatch(outlet.innerHTML,/data-mute-profile/);
  authenticated=true;viewer.personalProfile=false;render();assert.doesNotMatch(outlet.innerHTML,/data-mute-profile/);
  viewer.personalProfile=true;profile=viewer;render();assert.doesNotMatch(outlet.innerHTML,/data-mute-profile/);
});
