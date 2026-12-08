import assert from "node:assert/strict";
import { mock, test } from "node:test";

const lib = new URL("../assets/js/lib/", import.meta.url);
const openings = [];
mock.module(new URL("modal.js", lib), { exports:{ openModal:options => openings.push(options) } });
const { openPostPhoto, postPhotoHtml } = await import(new URL("postPhoto.js", lib));

test("a posted photo keeps its description and can be expanded by a guest", () => {
  const html = postPhotoHtml({ imageUrl:"/sample.jpg?size=2&view=full", imageAlt:'A "centre court" portrait' });
  assert.match(html, /<button[^>]*type="button"[^>]*data-action="view-photo"[^>]*aria-haspopup="dialog"/);
  assert.ok(html.includes('src="/sample.jpg?size=2&amp;view=full"'));
  assert.match(html, /alt="A &quot;centre court&quot; portrait"/);
  assert.match(html, /aria-label="Expand photo: A &quot;centre court&quot; portrait"/);
  assert.match(html, /class="post-photo-expand" aria-hidden="true">\s*<svg/);
  assert.doesNotMatch(html, />Expand photo</);
  assert.equal(postPhotoHtml({}), "");
});

test("the expanded photo uses the same attachment and returns to its own button", () => {
  const button = {
    querySelector: () => ({ alt:"The court", getAttribute: () => "data:image/jpeg;base64,YQ==" }),
  };
  openPostPhoto(button);
  const modal = openings.at(-1);
  assert.equal(modal.title, "Post photo");
  assert.equal(modal.bodyHtml, '<img class="post-photo-expanded" src="data:image/jpeg;base64,YQ==" alt="The court">');
  assert.equal(modal.returnFocus(), button);
});

test("the lightbox carries its exact post ID so a later takedown can close it", () => {
  assert.match(postPhotoHtml({id:"post_a", imageUrl:"/fictional.jpg"}), /data-photo-post="post_a"/);
  openPostPhoto({
    dataset:{photoPost:"post_a"},
    querySelector:() => ({alt:"The court", getAttribute:() => "/fictional.jpg"}),
  });
  assert.match(openings.at(-1).bodyHtml, /data-open-photo-post="post_a"/);
});
