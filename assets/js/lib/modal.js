// assets/js/lib/modal.js — one modal at a time, appended to <body>.

let activeClose = null;
let modalVersion = 0;

export function closeModal() {
  if (activeClose) { const c = activeClose; activeClose = null; c(); }
}

// buttons: [{ label, class?, onClick?, closeAfter=true }]
// tone: "warn" | "block" | undefined  (colours the accent bar)
export function openModal({ title, bodyHtml = "", buttons = [], tone, onClose, returnFocus }) {
  closeModal();
  const version = ++modalVersion;
  const opener = document.activeElement;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay modal-overlay-bounded";
  overlay.innerHTML = `
    <div class="modal modal-dialog ${tone ? "modal-" + tone : ""}" role="dialog" aria-modal="true"
         aria-label="${(title || "Dialog").replace(/"/g, "&quot;")}">
      <div class="modal-head">
        ${title ? `<h3 class="modal-title">${title}</h3>` : ""}
        <button class="modal-close" type="button" aria-label="Close dialog"><span aria-hidden="true">×</span></button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      <div class="modal-actions"></div>
    </div>`;

  overlay.querySelector(".modal-close").addEventListener("click", closeModal);
  const actions = overlay.querySelector(".modal-actions");
  buttons.forEach((b) => {
    const el = document.createElement("button");
    el.className = `btn ${b.class || "btn-ghost"}`;
    el.textContent = b.label;
    el.addEventListener("click", async () => {
      let keepOpen = false;
      if (b.onClick) {
        el.disabled = true;
        try { keepOpen = (await b.onClick(el)) === false; }
        finally { el.disabled = false; }
      }
      if (b.closeAfter !== false && !keepOpen && activeClose === closeThis) closeModal();
    });
    actions.appendChild(el);
  });

  function onKey(event) {
    if (event.key === "Escape") { closeModal(); return; }
    if (event.key !== "Tab") return;
    const controls = [...overlay.querySelectorAll("button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary")]
      .filter(el => el.getClientRects().length);
    if (!controls.length) return;
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeModal(); });
  document.addEventListener("keydown", onKey);
  const previousBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add("show"));

  const closeThis = () => {
    const active = document.activeElement;
    const ownsFocus = overlay.contains(active) || (typeof returnFocus === "function"
      && (active === document.body || active === document.documentElement));
    document.removeEventListener("keydown", onKey);
    document.body.style.overflow = previousBodyOverflow;
    overlay.classList.remove("show");
    setTimeout(() => overlay.remove(), 140);
    if (ownsFocus) restoreFocus();
    if (onClose) onClose();
  };

  function restoreFocus() {
    let cancelled = false, attempts = 0, watching = false;
    const cleanup = () => {
      cancelled = true;
      if (!watching) return;
      ["focusin", "pointerdown", "keydown", "input"].forEach(name => document.removeEventListener(name, laterInteraction));
      window.removeEventListener("k1nd:navigate", cleanup);
    };
    const laterInteraction = event => { if (!overlay.contains(event.target)) cleanup(); };
    const attempt = () => {
      const active = document.activeElement;
      if (cancelled || version !== modalVersion || activeClose
        || (active && active !== document.body && active !== document.documentElement && !overlay.contains(active))) { cleanup(); return; }
      const target = typeof returnFocus === "function" ? returnFocus() : opener;
      if (target?.isConnected && !target.disabled && target.getClientRects().length) {
        target.focus({preventScroll:true});
        if (document.activeElement === target) { cleanup(); return; }
      }
      // Only an explicitly supplied resolver opts into deferred recovery.
      // Composer submit controls can re-enable or remount just after close.
      if (typeof returnFocus !== "function" || attempts++ >= 3) { cleanup(); return; }
      if (!watching) {
        watching = true;
        ["focusin", "pointerdown", "keydown", "input"].forEach(name => document.addEventListener(name, laterInteraction));
        window.addEventListener("k1nd:navigate", cleanup);
      }
      requestAnimationFrame(attempt);
    };
    attempt();
  }

  activeClose = closeThis;
  const first = actions.querySelector(".btn-teal, .btn-primary") || actions.querySelector(".btn") || overlay.querySelector(".modal-close");
  if (first) first.focus();
  return closeModal;
}
