import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const author = {id:"fictional-author"};
const post = {
  id:"fictional-post", authorId:author.id, publicationId:"fictional-publication", revision:0,
  content:"<Fictional caption>", imageUrl:"/fictional.jpg", imageAlt:"An empty tennis court.",
};
let viewer, state, location, handlers, trigger, status, dialogs, requests, toasts, snapshots, request, destination;
const stub = (path, exports) => mock.module(new URL(path, lib), {exports});
stub("../store.js?v=4.24.1.brand1", {
  useCurrentUser:() => viewer, isServerAuthenticated:() => !!viewer, getState:() => state,
  hydrateServerPlatform:data => Object.assign(state, data), commitSocialSnapshot:(...args) => snapshots.push(args),
});
stub("../serverPlatform.js?v=4.24.1.brand1", {
  serverRequest:(path, options) => {
    const body = JSON.parse(options.body);
    requests.push({path, body});
    return request(path, body);
  },
});
stub("./ui.js", {toast:message => toasts.push(message)});
stub("./router.js", {navigate:path => {
  destination = path;
  location.href = new URL(path, location.href).href;
  for (const handler of [...handlers]) handler();
}});
stub("./modal.js", {openModal:options => {
  dialogs.at(-1)?.close();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.onClose();
  };
  dialogs.push({...options, close});
  return close;
}});
const {openPostActions, postActionsButton} = await import(new URL("postActions.js", lib));

function action(label) { return dialogs.at(-1).buttons.find(button => button.label === label); }

function fields({caption = "<Fictional caption>", description = "An empty tennis court."} = {}) {
  const textInput = {value:caption, focus:() => {}, disabled:false};
  const descriptionInput = {value:description, disabled:false};
  const alert = {hidden:true, textContent:""};
  const nodes = new Map([
    ["[data-post-edit-caption]", textInput], ["[data-post-edit-description]", descriptionInput], ["[data-post-action-error]", alert],
  ]);
  const button = {closest:() => ({querySelector:key => nodes.get(key)})};
  return {textInput, descriptionInput, alert, button};
}

beforeEach(() => {
  viewer = author;
  state = {posts:[{...post}], comments:[{id:"fictional-reply", postId:post.id}, {id:"different-reply", postId:"different-post"}]};
  location = {href:"https://fictional.invalid/feed"};
  handlers = new Set();
  trigger = {dataset:{id:post.id}};
  status = {textContent:""};
  dialogs = []; requests = []; toasts = []; snapshots = []; destination = null;
  request = async () => { throw new Error("Unexpected request"); };
  globalThis.window = { location, addEventListener:(_type, fn) => handlers.add(fn), removeEventListener:(_type, fn) => handlers.delete(fn) };
  globalThis.document = {
    querySelector:selector => selector === "[data-post-action-status]" ? status : null,
    querySelectorAll:() => [trigger],
  };
});

test("the management control is restricted to the signed-in author’s published post", () => {
  assert.match(postActionsButton(post, author), /aria-label="Post actions" aria-haspopup="dialog"/);
  assert.equal(postActionsButton(post, null), "");
  assert.equal(postActionsButton(post, {id:"another-author"}), "");
  assert.equal(postActionsButton({...post, publicationId:null}, author), "");
  assert.equal(postActionsButton({...post, moderationStatus:"removed"}, author), "");
  viewer = null;
  openPostActions(trigger);
  assert.equal(dialogs.length, 0);
});

test("View opens the exact conversation with the original profile route", () => {
  openPostActions(trigger, {from:author.id, tab:"posts"});
  assert.match(dialogs.at(-1).bodyHtml, /&lt;Fictional caption&gt;/);
  action("View post").onClick();
  assert.equal(destination, "/feed?post=fictional-post&from=fictional-author&tab=posts");
  assert.deepEqual(requests, []);
});

test("an edit keeps both inputs after a flagged revision, then updates the same post and preserves replies", async () => {
  openPostActions(trigger);
  action("Edit post").onClick();
  assert.match(dialogs.at(-1).bodyHtml, /maxlength="5000">&lt;Fictional caption&gt;/);
  assert.match(dialogs.at(-1).bodyHtml, /maxlength="300"[^>]*>An empty tennis court\./);
  const form = fields({caption:"A revised caption.", description:"A hard court under lights."});
  request = async () => { throw Object.assign(new Error("The new caption needs an edit."), {status:422}); };
  assert.equal(await action("Save changes").onClick(form.button), false);
  assert.equal(form.alert.hidden, false);
  assert.match(form.alert.textContent, /needs an edit.*changes are still here/);
  assert.equal(form.textInput.value, "A revised caption.");
  assert.equal(form.descriptionInput.value, "A hard court under lights.");
  assert.equal(state.posts[0].content, post.content);
  assert.equal(form.textInput.disabled, false);
  request = async (_path, {text, imageAlt}) => ({
    content:{...post, content:text, imageAlt, revision:1, editedAt:"2026-12-08T13:00:00Z"},
  });
  await action("Save changes").onClick(form.button);
  assert.equal(requests[0].path, "/api/posts/edit");
  assert.deepEqual(requests[0].body, {postId:post.id, text:"A revised caption.", imageAlt:"A hard court under lights.", expectedRevision:0});
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(state.posts[0].id, post.id);
  assert.equal(state.posts[0].imageUrl, post.imageUrl);
  assert.equal(state.posts[0].imageAlt, "A hard court under lights.");
  assert.equal(state.comments.length, 2);
  assert.equal(status.textContent, "Post updated.");
  assert.deepEqual(toasts, ["Post updated."]);
  const replacement = {dataset:{id:post.id}};
  trigger = replacement;
  assert.equal(dialogs.at(-1).returnFocus(), replacement);
});

test("Remove requires confirmation, keeps errors visible and removes only the confirmed post and its replies from the view", async () => {
  openPostActions(trigger);
  action("Remove post").onClick();
  assert.equal(dialogs.at(-1).title, "Remove post?");
  assert.deepEqual(requests, []);
  const form = fields();
  request = async () => { throw Object.assign(new Error("Conflict"), {status:409}); };
  assert.equal(await action("Remove post").onClick(form.button), false);
  assert.match(form.alert.textContent, /changed.*Refresh/);
  assert.equal(state.posts[0].content, post.content);
  const social = {viewerId:author.id, revision:7};
  request = async () => ({removedId:post.id, revision:1, social});
  await action("Remove post").onClick(form.button);
  assert.equal(requests[1].path, "/api/posts/remove");
  assert.deepEqual(requests[1].body, {postId:post.id, expectedRevision:0});
  assert.deepEqual(state.posts[0], {id:post.id, authorId:author.id, moderationStatus:"removed", revision:1});
  assert.deepEqual(state.comments, [{id:"different-reply", postId:"different-post"}]);
  assert.deepEqual(snapshots, [[social, author.id, false]]);
  assert.equal(status.textContent, "Post removed.");
});
