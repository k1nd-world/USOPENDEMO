import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";
import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

const mounts = new WeakMap();

export function mountRecoveryIssuer(panel, hasAccess) {
  if (!panel?.querySelector) return () => {};
  mounts.get(panel)?.();
  const actorId = useCurrentUser()?.id;
  let alive = true, issuing = false, expiryTimer = null;
  const current = () => alive && panel.isConnected && isServerAuthenticated() && useCurrentUser()?.id === actorId && hasAccess();
  if (!current()) { panel.innerHTML = '<p>Account recovery codes are available only to authorized staff or unlocked Owner controls.</p>'; return () => {}; }
  panel.classList.add("recovery-issuer");
  panel.innerHTML = `<div class="adm-head"><div><h3>Help a member recover their account</h3><p class="adm-intro">Verify the person using your invitation records and an existing trusted contact channel. A public handle alone does not prove ownership.</p></div></div>
    <form data-recovery-issue-form class="recovery-issuer-form">
      <label class="field"><span>Exact public handle</span><input name="handle" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="25" required aria-describedby="recovery-issue-help recovery-issue-error" data-recovery-issue-handle></label>
      <p class="recovery-small" id="recovery-issue-help">Personal profiles only. The Owner profile requires verified staff to issue its code. Each code expires after 20 minutes; a new code invalidates earlier codes for that profile.</p>
      <label class="recovery-verification"><input type="checkbox" name="verified" required data-recovery-issue-verified><span>I have verified that this person owns the exact profile above through an existing trusted contact channel.</span></label>
      <button class="btn btn-teal" type="submit" data-recovery-issue-submit>Issue recovery code</button>
      <p class="action-error" id="recovery-issue-error" role="alert" tabindex="-1" data-recovery-issue-error hidden></p>
    </form>
    <section class="recovery-issued-code" data-recovery-issued-section hidden aria-labelledby="recovery-issued-title">
      <h4 id="recovery-issued-title">Copy this one-time code now</h4><p data-recovery-issued-meta></p>
      <p class="recovery-small">Share this privately with the person you verified. The code is shown only here until you leave, hide it or issue another. No message is sent automatically.</p>
      <label class="field"><span>Recovery code</span><input type="text" readonly autocomplete="off" autocapitalize="none" spellcheck="false" data-recovery-issued-code></label>
      <div class="recovery-issuer-actions"><button class="btn btn-ghost" type="button" data-recovery-issued-copy>Copy code</button><button class="btn btn-ghost" type="button" data-recovery-issued-hide>Hide code</button></div>
      <p role="status" aria-live="polite" data-recovery-issued-status></p>
    </section><p role="status" aria-live="polite" data-recovery-issue-status></p>`;
  const find = name => panel.querySelector(`[data-recovery-${name}]`);
  const form = find("issue-form"), handle = find("issue-handle"), verified = find("issue-verified"), submit = find("issue-submit");
  const error = find("issue-error"), section = find("issued-section"), code = find("issued-code"), copy = find("issued-copy");
  function clearCode(message = "") {
    if (expiryTimer !== null) clearTimeout(expiryTimer); expiryTimer = null;
    code.value = ""; section.hidden = true; find("issued-meta").textContent = ""; find("issued-status").textContent = "";
    find("issue-status").textContent = message;
  }
  function showError(message = "", invalid = false) { error.textContent = message; error.hidden = !message; handle.setAttribute("aria-invalid", String(invalid)); }
  handle.addEventListener("input", () => { if (!current() || issuing) return; verified.checked = false; clearCode(); showError(); });
  verified.addEventListener("change", () => { if (current()) showError(); });
  form.addEventListener("submit", async event => {
    event.preventDefault(); if (!current() || issuing) return;
    const exactHandle = handle.value.trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z][a-z0-9]{2,23}$/.test(exactHandle)) { showError("Enter the exact personal profile handle.", true); handle.focus(); return; }
    if (!verified.checked) { showError("Verify that this person owns the profile before issuing a recovery code."); verified.focus(); return; }
    issuing = true; clearCode(); showError(); form.setAttribute("aria-busy", "true"); handle.disabled = verified.disabled = submit.disabled = true; submit.textContent = "Issuing code…";
    try {
      const result = await serverRequest("/api/account-recovery/issue", {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({handle:exactHandle,verified:true})});
      if (!current()) return;
      const receipt = result.recovery, expires = Date.parse(receipt?.expiresAt);
      if (!/^[A-Za-z0-9_-]{43}$/.test(result.code || "") || typeof receipt?.id !== "string" || receipt.handle?.toLowerCase() !== exactHandle || !Number.isFinite(expires) || expires <= Date.now()) throw new Error("The recovery code was not confirmed.");
      code.value = result.code; section.hidden = false;
      find("issued-meta").textContent = `For @${receipt.handle} · Expires ${new Date(expires).toLocaleString()}`;
      expiryTimer = setTimeout(() => { clearCode(current() ? "The recovery code expired. Verify the recipient again before issuing another." : ""); verified.checked = false; }, Math.max(0,expires - Date.now())); expiryTimer?.unref?.();
      code.focus(); code.select();
    } catch (problem) {
      if (current()) {
        showError(problem.code === "recovery_rate_limited" || problem.status === 429 ? "Too many recovery codes have been issued. Wait before issuing another code; verify the recipient again when you return." : problem.message || "We couldn’t confirm a recovery code. An earlier code may have been replaced. Verify the recipient and try again.");
        error.focus({preventScroll:true});
      }
    } finally {
      issuing = false;
      if (current()) {form.setAttribute("aria-busy", "false");handle.disabled = verified.disabled = submit.disabled = false;submit.textContent = "Issue recovery code";}
    }
  });
  copy.addEventListener("click", async () => {
    if (!current() || !code.value || copy.disabled) return;
    copy.disabled = true;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(code.value);
      if (current()) find("issued-status").textContent = "Code copied. Share it privately with the verified recipient.";
    } catch (_) { if (current()) {code.focus();code.select();find("issued-status").textContent = "Copy was unavailable. Select and copy the code manually.";} }
    finally {copy.disabled = false;}
  });
  find("issued-hide").addEventListener("click", () => {if (!current()) return;clearCode("Code hidden. It cannot be shown again.");submit.focus();});
  function cleanup() {if (!alive) return;alive = false;clearCode();window.removeEventListener("k1nd:navigate",cleanup);window.removeEventListener("pagehide",cleanup);}
  mounts.set(panel,cleanup);window.addEventListener("k1nd:navigate",cleanup);window.addEventListener("pagehide",cleanup);
  return cleanup;
}
