// node --test tools/photo_attachment_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { MAX_PHOTO_BYTES, validatePhotoFile, prepareUploadedPhoto, bindPhotoEvidence, bindPublicationPhoto } from "../assets/js/lib/photoAttachment.js";

const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z8iUAAAAASUVORK5CYII=","base64");
function upload(bytes=png,type="image/png") {
  return {file:new File([bytes],"fictional.png",{type}),dataUrl:`data:${type};base64,${bytes.toString("base64")}`};
}
test("publication uses the exact immutable file and preview bytes that were inspected", async () => {
  const input=upload(); const prepared=await prepareUploadedPhoto(input);
  assert.equal(prepared.sha256,createHash("sha256").update(png).digest("hex"));
  assert.equal(prepared.file,input.file); assert.equal(prepared.bytes,png.length);
  input.dataUrl=upload(Buffer.concat([png,Buffer.from("changed")])).dataUrl;
  assert.notEqual(prepared.imageUrl,input.dataUrl);
  const result={outcome:"clean",sha256:prepared.sha256,media:{bytes:png.length,contentType:"image/png"}};
  assert.equal(bindPhotoEvidence(prepared,result),result);
});
test("changed preview bytes, wrong MIME or mismatched server evidence cannot publish", async () => {
  const input=upload();
  await assert.rejects(prepareUploadedPhoto({...input,dataUrl:upload(Buffer.concat([png,Buffer.from("changed")])).dataUrl}),/no longer matches/);
  await assert.rejects(prepareUploadedPhoto({...input,dataUrl:input.dataUrl.replace("image/png","image/jpeg")}),/couldn’t verify/);
  const prepared=await prepareUploadedPhoto(input);
  assert.throws(()=>bindPhotoEvidence(prepared,{outcome:"clean",sha256:"f".repeat(64)}),/did not match/);
  assert.throws(()=>bindPhotoEvidence(prepared,{outcome:"clean",sha256:prepared.sha256,media:{bytes:1,contentType:"image/png"}}),/did not match/);
});
test("a clean verdict without verifiable evidence remains held, while warnings/blocks remain intact", async () => {
  const prepared=await prepareUploadedPhoto(upload());
  assert.equal(bindPhotoEvidence(prepared,{outcome:"clean"}).outcome,"review");
  assert.equal(bindPhotoEvidence(prepared,{outcome:"block"}).outcome,"block");
  assert.equal(bindPhotoEvidence(prepared,{outcome:"review",category:"media_service_unavailable"}).category,"media_service_unavailable");
});
test("the accepted size is exactly 1.5 MB and unsupported/empty files are rejected", async () => {
  const exact=Buffer.alloc(MAX_PHOTO_BYTES); png.copy(exact);
  validatePhotoFile(upload(exact).file);
  assert.equal((await prepareUploadedPhoto(upload(exact))).bytes,MAX_PHOTO_BYTES);
  assert.throws(()=>validatePhotoFile(upload(Buffer.alloc(MAX_PHOTO_BYTES+1)).file),/1.5 MB/);
  assert.throws(()=>validatePhotoFile(new File([],"empty.png",{type:"image/png"})),/1.5 MB/);
  assert.throws(()=>validatePhotoFile(new File([png],"image.svg",{type:"image/svg+xml"})),/PNG, JPEG, WebP or GIF/);
});
test("the photo sent for publication is the independently verified server-prepared copy", async () => {
  const original = await prepareUploadedPhoto(upload(Buffer.concat([png, Buffer.from("private file metadata")])));
  const cleanHash = createHash("sha256").update(png).digest("hex");
  const evidence = {outcome:"review", sourceSha256:original.sha256, sha256:cleanHash,
    preparedImage:upload().dataUrl, media:{bytes:png.length,contentType:"image/png"}};
  const bound = await bindPublicationPhoto(original,evidence);
  assert.notEqual(bound.imageUrl,original.imageUrl);
  assert.equal(bound.imageUrl,evidence.preparedImage);
  assert.equal(bound.analysis.sha256,cleanHash);
  assert.equal(bound.analysis.outcome,"review");
  assert.equal(bound.analysis.preparedImage,undefined);
  await assert.rejects(bindPublicationPhoto(original,{...evidence,sourceSha256:"a".repeat(64)}),/did not match/);
  await assert.rejects(bindPublicationPhoto(original,{...evidence,preparedImage:original.imageUrl}),/did not match/);
  await assert.rejects(bindPublicationPhoto(original,{outcome:"review"}),/draft is still here/);
});
