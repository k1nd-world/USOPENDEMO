// assets/js/lib/modal.js — one modal at a time, appended to <body>.

let activeClose = null;

export function closeModal() {
  if (activeClose) { const c = activeClose; activeClose = null; c(); }
}

// buttons: [{ label, class?, onClick?, closeAfter=true }]
// tone: "warn" | "block" | undefined  (colours the accent bar)
export function openModal({ title, bodyHtml = "", buttons = [], tone, onClose }) {
  closeModal();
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
    document.removeEventListener("keydown", onKey);
    document.body.style.overflow = previousBodyOverflow;
    overlay.classList.remove("show");
    setTimeout(() => overlay.remove(), 140);
    if (overlay.contains(document.activeElement) && opener?.isConnected) opener.focus();
    if (onClose) onClose();
  };

  activeClose = closeThis;
  const first = actions.querySelector(".btn-teal, .btn-primary") || actions.querySelector(".btn") || overlay.querySelector(".modal-close");
  if (first) first.focus();
  return closeModal;
}
