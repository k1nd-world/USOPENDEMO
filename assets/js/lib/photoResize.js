import { getCsrfToken } from "../serverPlatform.js?v=4.24.1.brand1";
import { MAX_PHOTO_BYTES, PHOTO_ACCEPT, PHOTO_TYPES, PhotoAttachmentError, validatePhotoFile } from "./photoAttachment.js";

const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_PIXELS = 52_000_000;
const POST_MAX_EDGE = 2048;
const AVATAR_MAX_EDGE = 512;
const JPEG_QUALITIES = [.88, .76, .64];
const MIME_BY_EXTENSION = {
  jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png", webp:"image/webp",
  gif:"image/gif", heic:"image/heic", heif:"image/heif",
};
const HEIF_TYPES = ["image/heic", "image/heif"];
const INPUT_TYPES = [...PHOTO_TYPES, ...HEIF_TYPES];
export const POST_PHOTO_ACCEPT = [PHOTO_ACCEPT, ...HEIF_TYPES, ".heic", ".heif"].join(",");
export const AVATAR_PHOTO_ACCEPT = [...INPUT_TYPES.filter(type => type !== "image/gif"), ".heic", ".heif"].join(",");

function photoType(file) {
  const mime = file.type.toLowerCase();
  if (INPUT_TYPES.includes(mime)) return mime;
  if (mime === "image/heic-sequence" || mime === "image/heif-sequence") return mime.replace("-sequence", "");
  if (mime && mime !== "application/octet-stream") return "";
  const extension = file.name.split(".").pop().toLowerCase();
  return Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : "";
}

function checkCancelled(signal) {
  if (signal?.aborted) throw signal.reason || new DOMException("Photo preparation was cancelled.", "AbortError");
}

function openPhoto(image, url, signal) {
  return new Promise((resolve, reject) => {
    const done = (error) => {
      image.onload = image.onerror = null;
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => done(signal.reason || new DOMException("Photo preparation was cancelled.", "AbortError"));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, {once:true});
    image.onload = () => done();
    image.onerror = () => done(new PhotoAttachmentError("We couldn’t open this photo. Try choosing another image."));
    image.src = url;
  });
}

async function canvasJpeg(image, signal, maxEdge) {
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (!width || !height || width * height > MAX_SOURCE_PIXELS || Math.max(width, height) > 12_000) {
    throw new PhotoAttachmentError("This photo’s resolution is too high. Try a photo up to 52 megapixels.");
  }
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", {alpha:false});
  if (!context) throw new PhotoAttachmentError("We couldn’t resize this photo. Try another image.");
  let scale = Math.min(1, maxEdge / Math.max(width, height));
  try {
    // Reduce JPEG quality first, then use a smaller canvas if needed.
    for (let pass = 0; pass < 3; pass++, scale *= .75) {
      checkCancelled(signal);
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      for (const quality of JPEG_QUALITIES) {
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
        checkCancelled(signal);
        if (blob?.type === "image/jpeg" && blob.size > 0 && blob.size <= MAX_PHOTO_BYTES) return blob;
      }
    }
    throw new PhotoAttachmentError("We couldn’t make this photo small enough. Try a smaller image.");
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof PhotoAttachmentError) throw error;
    throw new PhotoAttachmentError("We couldn’t resize this photo. Try another image.");
  } finally {
    canvas.width = canvas.height = 0;
  }
}

async function prepareHeifOnServer(file, signal, avatar, invitation) {
  const endpoint = avatar ? "/api/profile/avatar/prepare-heic" : "/api/media/prepare-heic";
  const headers = {"Content-Type":file.type, "X-K1ND-CSRF":getCsrfToken()};
  if (typeof invitation === "string") {
    if (!invitation) throw Object.assign(new PhotoAttachmentError("Enter your profile invitation code first."), {code:"signup_invitation"});
    headers["X-K1ND-Profile-Form"] = "invitation";
    headers["X-K1ND-Profile-Invitation"] = invitation;
  }
  let response;
  try {
    response = await fetch(endpoint, {
      method:"POST", credentials:"same-origin", signal, body:file,
      headers,
    });
  } catch {
    checkCancelled(signal);
    throw new PhotoAttachmentError("We couldn’t prepare this iPhone photo. Check your connection and try again.");
  }
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const problem = new PhotoAttachmentError(details?.error || "We couldn’t prepare this iPhone photo. Try choosing it again or use a JPEG.");
    if (details?.code === "signup_invitation") problem.code = details.code;
    throw problem;
  }
  return response.blob();
}

export async function resizeSelectedPhoto(original, signal, {purpose = "post", invitation} = {}) {
  const type = photoType(original);
  const avatar = purpose === "avatar";
  if (avatar && (!type || type === "image/gif")) throw new PhotoAttachmentError("Choose a JPEG, PNG, WebP or iPhone HEIC or HEIF photo.");
  if (!type) throw new PhotoAttachmentError("Choose a PNG, JPEG, WebP or GIF image, or an iPhone HEIC or HEIF photo.");
  if (!original.size) throw new PhotoAttachmentError("This photo is empty. Choose another image.");
  if (original.size > MAX_SOURCE_BYTES) throw new PhotoAttachmentError("Choose an original photo up to 32 MB.");
  const heif = HEIF_TYPES.includes(type);
  const file = type === original.type ? original : new File([original], original.name, {type});
  if (!avatar && !heif && file.size <= MAX_PHOTO_BYTES) return file;
  if (type === "image/gif") throw new PhotoAttachmentError("Choose a GIF up to 1.5 MB to keep its animation.");

  checkCancelled(signal);
  const url = URL.createObjectURL(file);
  const image = new Image();
  let ready;
  try {
    let native = true;
    try { await openPhoto(image, url, signal); }
    catch (error) {
      checkCancelled(signal);
      if (!heif) throw error;
      native = false;
    }
    ready = native ? await canvasJpeg(image, signal, avatar ? AVATAR_MAX_EDGE : POST_MAX_EDGE) : await prepareHeifOnServer(file, signal, avatar, invitation);
  } finally {
    image.removeAttribute("src");
    URL.revokeObjectURL(url);
  }

  if (ready.type !== "image/jpeg") throw new PhotoAttachmentError("We couldn’t prepare this photo. Try another image.");
  const name = file.name.replace(/\.[^.]*$/u, "") || "photo";
  const resized = new File([ready], `${name}.jpg`, {type:"image/jpeg"});
  validatePhotoFile(resized);
  return resized;
}
