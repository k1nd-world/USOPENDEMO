// Device-local storage for the signed-in author's Create draft.
const DRAFTS = "drafts";
const PHOTOS = "photos";
const PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_PHOTO_SIZE = 1.5 * 1024 * 1024;
const attachmentIds = new WeakMap();
const tabId = Math.random().toString(36).slice(2);
let revisionTime = 0;
let revisionSequence = 0;
let database;
let opening;

export function createPostDraftRevision() {
  const now = Date.now();
  if (now > revisionTime) { revisionTime = now; revisionSequence = 0; }
  else revisionSequence++;
  return `${String(revisionTime).padStart(13, "0")}-${String(revisionSequence).padStart(8, "0")}-${tabId}`;
}

function rememberRevision(revision) {
  if (!/^\d{13}-\d{8}-/.test(revision || "")) return;
  const [time, sequence] = revision.split("-").map(Number);
  if (time > revisionTime || (time === revisionTime && sequence > revisionSequence)) {
    revisionTime = time;
    revisionSequence = sequence;
  }
}

function ownerId(owner) {
  return owner?.authenticated === true && owner.canPost === true &&
    typeof owner.id === "string" && owner.id ? owner.id : null;
}

function openDatabase() {
  opening ||= new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open("k1nd-create-drafts", 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      request.result.createObjectStore(DRAFTS);
      request.result.createObjectStore(PHOTOS);
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Draft storage is blocked."));
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) { request.result.close(); return; }
      database = request.result;
      const reset = () => { database = null; opening = null; };
      database.onversionchange = () => { database.close(); reset(); };
      database.onclose = reset;
      resolve(database);
    };
  }).catch(error => { opening = null; throw error; });
  return opening;
}

function withStores(mode, run) {
  const start = db => new Promise((resolve, reject) => {
    const transaction = db.transaction([DRAFTS, PHOTOS], mode);
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error || new Error("Draft storage did not finish."));
    run(transaction.objectStore(DRAFTS), transaction.objectStore(PHOTOS), value => { result = value; });
  });
  return database ? start(database) : openDatabase().then(start);
}

function asDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(reader.error || new Error("The saved photo could not be read."));
    reader.readAsDataURL(file);
  });
}

function usablePhoto(file) {
  return typeof Blob !== "undefined" && file instanceof Blob && PHOTO_TYPES.has(file.type) &&
    file.size > 0 && file.size <= MAX_PHOTO_SIZE;
}

export async function loadPostDraft(owner) {
  const id = ownerId(owner);
  if (!id) return {ok:false, status:"unavailable"};
  try {
    const {record, attachment} = await withStores("readonly", (drafts, photos, done) => {
      const draft = drafts.get(id);
      const photo = photos.get(id);
      photo.onsuccess = () => done({record:draft.result, attachment:photo.result});
    });
    const revision = record?.revision || null;
    rememberRevision(revision);
    if (!record?.draft) return {ok:true, status:"empty", draft:null, revision};
    const {photoId, ...draft} = record.draft;
    draft.upload = null;
    if (photoId) {
      if (photoId !== attachment?.id || !usablePhoto(attachment.file)) return {ok:false, status:"partial", draft, revision};
      try {
        const file = attachment.file;
        draft.upload = {file, dataUrl:await asDataUrl(file), name:attachment.name, size:file.size, type:file.type};
        attachmentIds.set(file, photoId);
      } catch {
        return {ok:false, status:"partial", draft, revision};
      }
    }
    return {ok:true, status:"saved", draft, revision};
  } catch {
    return {ok:false, status:"unavailable"};
  }
}

export async function savePostDraft(owner, snapshot, revision) {
  const id = ownerId(owner);
  if (!id || !revision || (snapshot.upload && !usablePhoto(snapshot.upload.file))) return {ok:false, status:"unavailable"};
  const file = snapshot.upload?.file;
  const photoId = file ? attachmentIds.get(file) || revision : null;
  if (file) attachmentIds.set(file, photoId);
  const draft = {text:snapshot.text, sport:snapshot.sport, photoKey:file ? null : snapshot.photoKey, photoId};
  if ((photoId || draft.photoKey) && snapshot.photoDescription) draft.photoDescription = snapshot.photoDescription;
  const hasContent = Boolean(draft.text || draft.photoKey || file || draft.sport !== "tennis");
  try {
    return await withStores("readwrite", (drafts, photos, done) => {
      const latest = drafts.get(id);
      latest.onsuccess = () => {
        if (latest.result?.revision > revision) { done({ok:false, status:"unavailable"}); return; }
        const previousPhoto = latest.result?.draft?.photoId;
        if (file && previousPhoto !== photoId) photos.put({id:photoId, file, name:snapshot.upload.name}, id);
        else if (!file && previousPhoto) photos.delete(id);
        drafts.put({revision, draft:hasContent ? draft : null}, id);
        done({ok:true, status:hasContent ? "saved" : "empty"});
      };
    });
  } catch {
    return {ok:false, status:"unavailable"};
  }
}

export async function clearPostDraft(owner, expectedRevision) {
  const id = ownerId(owner);
  if (!id) return {ok:false, cleared:false};
  try {
    return await withStores("readwrite", (drafts, photos, done) => {
      const latest = drafts.get(id);
      latest.onsuccess = () => {
        if (expectedRevision && latest.result?.revision && latest.result.revision !== expectedRevision) {
          done({ok:true, cleared:false}); return;
        }
        rememberRevision(latest.result?.revision);
        const revision = createPostDraftRevision();
        drafts.put({revision, draft:null}, id);
        photos.delete(id);
        done({ok:true, cleared:true, revision});
      };
    });
  } catch {
    return {ok:false, cleared:false};
  }
}
