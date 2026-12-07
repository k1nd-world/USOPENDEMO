// node --test tools/feed_welcome_test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

let welcome, local, session, localWrites, sequence = 0;
const moduleUrl = new URL("../assets/js/lib/feedWelcome.js", import.meta.url);
function storage(values, write) {
  return {getItem:key => values.get(key) || null, setItem:(key,value) => {values.set(key,value); write?.();}};
}
async function freshPage() { return import(`${moduleUrl.href}?fixture=${++sequence}`); }
beforeEach(async () => {
  local=new Map(); session=new Map(); localWrites=0;
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:storage(local,()=>localWrites++)});
  Object.defineProperty(globalThis,"sessionStorage",{configurable:true,value:storage(session)});
  globalThis.document={activeElement:{}};
  welcome=await freshPage();
});

function fixture({posts=true,emptyAction=false}={}) {
  const button={listeners:[],addEventListener(type,listener){assert.equal(type,"click");this.listeners.push(listener);},click(){this.listeners.forEach(listener=>listener());}};
  const link={};
  const next={focus(options){this.focusOptions=options;document.activeElement=this;}};
  const section={removed:false,querySelector:selector=>selector==="[data-feed-welcome-dismiss]" ? button : null,
    contains:node=>node===button || node===link,remove(){this.removed=true;}};
  const root={querySelector:selector=>({
    "[data-feed-welcome]":section,
    ".feed .post a[href]":posts ? next : null,
    ".feed a[href]":emptyAction ? next : null,
    '.feed-filter-btn[aria-pressed="true"]':next,
  }[selector] || null)};
  return {root,button,link,next,section};
}

test("new guests receive brief and accurate browsing, checks and invitation guidance", () => {
  const html=welcome.feedWelcomeHtml();
  assert.match(html,/Welcome to K1ND.WORLD/);
  assert.match(html,/Browse sports conversations as a guest/);
  assert.match(html,/Posts and comments are checked before they appear/);
  assert.match(html,/Create a profile with your host’s invitation to follow people and like posts/);
  assert.match(html,/Only eligible preview accounts can post or comment/);
  assert.match(html,/data-link href="\/profile">Use a profile invitation/);
  assert.match(html,/aria-label="Dismiss welcome">Dismiss/);
  assert.equal(localWrites,0,"rendering does not implicitly dismiss the welcome");
});

test("signed-in accounts and exact conversation visits are not interrupted", () => {
  assert.equal(welcome.feedWelcomeHtml({signedIn:true}),"");
  assert.equal(welcome.feedWelcomeHtml({readingConversation:true}),"");
  assert.equal(localWrites,0);
});

test("explicit dismissal is remembered across page loads in this browser", async () => {
  const view=fixture(); welcome.attachFeedWelcome(view.root);
  document.activeElement=view.button; view.button.click();
  assert.equal(view.section.removed,true); assert.equal(localWrites,1);
  assert.equal(welcome.feedWelcomeHtml(),"");
  const afterReload=await freshPage();
  assert.equal(afterReload.feedWelcomeHtml(),"");
  assert.deepEqual(view.next.focusOptions,{preventScroll:true});
});

test("dismissal keeps keyboard focus logical without stealing another focus choice", () => {
  const view=fixture({posts:false}); welcome.attachFeedWelcome(view.root);
  const elsewhere={}; document.activeElement=elsewhere; view.button.click();
  assert.equal(document.activeElement,elsewhere);
  const second=fixture({posts:false,emptyAction:true}); welcome.attachFeedWelcome(second.root);
  document.activeElement=second.button; second.button.click();
  assert.equal(document.activeElement,second.next);
});

test("blocked preference storage still allows dismissal throughout the current page", () => {
  for (const name of ["localStorage","sessionStorage"]) Object.defineProperty(globalThis,name,{configurable:true,get(){throw new Error("Preference storage unavailable");}});
  assert.notEqual(welcome.feedWelcomeHtml(),"");
  const view=fixture(); welcome.attachFeedWelcome(view.root); view.button.click();
  assert.equal(view.section.removed,true); assert.equal(welcome.feedWelcomeHtml(),"");
});

test("attaching twice adds no duplicate dismissal handler or preference write", () => {
  const view=fixture(); welcome.attachFeedWelcome(view.root); welcome.attachFeedWelcome(view.root);
  assert.equal(view.button.listeners.length,1);
  view.button.click(); assert.equal(localWrites,1);
});
