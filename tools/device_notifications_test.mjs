import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { beforeEach, mock, test } from "node:test";

let auth, configured, browserSubscription, requests, permission, permissionChecks, badgeUpdates, workerMessages;
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 18)]).toString("base64url");
mock.module(new URL("../assets/js/serverPlatform.js?v=4.24.1.brand1", import.meta.url), {cache:true,exports:{
  getServerSession:() => auth,
  async serverRequest(path, options) {
    requests.push({path, body:options?.body && JSON.parse(options.body)});
    if (path.endsWith("/subscribe")) return {subscribed:true};
    if (path.endsWith("/unsubscribe")) return {subscribed:false};
    if (path === "/api/messages/unread") return {unread:7};
    if (path.endsWith("/unread")) return {unread:3};
    return configured;
  },
}});
const { mountDeviceNotifications } = await import("../assets/js/lib/deviceNotifications.js");
const { applyNotificationCount, refreshNotificationBadge } = await import("../assets/js/lib/notificationBadge.js");
const { refreshMessageBadge } = await import("../assets/js/lib/messageBadge.js");

function ui() {
  const status = {};
  const button = {addEventListener(_name, handler) { this.click = handler; }};
  const panel = {isConnected:true, querySelector:selector => selector.endsWith("-status]") ? status : button};
  mountDeviceNotifications({querySelector:() => panel}, auth);
  return {status, button};
}

const fixture = {
  endpoint:"https://push.example.invalid/disposable",
  toJSON() { return {endpoint:this.endpoint, keys:{p256dh:"fixture", auth:"fixture"}}; },
  async unsubscribe() { browserSubscription = null; return true; },
};

beforeEach(() => {
  auth = {authenticated:true,user:{id:"fixture-member",personalProfile:true}};
  configured = {available:true,publicKey,subscribed:false};
  browserSubscription = null;
  permission = "default";
  permissionChecks = 0;
  requests = [];
  badgeUpdates = [];
  workerMessages = [];
  const registration = {active:true,pushManager:{
    getSubscription:async () => browserSubscription,
    async subscribe(options) {
      permissionChecks++;
      assert.equal(options.userVisibleOnly,true);
      assert.equal(Buffer.from(options.applicationServerKey).toString("base64url"),publicKey);
      return (browserSubscription = fixture);
    },
  }};
  const notification = {get permission() { return permission; }};
  const window = {isSecureContext:true, PushManager:class {}, Notification:notification, matchMedia:() => ({matches:false})};
  const navigator = {userAgent:"Test Desktop",serviceWorker:{
    async register(path, options) {
      assert.equal(path,"/push-sw.js");
      assert.equal(options.scope,"/");
      return registration;
    },
    controller:{postMessage:message => workerMessages.push(message)},
  }, setAppBadge:async value => badgeUpdates.push(value), clearAppBadge:async () => badgeUpdates.push(0)};
  Object.defineProperty(globalThis,"navigator",{value:navigator,configurable:true,writable:true});
  Object.assign(globalThis, {window, Notification:notification,document:{querySelector:() => null, hidden:false}});
});

const settle = () => new Promise(resolve => setImmediate(resolve));

test("a device opts in only after a click and turning it off unregisters both sides", async () => {
  const {status,button} = ui();
  await settle();
  assert.equal(permissionChecks,0);
  assert.equal(button.textContent,"Turn on device notifications");
  const enabling = button.click();
  assert.equal(permissionChecks,1,"browser subscription starts within the user's gesture");
  await enabling;
  assert.equal(requests.at(-1).path,"/api/notifications/push/subscribe");
  assert.deepEqual(requests.at(-1).body,{subscription:fixture.toJSON()});
  assert.match(status.textContent,/notifications are on/);
  await button.click();
  assert.deepEqual(requests.at(-1).body,{endpoint:fixture.endpoint});
  assert.equal(browserSubscription,null);
});

test("iPhone browser tabs guide installation and denied browsers still can turn off a saved registration", async () => {
  navigator.userAgent = "iPhone";
  const browserTab = ui();
  assert.match(browserTab.status.textContent,/Add to Home Screen/);
  assert.equal(requests.length,0);
  navigator.standalone = true;
  permission = "denied";
  configured.subscribed = true;
  const installed = ui();
  await settle();
  assert.equal(installed.button.textContent,"Turn off device notifications");
  await installed.button.click();
  assert.deepEqual(requests.at(-1).body,{});
  assert.match(installed.status.textContent,/blocked here/);
  assert.equal(permissionChecks,0);
});

test("remaining browser subscriptions only attach to an account after explicit opt-in", async () => {
  browserSubscription = fixture;
  const {button} = ui();
  await settle();
  assert.equal(requests.length,1);
  assert.equal(button.textContent,"Turn on device notifications");
  await button.click();
  assert.equal(permissionChecks,0);
  assert.deepEqual(requests.at(-1).body,{subscription:fixture.toJSON()});
});

