// node --experimental-test-module-mocks --test tools/moderation_popup_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let dialog, published, reviewed, events, edited, route, server, commit, deliverReview;
const fixtureUser = { id:"synthetic-author" };
const lib = new URL("../assets/js/lib/", import.meta.url);
function stub(path, namedExports) {
  mock.module(new URL(path, lib), { exports:namedExports });
}
stub("./modal.js", { openModal: (value) => { dialog = value; } });
stub("./ui.js", { toast: () => {}, sealSvg: () => "" });
stub("./router.js", { navigate: (value) => { route = value; } });
stub("../store.js?v=4.24.1.brand1", {
  getBehaviourProfile: () => ({ count:0 }),
  logModerationEvent: (...args) => events.push(args[3]),
  submitForEnhancedReview: (user, item) => { reviewed.push(item.text); return {ok:true, review:item}; },
});
stub("../serverEvidence.js?v=4.24.1.brand1", {
  enforceOnServer: async (input) => ({receiptId:"fictional-receipt", signature:"fictional-signature", policyVersion:"fictional-policy", ...await server(input)}),
  commitPublicationOnServer: (input) => commit(input),
});
stub("../serverPlatform.js?v=4.24.1.brand1", {
  serverRequest: (path, options) => deliverReview(path, JSON.parse(options.body)),
});
const { submitWithModeration } = await import(new URL("./moderationFlow.js", lib));
function submit(text, contentType="post") {
  return submitWithModeration({
    text, contentType, user:fixtureUser,
    onEditRequest: () => { edited = true; },
    onPublish: (text) => published.push(text),
  });
}
function button(label) { return dialog.buttons.find(b => b.label === label); }
beforeEach(() => {
  dialog = route = undefined;
  edited = false;
  published = []; reviewed = []; events = [];
  server = ({clientDecision}) => clientDecision;
  commit = async () => ({authorized:true, publicationId:"fictional"});
  deliverReview = async (path, body) => {
    assert.equal(path, "/api/submissions");
    assert.equal(body.receiptId, "fictional-receipt");
    reviewed.push(body.text);
    return {ok:true, submission:{id:"fictional-submission"}};
  };
});

test("blocked comment keeps personal contact data out of its popup; edit and appeal do not publish", async () => {
  await submit("The bench is at juniper-team@example.invalid", "comment");
  assert.equal(dialog.title, "Comment blocked");
  assert.equal(dialog.tone, "block");
  assert.match(dialog.bodyHtml, /Remove the personal contact details/);
  assert.doesNotMatch(dialog.bodyHtml, /example.invalid/);
  assert.match(dialog.bodyHtml, /<details><summary>Decision details/);
  assert.equal(dialog.buttons[0].label, "Edit comment");
  button("Edit comment").onClick();
  assert.equal(edited, true);
  button("Appeal decision").onClick();
  assert.equal(route, "/appeals");
  assert.equal(button("Send for review"), undefined);
  assert.deepEqual([events, published, reviewed], [["block"], [], []]);
});
test("held wording can actually be sent to review and stays unpublished", async () => {
  const text = "I think the umpire took a bribe on the North Bay tie-break.";
  await submit(text);
  assert.equal(dialog.title, "Post needs review");
  assert.equal(dialog.tone, "review");
  assert.deepEqual(reviewed, []);
  await button("Send for review").onClick();
  assert.deepEqual([published, reviewed], [[], [text]]);
});

