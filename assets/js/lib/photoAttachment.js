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
  const digest = globalThis.crypto?.subtle ? await globalThis.crypto.subtle.digest("SHA-256", bytes) : null;
  const sha256 = digest ? [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("") : null;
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
