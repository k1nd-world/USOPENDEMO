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
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal ${tone ? "modal-" + tone : ""}" role="dialog" aria-modal="true"
         aria-label="${(title || "Dialog").replace(/"/g, "&quot;")}">
      ${title ? `<h3 class="modal-title">${title}</h3>` : ""}
      <div class="modal-body">${bodyHtml}</div>
      <div class="modal-actions"></div>
    </div>`;

  const actions = overlay.querySelector(".modal-actions");
  buttons.forEach((b) => {
    const el = document.createElement("button");
    el.className = `btn ${b.class || "btn-ghost"}`;
    el.textContent = b.label;
    el.addEventListener("click", async () => {
      let keepOpen = false;
      if (b.onClick) {
        el.disabled = true;
        try { keepOpen = (await b.onClick()) === false; }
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
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add("show"));

  const closeThis = () => {
    document.removeEventListener("keydown", onKey);
    overlay.classList.remove("show");
    setTimeout(() => overlay.remove(), 140);
    if (overlay.contains(document.activeElement) && opener?.isConnected) opener.focus();
    if (onClose) onClose();
  };

  activeClose = closeThis;
  const first = actions.querySelector(".btn-teal, .btn-primary") || actions.querySelector(".btn");
  if (first) first.focus();
  return closeModal;
}
