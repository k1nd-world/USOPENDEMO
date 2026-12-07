import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

let reportOwner = null;
let reportGeneration = 0;
const reportCache = new Map();
const retryMemory = new Map();
const retryKey = (owner) => "k1nd.appeal-delivery.v1:" + encodeURIComponent(owner);
const targetKey = (type, id) => JSON.stringify([type,id]);

export function replaceMemberReportCache(owner, reports = []) {
  reportGeneration += 1;
  reportOwner = owner || null;
  reportCache.clear();
  if (!owner) return;
  for (const report of reports) cacheMemberReport(owner, report);
}

export function cacheMemberReport(owner, report) {
  if (!owner || report?.reporterId !== owner || report.source !== "server" || !["post","comment"].includes(report.targetType)) return;
  if (reportOwner !== owner) { reportCache.clear(); reportOwner = owner; }
  reportCache.set(targetKey(report.targetType,report.targetId), report);
}

export function getCachedMemberReport(owner, type, id) {
  return owner && reportOwner === owner ? reportCache.get(targetKey(type,id)) || null : null;
}

export function clearMemberSafetyCache() {
  reportGeneration += 1;
  reportOwner = null;
  reportCache.clear();
  retryMemory.clear();
}

export async function getMemberAppeals() {
  const result = await serverRequest("/api/appeals/history");
  if (!Array.isArray(result.appeals) || !Array.isArray(result.decisions)) throw new Error("Your appeal history could not be confirmed.");
  return result;
}
export async function getAppealReviewQueue() { return serverRequest("/api/appeals/review"); }
export async function getReportReviewQueue() { return serverRequest("/api/reports/review"); }
const post = (path,payload) => serverRequest(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});

export async function sendMemberReport(owner, payload) {
  const generation = reportGeneration;
  const result = await post("/api/reports",payload);
  if (result.durable !== true || result.report?.reporterId !== owner || result.report?.source !== "server")
    throw new Error("The server did not confirm receipt of this report. Try again.");
  if (generation === reportGeneration && (!reportOwner || reportOwner === owner)) cacheMemberReport(owner,result.report);
  return result;
}
export const resolveMemberReport = (payload) => post("/api/reports/resolve",payload);
export const decideMemberAppeal = (payload) => post("/api/appeals/adjudicate",payload);

function validRetry(value,owner) {
  return value && value.userId === owner && /^ap_/.test(value.id) && /^rcpt_/.test(value.receiptId || "") &&
    typeof value.statement === "string" && value.statement.length >= 12 && value.statement.length <= 600;
}

// Only undelivered attempts live on this device. Confirmed history stays on the
// server; a failed request can be retried with the same immutable identity.
export function pendingMemberAppeals(owner) {
  if (!owner) return [];
  if (retryMemory.has(owner)) return retryMemory.get(owner);
  let rows = [];
  try { const saved = JSON.parse(localStorage.getItem(retryKey(owner)) || "[]"); if (Array.isArray(saved)) rows = saved.filter(row => validRetry(row,owner)).slice(-50); }
  catch { /* The UI reports persistence failure when saving an attempt. */ }
  retryMemory.set(owner,rows);
  return rows;
}

function writeRetries(owner,rows) {
  retryMemory.set(owner,rows);
  try { localStorage.setItem(retryKey(owner),JSON.stringify(rows)); return true; }
  catch { return false; }
}

export function keepPendingMemberAppeal(owner,attempt) {
  if (!validRetry(attempt,owner)) return false;
  const rows = pendingMemberAppeals(owner).filter(row => row.id !== attempt.id);
  return writeRetries(owner,[...rows,attempt].slice(-50));
}

export function forgetPendingMemberAppeal(owner,id) {
  return writeRetries(owner,pendingMemberAppeals(owner).filter(row => row.id !== id));
}