test("the post review dialog stays open until delivery is confirmed", async () => {
  const text = "I think the umpire took a bribe on the North Bay tie-break.";
  const attempts = [];
  deliverReview = async (_path, body) => {
    attempts.push(body);
    if (attempts.length === 1) throw new Error("disconnected");
    return {ok:true, submission:{id:"fictional-submission"}};
  };
  await submit(text);
  const action = button("Send for review");
  assert.equal(await action.onClick(), false);
  assert.equal(await action.onClick(), undefined);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[1].text, text);
  assert.deepEqual(published, []);
});
test("warning and technical failure stay distinct from a hard block", async () => {
  await submit("That line judge is an idiot.");
  assert.equal(dialog.title, "Edit your post");
  assert.equal(dialog.tone, "warn");
  server = () => { throw new Error("fixture unavailable"); };
  await submit("Juniper chose to receive in the third.");
  assert.equal(dialog.title, "Post needs review");
  assert.match(dialog.bodyHtml, /safety check is unavailable/);
  assert.equal(button("Send for review"), undefined);
  assert.deepEqual([published, reviewed], [[], []]);
});
test("unconfirmed publication never promises the original is private", async () => {
  commit = () => { throw new Error("fictional lost response"); };
  await submit("Oak Quay served first.");
  assert.equal(dialog.title, "Publication unconfirmed");
  assert.doesNotMatch(dialog.bodyHtml, /original stays private/);
  assert.equal(button("Send for review"), undefined);
  assert.deepEqual(published, []);
});
test("ordinary swearing and criticism still publish without a popup", async () => {
  const text = "That was a bloody slow change of ends at North Bay.";
  await submit(text);
  assert.equal(dialog, undefined);
  assert.deepEqual(published, [text]);
});
test("a retained safe draft after blocked input still needs author review and is never silently published", async () => {
  const text = "The return went wide. The next rally was excellent.";
  await submitWithModeration({
    text, contentType:"post", user:fixtureUser,
    guardIncident:{category:"personal_contact", retained:"safe_sentences", blockedValue:text},
    onPublish:(value) => published.push(value), onEditRequest:() => { edited = true; },
  });
  assert.equal(dialog.title, "Edit your post");
  assert.deepEqual(published, []);
  assert.deepEqual(events, ["warning"]);
  assert.match(dialog.bodyHtml, /Review the retained draft before publishing/);
  assert.doesNotMatch(dialog.bodyHtml, /contains no clear sporting point/);
  assert.equal(button("Publish suggested draft"), undefined);
  button("Edit post").onClick();
  assert.equal(edited, true);
});
test("server-only block has precedence; arbitrary reason text is escaped", async () => {
  server = () => ({outcome:"block",category:"new_policy",reason:"Fixture <tag>"});
  await submit("Juniper chose to receive in the third.");
  assert.equal(dialog.title, "Post blocked");
  assert.match(dialog.bodyHtml, /Fixture &lt;tag&gt;\./);
  assert.doesNotMatch(dialog.bodyHtml, /<tag>/);
  assert.deepEqual([published, reviewed], [[], []]);
});
test("blocked original never publishes; starting over with a suggested draft checks it separately", async () => {
  const original = "The second serve was too short. I hope you get injured.";
  const suggestion = "The second serve was too short.";
  const inspected = [];
  server = ({text, clientDecision}) => { inspected.push(text); return clientDecision; };
  await submit(original);
  assert.match(dialog.bodyHtml, /The second serve was too short\./);
  assert.deepEqual(published, []);
  await button("Publish suggested draft").onClick();
  assert.deepEqual(inspected, [original, suggestion]);
  assert.deepEqual(published, [suggestion]);
});
test("a suggested rewrite that the server declines leaves the dialog open", async () => {
  await submit("That backhand missed the line. You are an idiot.");
  const rewrite = dialog.buttons.find(b => b.label.startsWith("Publish "));
  assert.ok(rewrite);
  server = () => ({outcome:"review", category:"context", reason:"Needs context"});
  assert.equal(await rewrite.onClick(), false);
  assert.deepEqual(published, []);
});
test("blocked paste keeps the draft intact and displays a short actionable reason", async (t) => {
  const { attachLiveSafetyGuard } = await import(new URL("./liveGuard.js", lib));
  const box = { classList:{add(){},remove(){}} };
  const listeners = {};
  const input = {
    value:"The return went wide.", dataset:{}, classList:box.classList,
    setSelectionRange(){},
    parentElement:{querySelector:() => box},
    addEventListener:(name,handler) => { listeners[name] = handler; },
  };
  t.mock.timers.enable({apis:["setTimeout"]});
  attachLiveSafetyGuard(input);
  let prevented = false;
  listeners.paste({clipboardData:{getData:() => " Contact us at juniper-team@example.invalid"},
    preventDefault:() => { prevented = true; }});
  assert.equal(prevented,true);
  assert.equal(input.value,"The return went wide.");
  assert.match(box.innerHTML,/Text blocked\.<\/strong> Remove the personal contact details\./);
  assert.doesNotMatch(box.innerHTML,/example.invalid/);
});

test("a clearly reported bribery quote can post, while added endorsement still needs review", async () => {
  const report = 'The match report quoted: “The referee accepted a bribe to fix the final.”';
  await submit(report);
  assert.deepEqual(published, [report]);
  await submit(report + " I agree.");
  assert.equal(dialog.tone, "review");
  assert.deepEqual(published, [report]);
});
