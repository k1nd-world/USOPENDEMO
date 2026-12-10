export const MAX_PHOTO_BYTES = 1536 * 1024;
export const PHOTO_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const PHOTO_ACCEPT = PHOTO_TYPES.join(",");

export class PhotoAttachmentError extends Error {
  constructor(message) { super(message); this.name = "PhotoAttachmentError"; this.code = "photo_attachment_invalid"; }
}

export function validatePhotoFile(file) {
  if (!file || !PHOTO_TYPES.includes(file.type)) throw new PhotoAttachmentError("Choose a PNG, JPEG, WebP or GIF image.");
  if (!Number.isInteger(file.size) || file.size <= 0 || file.size > MAX_PHOTO_BYTES) throw new PhotoAttachmentError("Choose an image up to 1.5 MB.");
}

async function photoHash(bytes) {
  const digest = globalThis.crypto?.subtle ? await globalThis.crypto.subtle.digest("SHA-256", bytes) : null;
  return digest ? Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("") : null;
}

export async function prepareUploadedPhoto(upload) {
  const file = upload?.file;
  validatePhotoFile(file);
  const imageUrl = upload.dataUrl;
  const match = typeof imageUrl === "string" && /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/u.exec(imageUrl);
  if (!match || match[1] !== file.type || typeof file.arrayBuffer !== "function") throw new PhotoAttachmentError("We couldn’t verify this photo. Choose it again before publishing.");
  if (match[2].length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4) throw new PhotoAttachmentError("Choose an image up to 1.5 MB.");
  let preview;
  try { preview = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0)); }
  catch (_) { throw new PhotoAttachmentError("We couldn’t read this photo. Choose it again before publishing."); }
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); }
  catch (_) { throw new PhotoAttachmentError("We couldn’t read this photo. Choose it again before publishing."); }
  if (bytes.length !== file.size || preview.length !== bytes.length || bytes.some((value, index) => value !== preview[index])) {
    throw new PhotoAttachmentError("The photo preview no longer matches the selected file. Choose it again before publishing.");
  }
  // The server remains authoritative. Where Web Crypto is available, also
  // detect mismatched inspection responses before asking for publication.
  const sha256 = await photoHash(bytes);
  return Object.freeze({file, imageUrl, sha256, bytes:bytes.length, type:file.type});
}

export function bindPhotoEvidence(photo, analysis) {
  const hash = analysis?.sha256;
  if (hash && (!/^[a-f0-9]{64}$/u.test(hash) || (photo.sha256 && hash !== photo.sha256))) {
    throw new PhotoAttachmentError("The photo check did not match this image. Keep your draft and choose the photo again.");
  }
  if (analysis?.media && (analysis.media.bytes !== photo.bytes || analysis.media.contentType !== photo.type)) {
    throw new PhotoAttachmentError("The photo check did not match this image. Keep your draft and choose the photo again.");
  }
  if (analysis?.outcome === "clean" && !hash) return {
    ...analysis, outcome:"review", category:"media_evidence_unavailable",
    reason:"The image check did not return a verifiable result. The photo has not been cleared for publication.",
  };
  return analysis;
}

export async function bindPublicationPhoto(photo, analysis) {
  const { preparedImage, sourceSha256, ...evidence } = analysis || {};
  if (!preparedImage || !evidence.sha256 || !evidence.media) {
    throw new PhotoAttachmentError("We couldn’t prepare this photo for publication. Your draft is still here. Try the photo check again.");
  }
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/u.exec(preparedImage);
  if (!/^[a-f0-9]{64}$/u.test(sourceSha256) || (photo.sha256 && photo.sha256 !== sourceSha256)
      || !match || match[1] !== photo.type || match[2].length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4) {
    throw new PhotoAttachmentError("The prepared photo did not match your upload. Choose the photo again.");
  }
  let bytes;
  try { bytes = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0)); }
  catch (_) { throw new PhotoAttachmentError("We couldn’t read the prepared photo. Try the photo check again."); }
  if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) throw new PhotoAttachmentError("Choose an image up to 1.5 MB.");
  return {
    imageUrl: preparedImage,
    analysis: bindPhotoEvidence({type:match[1], bytes:bytes.length, sha256:await photoHash(bytes)}, evidence),
  };
}
