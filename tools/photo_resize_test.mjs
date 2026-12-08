import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PHOTO_BYTES } from "../assets/js/lib/photoAttachment.js";
import { POST_PHOTO_ACCEPT, resizeSelectedPhoto } from "../assets/js/lib/photoResize.js";

const fixture = (type, size, name) => new File([new Uint8Array(size)], name, {type});

function browser(t, {decode = true, width = 3024, height = 4032, encode = () => 180_000} = {}) {
  t.mock.method(URL, "createObjectURL", () => "blob:fixture");
  const revoke = t.mock.method(URL, "revokeObjectURL");
  const image = {
    naturalWidth:width, naturalHeight:height, removeAttribute:() => {},
    set src(_) { queueMicrotask(() => decode ? this.onload?.() : this.onerror?.()); },
  };
  const context = {fillRect:() => {}, drawImage:() => {}};
  const encodes = [];
  const canvas = {
    getContext:() => context,
    toBlob(callback, type, quality) {
      encodes.push({width:this.width, height:this.height, quality});
      callback(new Blob([new Uint8Array(encode(this.width, quality))], {type}));
    },
  };
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected network request"); });
  const oldImage = globalThis.Image;
  const oldDocument = globalThis.document;
  globalThis.Image = class { constructor() { return image; } };
  globalThis.document = {createElement:() => canvas};
  t.after(() => { globalThis.Image = oldImage; globalThis.document = oldDocument; });
  return {canvas, encodes, revoke};
}

test("large oriented JPEG uses a bounded canvas and lower quality until it fits", async t => {
  const {canvas, encodes, revoke} = browser(t, {
    encode:(width, quality) => quality === .88 ? MAX_PHOTO_BYTES + 1 : 600_000,
  });
  const original = fixture("image/jpeg", 8_000_000, "IMG_1234.JPG");
  const result = await resizeSelectedPhoto(original);
  assert.equal(result.type, "image/jpeg");
  assert.equal(result.size, 600_000);
  assert.deepEqual(encodes, [
    {width:1536, height:2048, quality:.88},
    {width:1536, height:2048, quality:.76},
  ]);
  assert.equal(canvas.height, 0);
  assert.equal(revoke.mock.calls.length, 1);
});

test("native HEIC stays on the device and converts even when the source is small", async t => {
  const {encodes} = browser(t);
  const result = await resizeSelectedPhoto(fixture("", 120_000, "IMG_1234.HEIC"));
  assert.equal(result.name, "IMG_1234.jpg");
  assert.equal(result.type, "image/jpeg");
  assert.ok(encodes.length);
  assert.match(POST_PHOTO_ACCEPT, /\.heic/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("unsupported native HEIC uses the app fallback with the original and accepts only a bounded JPEG", async t => {
  const {encodes} = browser(t, {decode:false});
  let request;
  fetch.mock.mockImplementation(async (path, options) => {
    request = {path, ...options};
    return new Response(new Uint8Array(20_000), {headers:{"Content-Type":"image/jpeg"}});
  });
  const source = fixture("image/heic", 3_000_000, "IMG_1234.heic");
  const result = await resizeSelectedPhoto(source);
  assert.equal(request.path, "/api/media/prepare-heic");
  assert.equal(request.method, "POST");
  assert.equal(request.credentials, "same-origin");
  assert.equal(request.body, source);
  assert.equal(request.headers["Content-Type"], "image/heic");
  assert.equal(result.size, 20_000);
  assert.equal(encodes.length, 0);
  fetch.mock.mockImplementation(async () => new Response(new Uint8Array(MAX_PHOTO_BYTES + 1), {headers:{"Content-Type":"image/jpeg"}}));
  await assert.rejects(resizeSelectedPhoto(source), /1.5 MB/);
});

test("signup HEIC fallback needs the invitation and sends it only to profile photo preparation", async t => {
  browser(t, {decode:false});
  const source = fixture("image/heic", 120_000, "IMG_1234.heic");
  await assert.rejects(resizeSelectedPhoto(source, undefined, {purpose:"avatar", invitation:""}), {code:"signup_invitation"});
  assert.equal(fetch.mock.callCount(), 0);

  fetch.mock.mockImplementation(async (path, options) => {
    assert.equal(path, "/api/profile/avatar/prepare-heic");
    assert.equal(options.headers["X-K1ND-Profile-Form"], "invitation");
    assert.equal(options.headers["X-K1ND-Profile-Invitation"], "fictional-code");
    assert.equal(options.body, source);
    return new Response(new Uint8Array(10_000), {headers:{"Content-Type":"image/jpeg"}});
  });
  const prepared = await resizeSelectedPhoto(source, undefined, {purpose:"avatar", invitation:"fictional-code"});
  assert.equal(prepared.type, "image/jpeg");
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () => Response.json({code:"signup_invitation", error:"Rejected invitation"}, {status:403}));
  await assert.rejects(resizeSelectedPhoto(source, undefined, {purpose:"avatar", invitation:"fictional-code"}), {code:"signup_invitation"});
});

test("small and animated GIF files keep their bytes while cancelled or oversized input fails safely", async t => {
  browser(t, {width:20_000,height:20_000});
  const gif = fixture("image/gif", 250_000, "animation.gif");
  assert.equal(await resizeSelectedPhoto(gif), gif);
  await assert.rejects(resizeSelectedPhoto(fixture("image/gif", MAX_PHOTO_BYTES + 1, "large.gif")), /keep its animation/);
  const source = fixture("image/jpeg", MAX_PHOTO_BYTES + 1, "large.jpg");
  await assert.rejects(resizeSelectedPhoto(source), /resolution is too high/);
  const controller = new AbortController();
  const pending = resizeSelectedPhoto(source, controller.signal);
  controller.abort();
  await assert.rejects(pending, {name:"AbortError"});
  assert.equal(fetch.mock.callCount(), 0);
});
