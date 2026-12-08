// node --experimental-test-module-mocks --test tools/moderation_popup_test.mjs
import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";

let dialog, published, reviewed, events, edited, route, server, commit, deliverReview, toasts;
const fixtureUser = { id:"synthetic-author" };
const lib = new URL("../assets/js/lib/", import.meta.url);
function stub(path, namedExports) {
  mock.module(new URL(path, lib), { exports:namedExports });
}
stub("./modal.js", { openModal: (value) => { dialog = value; } });
stub("./ui.js", { toast: (message) => toasts.push(message), sealSvg: () => "" });
stub("./router.js", { navigate: (value) => { route = value; } });
stub("../store.js?v=4.24.1.brand1", {
  getBehaviourProfile: () => ({ count:0 }),
  useCurrentUser:() => fixtureUser, isServerAuthenticated:() => true,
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
function submit(text, contentType="post", options={}) {
  return submitWithModeration({
    text, contentType, user:fixtureUser,
    onEditRequest: () => { edited = true; },
    onPublish: (text) => published.push(text),
    ...options,
  });
}
function button(label) { return dialog.buttons.find(b => b.label === label); }
beforeEach(() => {
  dialog = route = undefined;
  edited = false;
  published = []; reviewed = []; events = []; toasts = [];
  server = ({clientDecision}) => clientDecision;
  commit = async () => ({authorized:true, publicationId:"fictional"});
  deliverReview = async (path, body) => {
    assert.equal(path, "/api/submissions");
    assert.equal(body.receiptId, "fictional-receipt");
    reviewed.push(body.text);
    return {ok:true, durable:true, submission:{id:"fictional-submission",receiptId:body.receiptId,contentType:body.contentType,status:"pending"}};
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

test("owner posts publish a clean signed decision and ask for edits on flagged wording", async () => {
  server = ({clientDecision}) => ({...clientDecision, authorReviewMode:"revise"});
  const clean = "The return position made a difference in that set.";
  await submit(clean);
  assert.deepEqual(published, [clean]);
  assert.equal(dialog, undefined);

  await submit("I think the umpire took a bribe on the North Bay tie-break.");
  assert.equal(dialog.title, "Edit your post");
  assert.match(dialog.bodyHtml.split("<details>")[0], /allegation/);
  assert.equal(button("Send for review"), undefined);
  assert.deepEqual(published, [clean]);
  assert.deepEqual(reviewed, []);
});

test("owner photo technical holds offer removal and a fresh check without submitting the original", async () => {
  let removed = 0;
  server = ({clientDecision}) => ({...clientDecision, category:"server_media_evidence", authorReviewMode:"revise",
    mediaDecision:{outcome:"review", verified:true, scanAvailable:false}});
  await submit("A view from the court.", "post", {
    imageUrl:"data:image/png;base64,fictional", imageAnalysis:{outcome:"review", category:"server_media_evidence"},
    onRemovePhoto:() => { removed++; },
  });
  assert.equal(dialog.title, "Image check unavailable");
  assert.match(dialog.bodyHtml.split("<details>")[0], /draft and photo are still here/);
  assert.equal(button("Send for review"), undefined);
  assert.equal(removed, 0);
  button("Remove photo").onClick();
  assert.equal(removed, 1);
  assert.deepEqual(published, []);
  assert.deepEqual(reviewed, []);
});

test("the owner's photo workflow cannot publish a hard block, and comments still support review", async () => {
  server = ({clientDecision}) => ({...clientDecision, outcome:"block", category:"media_safety", authorReviewMode:"revise",
    mediaDecision:{outcome:"block", verified:true, scanAvailable:false}});
  await submit("A view from the court.", "post", {imageAnalysis:{outcome:"block", category:"media_safety"}});
  assert.equal(dialog.title, "Post blocked");
  assert.equal(button("Remove photo"), undefined);
  assert.deepEqual(published, []);

  server = ({clientDecision}) => ({...clientDecision, authorReviewMode:"revise"});
  await submit("I think the umpire took a bribe on the North Bay tie-break.", "comment", {postId:"fictional-post"});
  assert.equal(dialog.title, "Comment needs review");
  assert.ok(button("Send for review"));
});

test("the post review dialog stays open until delivery is confirmed", async () => {
  const text = "I think the umpire took a bribe on the North Bay tie-break.";
  const attempts = [];
  deliverReview = async (_path, body) => {
    attempts.push(body);
    if (attempts.length === 1) throw new Error("disconnected");
    return {ok:true, durable:true, submission:{id:"fictional-submission",receiptId:body.receiptId,contentType:body.contentType,status:"pending"}};
  };
  await submit(text);
  const action = button("Send for review");
  assert.equal(await action.onClick(), false);
  assert.equal(await action.onClick(), undefined);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(attempts[1].text, text);
  assert.deepEqual(published, []);
});
test("held comments and replies use the durable owner queue with exact signed conversation metadata", async () => {
  const text = "I think the umpire took a bribe on the North Bay tie-break.", receipts = [], delivered = [];
  const failures = [];
  server = input => { receipts.push(input); return input.clientDecision; };
  const attempts = [];
  deliverReview = async (_path, body) => {
    attempts.push(body);
    if (attempts.length === 1) throw new Error("fictional response lost after commit");
    return {ok:true,durable:true,submission:{id:"fictional-held-reply",receiptId:body.receiptId,contentType:"comment",kind:"reply",status:"pending"}};
  };
  await submit(text, "comment", { postId:"fictional-post", parentId:"fictional-parent", onReviewSubmitted:row => delivered.push(row), onActionError:(message, info) => failures.push({message, ...info}) });
  assert.equal(dialog.title, "Comment needs review");
  assert.match(dialog.bodyHtml, /data-submission-delivery-error/);
  assert.match(dialog.bodyHtml, /After delivery is confirmed, only you and the moderation team can see it until approval/);
  assert.match(dialog.bodyHtml, /My submissions/);
  assert.doesNotMatch(dialog.bodyHtml, /Comment review in this preview|saved on this device/);
  const action = button("Send for review");
  assert.equal(await action.onClick(), false); assert.equal(delivered.length, 0);
  assert.match(failures[0].message, /draft is still here/);
  assert.equal(await action.onClick(), undefined);
  assert.equal(delivered.length, 1); assert.equal(receipts.length, 1);
  assert.deepEqual(attempts[0], attempts[1]);
  assert.deepEqual(attempts[1].metadata, {postId:"fictional-post",parentId:"fictional-parent"});
  assert.equal(attempts[1].contentType, "comment"); assert.equal(attempts[1].text, text);
  assert.equal(attempts[1].receiptId, "fictional-receipt");
  assert.deepEqual(published, []); assert.deepEqual(toasts, []);
  await action.onClick(); assert.equal(delivered.length, 1); assert.equal(attempts.length, 2);
});

test("unconfirmed/mismatched review receipts never clear a comment draft or count as delivery", async () => {
  const failures = [], delivered = [];
  await submit("I think the umpire took a bribe on the North Bay tie-break.", "comment", {postId:"fictional-post",onReviewSubmitted:item => delivered.push(item),onActionError:message => failures.push(message)});
  for (const response of [
    {ok:true,submission:{id:"fictional-submission",receiptId:"fictional-receipt",contentType:"comment"}},
    {ok:true,durable:true,submission:{id:"fictional-submission",receiptId:"different-receipt",contentType:"comment"}},
    {ok:true,durable:true,submission:{id:"fictional-submission",receiptId:"fictional-receipt",contentType:"post"}},
  ]) {
    deliverReview = async () => response;
    assert.equal(await button("Send for review").onClick(), false);
  }
  assert.equal(delivered.length, 0); assert.equal(failures.length, 3); assert.deepEqual(published, []);
});

test("a second in-flight review action cannot send another request", async () => {
  let finish, attempts = 0, delivered = 0;
  deliverReview = async (_path, body) => { attempts++; return new Promise(resolve => { finish = () => resolve({ok:true,durable:true,submission:{id:"fictional-once",receiptId:body.receiptId,contentType:body.contentType,status:"pending"}}); }); };
  await submit("I think the umpire took a bribe on the North Bay tie-break.", "comment", {postId:"fictional-post",onReviewSubmitted:() => delivered++});
  const first = button("Send for review").onClick();
  assert.equal(await button("Send for review").onClick(), false); assert.equal(attempts, 1);
  finish(); await first; assert.equal(delivered, 1);
});

test("warning and technical failure stay distinct from a hard block", async () => {
  await submit("That line judge is an idiot.");
  assert.equal(dialog.title, "Edit your post");
  assert.equal(dialog.tone, "warn");
  server = () => { throw new Error("fixture unavailable"); };
  await submit("Juniper chose to receive in the third.");
  assert.equal(dialog.title, "Safety check unavailable");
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
  assert.doesNotMatch(dialog.bodyHtml.split("<details>")[0], /Fixture/);
  assert.match(dialog.bodyHtml, /<details><summary>Decision details<\/summary><p>Fixture &lt;tag&gt;<\/p>/);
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

test("unavailable safety checks report one persistent action error and never pretend review was sent", async () => {
  const failures = [];
  server = () => { throw new Error("private diagnostic fixture"); };
  await submit("A useful match observation.", "post", {onActionError:(message, info) => failures.push({message, ...info})});
  assert.equal(failures.length, 1);
  assert.equal(failures[0].stage, "check");
  assert.match(failures[0].message, /draft is still here/);
  assert.doesNotMatch(failures[0].message, /diagnostic/);
  assert.deepEqual(toasts, []);
  assert.equal(dialog.title, "Safety check unavailable");
  assert.ok(button("Back to draft"));
  assert.equal(button("Send for review"), undefined);
  assert.deepEqual(reviewed, []);
});

test("unavailable image checks keep the attachment and report a check error without an unusable review action", async () => {
  const failures = [];
  await submit("A useful match observation.", "post", {
    imageUrl:"data:image/png;base64,Zml4dHVyZQ==",
    imageAnalysis:{outcome:"review",category:"media_service_unavailable",reason:"Private image-adapter diagnostic"},
    onActionError:(message, info) => failures.push({message, ...info}),
  });
  assert.equal(failures[0].stage, "check");
  assert.match(failures[0].message, /draft and photo are still here/);
  assert.equal(dialog.title, "Image check unavailable");
  assert.equal(button("Send for review"), undefined);
  assert.doesNotMatch(dialog.bodyHtml.split("<details>")[0], /adapter diagnostic/);
  assert.deepEqual(published, []);
  assert.deepEqual(toasts, []);
});

test("uncertain publication directs the author to check the feed and preserves the publication error stage", async () => {
  const failures = [];
  commit = () => { throw new Error("lost publication response"); };
  await submit("A useful match observation.", "post", {onActionError:(message, info) => failures.push({message, ...info})});
  assert.equal(failures[0].stage, "publish");
  assert.match(failures[0].message, /Check the feed before trying again/);
  assert.doesNotMatch(dialog.bodyHtml.split("<details>")[0], /not published|stays private/);
  button("Check feed").onClick();
  assert.equal(route, "/feed");
  assert.deepEqual(toasts, []);
});

test("failed review delivery reports a review-stage error and leaves the dialog open", async () => {
  const failures = [];
  deliverReview = () => { throw new Error("private delivery diagnostic"); };
  await submit("I think the umpire took a bribe on the North Bay tie-break.", "post", {
    onActionError:(message, info) => failures.push({message, ...info}),
  });
  assert.equal(await button("Send for review").onClick(), false);
  assert.equal(failures[0].stage, "review");
  assert.match(failures[0].message, /draft is still here/);
  assert.deepEqual(toasts, []);
  assert.deepEqual(published, []);
});

test("suggested-draft check and publication failures report the correct persistent error stages", async () => {
  const failures = [];
  const options = {onActionError:(message, info) => failures.push({message, ...info})};
  await submit("That backhand missed the line. You are an idiot.", "post", options);
  let action = dialog.buttons.find(item => item.label.startsWith("Publish "));
  server = () => ({outcome:"review",category:"contextual_targeting",reason:"private diagnostic"});
  assert.equal(await action.onClick(), false);
  assert.equal(failures.at(-1).stage, "check");
  server = ({clientDecision}) => clientDecision;
  await submit("That backhand missed the line. You are an idiot.", "post", options);
  action = dialog.buttons.find(item => item.label.startsWith("Publish "));
  commit = () => { throw new Error("lost publication response"); };
  assert.equal(await action.onClick(), false);
  assert.equal(failures.at(-1).stage, "publish");
  assert.match(failures.at(-1).message, /Check the feed/);
  assert.deepEqual(published, []);
  assert.deepEqual(toasts, []);
});

test("a generic server context label without escalation keeps the specific allegation explanation for a standalone post", async () => {
  const diagnostic = "No contextual escalation signal; base policy retained";
  server = ({clientDecision}) => ({...clientDecision, category:"contextual_targeting", reason:diagnostic,
    contextDecision:{baseOutcome:"review",outcome:"review",signals:[],reason:diagnostic}});
  await submit("I think the umpire took a bribe on the North Bay tie-break.");
  const primary = dialog.bodyHtml.split("<details>")[0];
  assert.equal(dialog.title, "Post needs review");
  assert.match(primary, /allegation/);
  assert.doesNotMatch(primary, /pattern of replies|No contextual escalation/);
  assert.match(dialog.bodyHtml, /<details><summary>Decision details<\/summary><p>No contextual escalation signal; base policy retained<\/p>/);
  assert.deepEqual(events, ["review_required"]);
  assert.deepEqual(published, []);
  assert.ok(button("Send for review"));
});

test("unsupported emoji is a correctable input error before moderation, delivery or public records", async () => {
  const failures = [];
  server = () => { assert.fail("unsupported emoji must not reach moderation enforcement"); };
  for (const contentType of ["post", "comment"]) {
    const result = await submit("Great sporting point 🐒", contentType, {onActionError:(message, info) => failures.push({message, ...info})});
    assert.equal(result.code, "unsupported_emoji");
    assert.equal(failures.at(-1).message, "Remove the monkey emoji and try again.");
    assert.equal(failures.at(-1).code, "unsupported_emoji");
    assert.deepEqual(events, []);
    assert.deepEqual(published, []);
    assert.deepEqual(reviewed, []);
    assert.equal(dialog, undefined);
  }
});

test("server product validation keeps its plain correction instead of becoming a service failure", async () => {
  const failures = [];
  const unsupported = Object.assign(new Error("Remove the monkey emoji and try again."), {code:"unsupported_emoji"});
  server = () => { throw unsupported; };
  await submit("Keep this original draft.", "post", {onActionError:(message, info) => failures.push({message, ...info})});
  assert.equal(failures[0].code, "unsupported_emoji");
  assert.equal(failures[0].message, "Remove the monkey emoji and try again.");
  assert.deepEqual(events, []);
  assert.equal(dialog, undefined);
  server = ({clientDecision}) => clientDecision;
  commit = () => { throw unsupported; };
  await submit("Keep this original draft.", "post", {onActionError:(message, info) => failures.push({message, ...info})});
  assert.equal(failures[1].code, "unsupported_emoji");
  assert.equal(dialog, undefined);
  assert.deepEqual(published, []);
});
