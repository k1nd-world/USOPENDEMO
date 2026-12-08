// assets/js/lib/router.js — dependency-free history router with dynamic routes.
// Exact routes remain the default. Pattern routes such as /user/:id allow
// every profile to have a genuine shareable URL in the static MVP.

const routes = new Map();
const patternRoutes = [];
let notFound = null;
let outlet = null;
let onChange = null;
let navigationVersion = 0;
const NOTIFICATIONS_RETURN = "k1ndNotificationsReturn";

export function registerRoute(path, handler) { routes.set(path, handler); }

export function registerPatternRoute(pattern, handler) {
  const names = [];
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/:([A-Za-z0-9_]+)/g, (_match, name) => {
      names.push(name);
      return "([^/]+)";
    });
  patternRoutes.push({ pattern, regex: new RegExp(`^${escaped}$`), names, handler });
}

export function setNotFound(handler) { notFound = handler; }
export function onRouteChange(fn) { onChange = fn; }
export function setOutlet(el) { outlet = el; }

export function navigate(path, replace = false) {
  navigateWithState(path, replace, {});
}

function navigateWithState(path, replace, state, focusHeading = true) {
  const sameUrl = path === current() + window.location.search + window.location.hash;
  if (sameUrl) { announceNavigation(); render(); return; }
  if (replace) history.replaceState(state, "", path);
  else history.pushState(state, "", path);
  announceNavigation();
  render(focusHeading);
}

function announceNavigation() {
  navigationVersion++;
  window.dispatchEvent(new CustomEvent("k1nd:navigate", {
    detail:{ url:window.location.pathname + window.location.search + window.location.hash },
  }));
}

function fullPath() { return window.location.pathname + window.location.search + window.location.hash; }

function notificationReturn() {
  const saved = history.state?.[NOTIFICATIONS_RETURN];
  if (saved?.version !== 1 || typeof saved.path !== "string" || !saved.path.startsWith("/")
    || saved.path.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(saved.path)) return null;
  let target;
  try { target = new URL(saved.path, window.location.origin); } catch (_) { return null; }
  const path = target.pathname.replace(/\/+$/, "") || "/";
  if (target.origin !== window.location.origin || path === "/notifications"
    || (!routes.has(path) && !patternRoutes.some(route => route.regex.test(path)))) return null;
  return saved;
}

// The return address belongs to this history entry, never a global "last page"
// or a caller-provided query parameter. Modified/new-tab clicks use direct-entry
// behavior, and closing clears the entry so a later visit cannot reuse it.
export function openNotifications() {
  if (current() === "/notifications") return;
  navigateWithState("/notifications", false, { [NOTIFICATIONS_RETURN]:{
    version:1, path:fullPath(), scrollX:window.scrollX, scrollY:window.scrollY,
  } });
}

export function closeNotifications() {
  if (current() !== "/notifications") return;
  const saved = notificationReturn(), destination = saved?.path || "/feed";
  navigateWithState(destination, true, {}, false);
  const version = navigationVersion;
  const main = document.getElementById("outlet");
  const target = document.querySelector("[data-notifications-link]") || main?.querySelector("h1") || main;
  if (target) {
    if (target !== main && target.tagName !== "A" && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll:true });
  }
  if (saved && Number.isFinite(saved.scrollX) && Number.isFinite(saved.scrollY)) requestAnimationFrame(() => {
    if (navigationVersion === version && fullPath() === destination && document.activeElement === target)
      window.scrollTo(Math.max(0, saved.scrollX), Math.max(0, saved.scrollY));
  });
}

export function current() {
  return window.location.pathname.replace(/\/+$/, "") || "/";
}

function resolve(path) {
  const exact = routes.get(path);
  if (exact) return { handler: exact, params: {} };
  for (const route of patternRoutes) {
    const match = path.match(route.regex);
    if (!match) continue;
    const params = {};
    route.names.forEach((name, index) => {
      try { params[name] = decodeURIComponent(match[index + 1]); }
      catch (_) { params[name] = match[index + 1]; }
    });
    return { handler: route.handler, params };
  }
  return { handler: notFound, params: {} };
}

let lastRenderedPage = null;
export function render(focusHeading = false) {
  if (!outlet) return;
  const path = current();
  const { handler, params } = resolve(path);
  const origin = document.activeElement;
  outlet.innerHTML = "";
  if (handler) handler(outlet, params);
  const heading = outlet.querySelector("h1") || outlet.querySelector("h2");
  const matchday = ["/arena", "/match-room", "/arena-athlete"].includes(path);
  const title = heading?.textContent.replace(/\s+/g, " ").trim().replace(/\.$/, "") || (matchday ? "Matchday" : "");
  document.title = title ? `${title} · K1ND.WORLD` : "K1ND.WORLD — Feed, Matchday and community";
  if (onChange) onChange(path);
  const linkedConversation = (path === "/" || path === "/feed") && new URLSearchParams(window.location.search).has("post");
  const page = linkedConversation ? path + window.location.search : path;
  if (page !== lastRenderedPage) { window.scrollTo(0, 0); lastRenderedPage = page; }
  if (!focusHeading || window.location.hash || linkedConversation) return;
  const target = heading || outlet;
  const version = navigationVersion;
  requestAnimationFrame(() => {
    const active = document.activeElement;
    if (version !== navigationVersion || !target.isConnected
      || (active && active !== origin && active !== document.body && active !== document.documentElement)) return;
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll:true });
  });
}

// Intercept clicks on internal links marked with data-link.
function interceptLinks() {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || (e.button != null && e.button !== 0)) return;
    const a = e.target.closest("a[data-link]");
    if (!a) return;
    const href = a.getAttribute("href");
    if (!href || href.startsWith("http") || a.target === "_blank") return;
    e.preventDefault();
    if (href === "/notifications" && a.hasAttribute("data-notifications-link")) openNotifications();
    else navigate(href);
  });
}

let started = false;
export function startRouter(outletEl) {
  outlet = outletEl;
  if (!started) {
    window.addEventListener("popstate", () => { announceNavigation(); render(true); });
    interceptLinks();
    started = true;
  }
  render();
}
