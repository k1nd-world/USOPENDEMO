// node --experimental-test-module-mocks --test tools/conversation_share_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let controls, announcement, copied, dialogs, toasts, selected, note, coarse;
let location, browser;
const domain = "https://fictional.invalid";
const shareModule = new URL("../assets/js/lib/", import.meta.url);
mock.module(new URL("modal.js", shareModule), { exports:{ openModal:config => dialogs.push(config) } });
mock.module(new URL("ui.js", shareModule), { exports:{ toast:message => toasts.push(message) } });
const { conversationShareButton, shareConversation } = await import(new URL("conversationShare.js", shareModule));

function control(shareMode, shareReply, shareKind) {
  const dataset = { shareMode, sharePost:"post.12-3", shareKind };
  if (shareReply !== undefined) dataset.shareReply = shareReply;
  const button = { dataset };
  controls.push(button);
  return button;
}

beforeEach(() => {
  controls=[]; copied=[]; dialogs=[]; toasts=[]; selected=[]; coarse=false;
  announcement={ textContent:"" }; note={ textContent:"" };
  location={ origin:domain, href:`${domain}/user/sample?tab=replies&from=staff&invitation=fictional#activity` };
  browser={ clipboard:{ writeText:async url => copied.push(url) } };
  const input={ focus:options => selected.push(options), select:() => selected.push("selected") };
  Object.defineProperty(globalThis,"navigator", {value:browser, configurable:true});
  globalThis.window={ location, matchMedia:query => ({ matches:coarse && query === "(pointer: coarse)" }) };
  globalThis.document={
    querySelector:() => announcement,
    querySelectorAll:() => controls,
    getElementById:() => input,
  };
});

test("desktop and touch browsers without Web Share expose Copy link, with exact accessible action labels", () => {
  assert.match(conversationShareButton("p"),/data-share-mode="copy" aria-label="Copy link to post"/);
  coarse=true;
  assert.match(conversationShareButton("p","c","comment"),/data-share-mode="copy" aria-label="Copy link to comment"/);
  browser.share=async () => {};
  assert.match(conversationShareButton("p","r"),/data-share-mode="native" aria-label="Share reply"/);
  coarse=false;
  assert.match(conversationShareButton("p"),/data-share-mode="copy" aria-label="Copy link to post"/);
  assert.equal(conversationShareButton("p","bad&value"),"");
});

test("copies only the root post and exact reply id, with no source page or fragment in the URL", async () => {
  await shareConversation(control("copy", "reply_45"));
  await shareConversation(control("copy"));
  assert.deepEqual(copied,[`${domain}/feed?post=post.12-3&reply=reply_45`,`${domain}/feed?post=post.12-3`]);
  assert.equal(announcement.textContent,"Link copied.");
  assert.deepEqual(toasts,["Link copied.","Link copied."]);
  assert.equal(dialogs.length,0);
});

test("touch uses only the native share sheet and cancellation does not open a dialog or copy", async () => {
  const choices=[];
  browser.share=async data => { choices.push(data); throw new DOMException("Cancelled","AbortError"); };
  const button=control("native","r");
  await shareConversation(button);
  assert.deepEqual(choices,[{url:`${domain}/feed?post=post.12-3&reply=r`}]);
  assert.equal(copied.length,0);
  assert.equal(toasts.length,0);
  assert.equal(dialogs.length,0);
  assert.equal(button.dataset.shareBusy,undefined);
});

test("a touch browser whose native chooser cannot share this URL copies it directly", async () => {
  browser.canShare=() => false;
  browser.share=async () => { assert.fail("The share sheet cannot accept this URL"); };
  await shareConversation(control("native","r"));
  assert.deepEqual(copied,[`${domain}/feed?post=post.12-3&reply=r`]);
  assert.equal(announcement.textContent,"Link copied.");
  assert.equal(dialogs.length,0);
});

test("blocked clipboard presents a selected read-only link and can restore focus after a redraw", async () => {
  browser.clipboard.writeText=async () => { throw new DOMException("Denied","NotAllowedError"); };
  const original=control("copy","reply_45","comment");
  await shareConversation(original);
  const [dialog]=dialogs;
  assert.equal(dialog.title,"Link to comment");
  assert.match(dialog.bodyHtml,/readonly value="https:\/\/fictional\.invalid\/feed\?post=post\.12-3&amp;reply=reply_45"/);
  assert.match(dialog.bodyHtml,/Select and copy the link manually/);
  assert.deepEqual(selected,[{preventScroll:true},"selected"]);
  assert.equal(toasts.length,0);
  controls=[];
  const replacement=control("copy","reply_45","comment");
  assert.equal(dialog.returnFocus(),replacement);
  location.href=`${domain}/feed`;
  assert.equal(dialog.returnFocus(),false);
});

test("a blocked share API offers fresh Copy link activation and a selectable manual fallback", async () => {
  browser.share=async () => { throw new DOMException("Denied","NotAllowedError"); };
  await shareConversation(control("native","r"));
  const [dialog]=dialogs;
  assert.equal(dialog.title,"Link to reply");
  assert.equal(copied.length,0);
  assert.equal(dialog.buttons[0].label,"Copy link");
  assert.equal(await dialog.buttons[0].onClick(),true);
  assert.deepEqual(copied,[`${domain}/feed?post=post.12-3&reply=r`]);
  assert.equal(announcement.textContent,"Link copied.");
  browser.clipboard.writeText=async () => { throw new Error("Clipboard unavailable"); };
  const manualInput={ focus:options => selected.push(options), select:() => selected.push("selected") };
  assert.equal(await dialog.buttons[0].onClick({closest:() => ({querySelector:selector => selector === "[data-share-copy-note]" ? note : manualInput})}),false);
  assert.match(note.textContent,/Select and copy the link manually/);
  assert.deepEqual(selected,[{preventScroll:true},"selected"]);
});

test("a late failure after navigation cannot open a dialog on another page", async () => {
  let rejectCopy;
  browser.clipboard.writeText=() => new Promise((_,reject) => { rejectCopy=reject; });
  const active=control("copy");
  const pending=shareConversation(active);
  location.href=`${domain}/arena`;
  rejectCopy(new DOMException("Denied","NotAllowedError"));
  await pending;
  assert.equal(dialogs.length,0);
  assert.equal(toasts.length,0);
});