test("foreground icon combines the two distinct navigation badges and clears on sign-out", async () => {
  const labels = {}, counts = {notifications:{},messages:{}};
  document.querySelector = selector => {
    const category = selector.includes("notifications") ? "notifications" : "messages";
    return {querySelector:() => counts[category],setAttribute:(_name, value) => { labels[category] = value; }};
  };
  await Promise.all([refreshNotificationBadge(), refreshMessageBadge()]);
  await settle();
  assert.equal(badgeUpdates.at(-1),10);
  assert.deepEqual(labels,{notifications:"Notifications, 3 unread",messages:"Messages, 7 unread"});
  applyNotificationCount(auth,120);
  await settle();
  assert.equal(badgeUpdates.at(-1),99);
  auth = {authenticated:false,user:null};
  await refreshNotificationBadge();
  await settle();
  assert.equal(badgeUpdates.at(-1),0);
  assert.ok(workerMessages.some(message => message.type === "clear-account-notifications"));
});

async function workerFixture() {
  const worker = await readFile(new URL("../push-sw.js",import.meta.url),"utf8");
  const listeners = new Map();
  const results = [];
  let counts = {ok:true,unreadCount:9,notificationsUnread:3,messagesUnread:6};
  const self = {
    location:{origin:"https://app.example.invalid"},
    addEventListener:(name, callback) => listeners.set(name, callback),
    clients:{matchAll:async () => [{url:"https://app.example.invalid/create"}],openWindow:async url => results.push(url)},
    registration:{showNotification:async (title, options) => results.push({title,...options}),
      getNotifications:async ({tag}) => [{close:() => results.push("closed:" + tag)}]},
    navigator:{setAppBadge:async unread => results.push(unread),clearAppBadge:async () => results.push(0)},
  };
  runInNewContext(worker,{self,URL,fetch:async (url, options) => {
    assert.equal(url,"https://app.example.invalid/api/notifications/push/badge");
    assert.equal(options.credentials,"same-origin");
    assert.equal(options.cache,"no-store");
    const snapshot = await counts;
    if (snapshot === null) throw new Error("Fictional offline browser");
    return {ok:true,json:async () => snapshot};
  }});
  return {results,setCounts(value) { counts = value; },fire(name, values) {
    let pending;
    listeners.get(name)({...values,waitUntil:promise => { pending = promise; }});
    return pending;
  }};
}

test("message and general pushes use fresh counts, generic copy and fixed first-party destinations", async () => {
  const {results,fire} = await workerFixture();
  await fire("push",{data:{json:() => ({kind:"messages", unreadCount:97,body:"private note", url:"https://external.invalid/"})}});
  await fire("push",{data:{json:() => ({unreadCount:99})}});
  assert.deepEqual(results.map(value => typeof value === "object" ? value.body : value),[
    "Open K1ND.WORLD for an update.",9,"Open K1ND.WORLD for an update.",9,
  ]);
  await fire("notificationclick",{notification:{tag:"k1nd-messages",close() {}}});
  assert.equal(results.at(-1),"https://app.example.invalid/messages");
  await fire("notificationclick",{notification:{tag:"k1nd-activity",close() {}}});
  assert.equal(results.at(-1),"https://app.example.invalid/notifications");
});

test("queued pushes cannot restore old counts after account switch or an exact message is read or hidden", async () => {
  const {results,setCounts,fire} = await workerFixture();
  setCounts({ok:true,unreadCount:3,notificationsUnread:3,messagesUnread:0});
  await fire("push",{data:{json:() => ({kind:"messages",unreadCount:97})}});
  assert.deepEqual(results.map(value => typeof value === "object" ? value.tag : value),["k1nd-messages",3]);
  let resolveCounts;
  setCounts(new Promise(resolve => { resolveCounts = resolve; }));
  const push = fire("push",{data:{json:() => ({kind:"messages"})}});
  await Promise.resolve();
  const close = fire("message",{data:{type:"clear-account-notifications"}});
  const paint = fire("message",{data:{type:"paint-account-badge",unread:0}});
  resolveCounts({ok:true,unreadCount:9,notificationsUnread:3,messagesUnread:6});
  await Promise.all([push,close,paint]);
  assert.deepEqual(results.map(value => typeof value === "object" ? value.tag : value),
    ["k1nd-messages",3,"k1nd-messages","closed:k1nd-activity","closed:k1nd-messages",0]);
});

test("an offline iPhone still receives an immediate generic alert without using a stale badge", async () => {
  const {results,setCounts,fire} = await workerFixture();
  setCounts(null);
  const work = fire("push",{data:{json:() => ({kind:"messages",unreadCount:95,text:"old private text"})}});
  assert.equal(results[0].body,"Open K1ND.WORLD for an update.");
  await work;
  assert.equal(results.length,1);
});
