import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";
import { escapeHtml } from "./util.js";

const ENDPOINT = "/api/owner/weekly-report";
const UK = "Europe/London";
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/;
const DAY_MS = 86_400_000;
const MAX_DAYS = 90;
const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", {timeZone:UK, dateStyle:"medium"});
const TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  timeZone:UK, day:"numeric", month:"short", year:"numeric", hour:"2-digit", minute:"2-digit", timeZoneName:"short",
});
const TODAY_FORMAT = new Intl.DateTimeFormat("en-GB", {timeZone:UK, year:"numeric", month:"2-digit", day:"2-digit"});
const NUMBER_FORMAT = new Intl.NumberFormat("en-GB", {maximumFractionDigits:2});
const GROUPS = new Map([
  ["safety", ["Safety", ["Safety cases received", "Safety cases closed", "Urgent safety cases received", "Urgent cases acknowledged", "Median time to acknowledge urgent cases received"]]],
  ["appeals", ["Appeals", ["Appeals received", "Appeals upheld", "Appeals overturned", "Appeals corrected"]]],
  ["deletion", ["Account deletion", ["Deletion requests received", "Deletion requests completed", "Deletion requests cancelled"]]],
  ["workload", ["Workload now", ["Open safety cases", "Open urgent cases awaiting acknowledgement", "Safety cases past a recorded deadline", "Pending appeals", "Pending deletion requests", "Overdue deletion requests"]]],
]);
const MEDIAN = "Median time to acknowledge urgent cases received";

function parseDay(date) {
  if (typeof date !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) return NaN;
  const time = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? time : NaN;
}

function ukToday() {
  const parts = Object.fromEntries(TODAY_FORMAT.formatToParts(new Date()).map(part => [part.type, part.value]));
  return parts.year + "-" + parts.month + "-" + parts.day;
}

function checkRange(from, to) {
  if (!from && !to) return null;
  const start = parseDay(from), end = parseDay(to);
  if (!Number.isFinite(start)) return {message:"Choose a valid start date.", field:"from"};
  if (!Number.isFinite(end)) return {message:"Choose a valid end date.", field:"to"};
  if (to < from) return {message:"The end date must be on or after the start date.", field:"to"};
  if (end - start >= MAX_DAYS * DAY_MS) return {message:"Choose a period of 90 days or fewer.", field:"to"};
  if (to > ukToday()) return {message:"Choose an end date up to today in the UK.", field:"to"};
  return null;
}

function checkedReport(raw, expected) {
  const {from, to, timeZone, asOf, groups} = raw || {};
  const stamp = typeof asOf === "string" && UTC_TIMESTAMP.test(asOf) ? Date.parse(asOf) : NaN;
  if (!from || !to || checkRange(from, to) || timeZone !== UK || !Number.isFinite(stamp) || !Array.isArray(groups)
      || (expected && (from !== expected.from || to !== expected.to))) throw new Error("Unconfirmed report");
  const seen = new Set();
  const checked = groups.map(group => {
    const allowed = GROUPS.get(group?.id);
    if (!allowed || seen.has(group.id) || group.label !== allowed[0] || !Array.isArray(group.metrics))
      throw new Error("Unrecognised report group");
    seen.add(group.id);
    const metrics = new Set();
    const entries = group.metrics.map(metric => {
      const label = metric?.label, unit = label === MEDIAN ? "minutes" : "count", value = metric?.value;
      if (!allowed[1].includes(label) || metrics.has(label) || metric.unit !== unit
          || (value !== null && (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER
            || (unit === "count" && !Number.isInteger(value))))) throw new Error("Unrecognised report metric");
      metrics.add(label);
      return {label, value, unit};
    });
    return {id:group.id, label:allowed[0], metrics:entries};
  });
  return {from, to, asOf:asOf.replace(/\+00:00$/, "Z"), groups:checked};
}

function reportCsv(report) {
  const rows = report.groups.flatMap(group => group.metrics.filter(metric => metric.value !== null).map(metric => [
    group.id === "workload" ? "" : report.from, group.id === "workload" ? "" : report.to, report.asOf,
    group.id === "workload" ? "Current snapshot" : "Selected period",
    group.label, metric.label, String(metric.value), metric.unit,
  ]));
  if (!rows.length) return "";
  const header = ["From (UK)", "To (UK)", "As of (UTC)", "Scope", "Group", "Metric", "Value", "Unit"];
  return [header, ...rows].map(row => row.map(value => '"' + value.replaceAll('"', '""') + '"').join(",")).join("\r\n") + "\r\n";
}

function resultsHtml(report) {
  const date = value => DAY_FORMAT.format(parseDay(value));
  const asOf = TIME_FORMAT.format(new Date(report.asOf));
  const groups = report.groups.filter(group => group.metrics.length);
  const groupHtml = group => `<section class="owner-weekly-group">
    <h3>${escapeHtml(group.label)}</h3>
    ${group.id === "workload" ? `<p>Open items at <time datetime="${report.asOf}">${escapeHtml(asOf)}</time>. This snapshot is independent of the date range.</p>` : ""}
    <dl>${group.metrics.map(metric => `<div><dt>${escapeHtml(metric.label)}</dt>
      <dd>${metric.value === null ? (metric.unit === "minutes" ? "No timing sample" : "Not available") : NUMBER_FORMAT.format(metric.value) + (metric.unit === "minutes" ? " min" : "")}</dd></div>`).join("")}</dl>
  </section>`;
  const period = groups.filter(group => group.id !== "workload");
  return `<h3 tabindex="-1" data-weekly-result-heading>${escapeHtml(date(report.from))} to ${escapeHtml(date(report.to))}</h3>
    <p>UK dates, inclusive. Figures as of <time datetime="${report.asOf}">${escapeHtml(asOf)}</time>.</p>
    <p>Totals come from retained records.</p>
    ${groups.length ? "" : "<p>No reporting figures are available for these dates.</p>"}
    ${period.some(group => group.id === "safety") ? '<p>Cases closed may have been received earlier. Urgent acknowledgement follows cases received during the selected dates, through the report time.</p>' : ""}
    ${period.length ? `<div class="owner-weekly-groups">${period.map(groupHtml).join("")}</div>` : ""}
    ${groups.some(group => group.id === "workload") ? `<div class="owner-weekly-snapshot">${groupHtml(groups.find(group => group.id === "workload"))}</div>` : ""}`;
}

