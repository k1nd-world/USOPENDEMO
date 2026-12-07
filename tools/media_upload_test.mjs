// node --test tools/media_upload_test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyseUploadedMedia, runMediaEvidenceTests } from "../assets/js/mediaIntelligence.js";
import { MAX_PHOTO_BYTES, PhotoAttachmentError } from "../assets/js/lib/photoAttachment.js";

test("the inspected request carries the selected file unchanged", async t => {
  const file=new File([new Uint8Array([137,80,78,71])],"fictional.png",{type:"image/png"});
  let body;
  t.mock.method(globalThis,"fetch",async (_,options) => {
    body=options.body;
    return {ok:true,status:200,json:async () => ({ok:true,sha256:"a".repeat(64),media:{bytes:file.size,contentType:file.type},
      ocr:{ok:true,text:"",confidence:0},visualClassifier:{status:"active",safetySignals:[]},serverMediaDecision:{outcome:"clean"}})};
  });
  const result=await analyseUploadedMedia(file,"A match photo.");
  assert.equal(body,file); assert.equal(result.sha256,"a".repeat(64)); assert.equal(result.outcome,"clean");
});
test("unsupported and oversized files fail beside the chooser before upload", async t => {
  let requests=0; t.mock.method(globalThis,"fetch",async () => {requests++;});
  await assert.rejects(analyseUploadedMedia(new File(["x"],"file.svg",{type:"image/svg+xml"})),PhotoAttachmentError);
  await assert.rejects(analyseUploadedMedia(new File([new Uint8Array(MAX_PHOTO_BYTES+1)],"big.png",{type:"image/png"})),/1.5 MB/);
  assert.equal(requests,0);
});
test("correctable server file errors differ from unavailable analysis and both stay fail-closed", async t => {
  const file=new File(["fictional"],"fictional.png",{type:"image/png"});
  let status=413;
  t.mock.method(globalThis,"fetch",async () => ({ok:false,status,json:async () => ({ok:false,error:status===413 ? "Choose an image up to 1.5 MB." : "Unavailable"})}));
  await assert.rejects(analyseUploadedMedia(file),/1.5 MB/);
  status=503;
  const result=await analyseUploadedMedia(file);
  assert.equal(result.outcome,"review"); assert.equal(result.category,"media_service_unavailable");
});
test("existing embedded-content and visual-safety fixtures retain their outcomes", () => {
  const failed=runMediaEvidenceTests().filter(result => !result.pass);
  assert.deepEqual(failed.map(result => ({label:result.label,expected:result.expect,actual:result.result.outcome})),[]);
});
