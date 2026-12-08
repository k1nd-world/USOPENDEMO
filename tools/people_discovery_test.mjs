import assert from "node:assert/strict";
import { test } from "node:test";
import { attachPeopleDiscovery, findPeople, peopleDiscoveryHtml } from "../assets/js/lib/peopleDiscovery.js";

const profiles = [
  {id:"real-hq", handle:"k1ndworldhq", displayName:"K1ND.WORLD HQ", personalProfile:true},
  {id:"person", handle:"n1m", displayName:"Nîmesh", personalProfile:true},
  {id:"player", handle:"nimtennis", displayName:"Tennis Player"},
  {id:"removed-author", handle:"oldtennis", displayName:"Old Tennis Player"},
  {id:"missing-handle", displayName:"No public handle"},
];
const posts = [
  {authorId:"removed-author", moderationStatus:"removed"},
  {authorId:"real-hq"},
  {authorId:"real-hq"},
  {authorId:"player"},
];
const data = {profiles, posts, viewer:{id:"person"}, profilePath:person => `/user/${person.handle}`, isFollowing:() => false};
const ids = result => result.items.map(profile => profile.id);

test("suggests recent visible authors once and excludes own profile and profiles with no handle", () => {
  assert.deepEqual(ids(findPeople(profiles, posts, "person")), ["real-hq", "player", "removed-author"]);
  assert.deepEqual(ids(findPeople(profiles, [], "player")), ["real-hq", "person", "removed-author"]);
});

test("search accepts mixed case, accent-insensitive names and a leading @", () => {
  assert.deepEqual(ids(findPeople(profiles, posts, null, "  Nimesh ")), ["person"]);
  assert.deepEqual(ids(findPeople(profiles, posts, null, "@NIM")), ["player"]);
  assert.deepEqual(ids(findPeople(profiles, posts, null, "@N1m")), ["person"]);
  assert.deepEqual(ids(findPeople(profiles, posts, null, "k1nd world")), ["real-hq"]);
  assert.deepEqual(ids(findPeople(profiles, posts, null, "does not exist")), []);
});

test("limits initial suggestions and names the count when results are limited", () => {
  const people = Array.from({length:15}, (_, index) => ({id:`person${index}`, handle:`player${index}`, displayName:`Player ${index}`}));
  assert.equal(findPeople(people, [], null).items.length, 4);
  const search = findPeople(people, [], null, "@player");
  assert.equal(search.items.length, 12);
  assert.equal(search.total, 15);
  assert.match(peopleDiscoveryHtml({open:true, query:"@player"}, {...data, profiles:people}, true), /Showing 12 of 15 matches/);
});

test("renders a signed-in saved Follow toggle and guest sign-in links to exact profiles", () => {
  const view = {open:null, query:"K1ND WORLD"};
  const html = peopleDiscoveryHtml(view, {...data, isFollowing:() => true}, true);
  assert.match(html, /data-people-discovery open>/);
  assert.match(html, /href="\/user\/k1ndworldhq"/);
  assert.match(html, /<button type="button" class="follow-action follow-action--directory is-following" data-action="discover-follow" data-user="real-hq" aria-label="Following K1ND\.WORLD HQ\. Unfollow" aria-pressed="true">Following<\/button>/);
  assert.match(peopleDiscoveryHtml(view, data, true), /class="follow-action follow-action--directory"[^>]+aria-label="Follow K1ND\.WORLD HQ" aria-pressed="false">Follow<\/button>/);
  const guestHtml = peopleDiscoveryHtml(view, {...data, viewer:null}, false);
  assert.doesNotMatch(guestHtml, /data-people-discovery open/);
  assert.match(guestHtml, /<a class="follow-action follow-action--directory" data-link href="\/sign-in\?next=public-profile&amp;profile=k1ndworldhq" aria-label="Sign in to follow K1ND\.WORLD HQ">Follow<\/a>/);
  assert.doesNotMatch(guestHtml, /<button/);
  assert.match(peopleDiscoveryHtml({open:true, query:'"><script>'}, data, false), /value="&quot;&gt;&lt;script&gt;"/);
});

test("typing updates the result list only and keeps the search and disclosure state", () => {
  const search = new EventTarget();
  const resultList = {innerHTML:""};
  const status = {textContent:""};
  const panel = new EventTarget();
  panel.open = true;
  panel.querySelector = selector => ({
    "[data-people-search]":search, "[data-people-status]":status, "[data-people-results]":resultList,
  })[selector];
  const view = {open:null, query:""};
  attachPeopleDiscovery(panel, view, data);
  search.value = "@k1nd";
  search.dispatchEvent(new Event("input"));
  assert.match(resultList.innerHTML, /@k1ndworldhq/);
  assert.equal(status.textContent, "1 match");
  assert.deepEqual(view, {open:true, query:"@k1nd"});
  search.value = "missing";
  search.dispatchEvent(new Event("input"));
  assert.match(resultList.innerHTML, /Try another name or @handle/);
  assert.equal(status.textContent, "No matches");
  panel.open = false;
  panel.dispatchEvent(new Event("toggle"));
  assert.equal(view.open, false);
});