export function mountOwnerWeeklyReport(panel, hasAccess) {
  if (!panel?.querySelector || !hasAccess()) return () => {};
  panel.innerHTML = `<details class="owner-weekly" data-weekly-disclosure>
    <summary>Weekly report</summary>
    <div class="owner-weekly-content">
      <p id="owner-weekly-date-help">Choose up to 90 days. The report starts with the last seven completed UK dates.</p>
      <form class="owner-weekly-form" data-weekly-form novalidate>
        <div class="owner-weekly-dates">
          <label><span>From (UK)</span><input type="date" name="from" aria-describedby="owner-weekly-date-help owner-weekly-error"></label>
          <label><span>To (UK)</span><input type="date" name="to" aria-describedby="owner-weekly-date-help owner-weekly-error"></label>
        </div>
        <div class="owner-weekly-actions">
          <button type="submit" class="btn btn-teal" data-weekly-run>Update report</button>
          <a class="btn btn-ghost" data-weekly-download hidden>Download CSV</a>
        </div>
      </form>
      <p role="alert" id="owner-weekly-error" tabindex="-1" data-weekly-error hidden></p>
      <p role="status" data-weekly-status></p>
      <div class="owner-weekly-results" data-weekly-results></div>
    </div>
  </details>`;
  const disclosure = panel.querySelector("[data-weekly-disclosure]");
  const form = panel.querySelector("[data-weekly-form]");
  const submit = panel.querySelector("[data-weekly-run]");
  const download = panel.querySelector("[data-weekly-download]");
  const error = panel.querySelector("[data-weekly-error]");
  const status = panel.querySelector("[data-weekly-status]");
  const results = panel.querySelector("[data-weekly-results]");
  const {from, to} = form.elements;
  let alive = true, attempted = false, request = null, objectUrl = null;
  const active = () => alive && panel.isConnected && hasAccess();

  function showError(message = "", field = null) {
    error.textContent = message;
    error.hidden = !message;
    [from, to].forEach(input => input.setAttribute("aria-invalid", String(input === field)));
    field?.focus();
  }

  function clearReport() {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
    download.removeAttribute("href");
    download.hidden = true;
    results.innerHTML = "";
  }

  function stopRequest() {
    request?.abort();
    request = null;
    form.setAttribute("aria-busy", "false");
    submit.disabled = false;
  }

  async function load(manual = false) {
    if (!active() || !disclosure.open || request) return;
    const problem = checkRange(from.value, to.value);
    if (problem) {
      showError(problem.message, form.elements[problem.field]);
      return;
    }
    attempted = true;
    const selected = from.value && {from:from.value, to:to.value};
    const query = selected ? "?" + new URLSearchParams(selected) : "";
    const focusAt = document.activeElement;
    const controller = new AbortController();
    request = controller;
    const live = () => active() && disclosure.open && request === controller;
    showError();
    clearReport();
    status.textContent = "Loading weekly report…";
    submit.textContent = "Update report";
    submit.disabled = true;
    form.setAttribute("aria-busy", "true");
    try {
      const payload = await serverRequest(ENDPOINT + query, {signal:controller.signal, cache:"no-store"});
      if (!live()) return;
      const report = checkedReport(payload.report, selected);
      from.value = report.from;
      to.value = report.to;
      results.innerHTML = resultsHtml(report);
      const csv = reportCsv(report);
      if (csv) {
        objectUrl = URL.createObjectURL(new Blob([csv], {type:"text/csv;charset=utf-8"}));
        download.href = objectUrl;
        download.download = `k1nd-weekly-report-${report.from}-to-${report.to}.csv`;
        download.hidden = false;
      }
      status.textContent = "";
      if (manual && (document.activeElement === focusAt || document.activeElement === document.body))
        results.querySelector("[data-weekly-result-heading]")?.focus();
    } catch (failure) {
      if (!live()) return;
      clearReport();
      status.textContent = "";
      showError([401, 403].includes(failure.status)
        ? "Unlock Owner controls again to view reporting figures."
        : "We couldn’t load the weekly report. Try again.");
      submit.textContent = "Try again";
      if (manual && (document.activeElement === focusAt || document.activeElement === document.body)) error.focus();
    } finally {
      if (live()) stopRequest();
    }
  }

  disclosure.addEventListener("toggle", () => {
    if (!active()) return;
    if (!disclosure.open && request) {
      stopRequest();
      status.textContent = "";
      attempted = false;
    } else if (disclosure.open && !attempted) void load();
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    void load(true);
  });
  form.addEventListener("input", () => {
    if (!active()) return;
    stopRequest();
    clearReport();
    showError();
    status.textContent = "";
    submit.textContent = "Update report";
  });
  download.addEventListener("click", event => {
    if (!active() || !objectUrl) event.preventDefault();
  });

  const today = ukToday();
  from.max = today;
  to.max = today;
  return () => {
    alive = false;
    stopRequest();
    clearReport();
    panel.innerHTML = "";
  };
}
