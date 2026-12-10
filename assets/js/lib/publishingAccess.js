import { serverRequest } from "../serverPlatform.js?v=4.24.1.brand1";

const publishingAccess = values => serverRequest("/api/profile/publishing-access", {
  method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(values),
});

export function mountPublishingAccess(panel, isAllowed) {
  if (!panel?.querySelector) return () => {};
  let active = true;
  let busy = false;
  let profile = null;
  panel.innerHTML = `<h2>Publishing access</h2>
    <p>Members can publish by default. Pause or restore publishing for an individual profile. Every post goes through safety checks.</p>
    <form class="stack" data-publish-access-form>
      <label class="field"><span>Public handle</span><input name="handle" type="text" maxlength="25" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@handle" required></label>
      <div><button type="submit" class="btn btn-ghost">Find profile</button></div>
    </form>
    <p class="action-error" data-publish-access-error role="alert" hidden></p>
    <p role="status" data-publish-access-status></p>
    <div class="button-row"><button type="button" class="btn btn-teal" data-publish-access-change hidden></button></div>`;
  const form = panel.querySelector("[data-publish-access-form]");
  const field = form.elements.handle;
  const find = form.querySelector('button[type="submit"]');
  const change = panel.querySelector("[data-publish-access-change]");
  const error = panel.querySelector("[data-publish-access-error]");
  const status = panel.querySelector("[data-publish-access-status]");
  const allowed = () => active && panel.isConnected && isAllowed();

  function paint() {
    [find, field, change].forEach(control => { control.disabled = busy; });
    panel.setAttribute("aria-busy", String(busy));
    change.hidden = !profile;
    change.textContent = profile?.canPost ? "Pause publishing" : "Restore publishing";
  }

  function showError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  function profileStatus() {
    const identity = `${profile.displayName} (@${profile.handle})`;
    return profile.canPost ? `${identity} can publish posts.` : `Publishing is paused for ${identity}.`;
  }

  async function save(values) {
    if (!allowed() || busy) return;
    const changing = typeof values.canPost === "boolean";
    busy = true;
    showError();
    status.textContent = changing ? "Saving publishing access…" : "Looking up the profile…";
    if (!changing) profile = null;
    paint();
    try {
      const result = await publishingAccess(values);
      if (!allowed()) return;
      const next = result.profile;
      if (!next || next.handle !== values.handle || typeof next.displayName !== "string"
          || typeof next.canPost !== "boolean" || (changing && next.canPost !== values.canPost)) {
        throw new Error("Couldn’t confirm publishing access. Look up the profile again.");
      }
      profile = next;
      status.textContent = changing
        ? `${profileStatus()} The member can refresh the app to see the change.`
        : profileStatus();
    } catch (failure) {
      if (!allowed()) return;
      status.textContent = profile ? profileStatus() : "";
      showError(failure.message || "Couldn’t check publishing access.");
    } finally {
      if (allowed()) {
        busy = false;
        paint();
        if (document.activeElement === document.body || panel.contains(document.activeElement)) {
          (profile ? change : field).focus();
        }
      }
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    const handle = field.value.trim().replace(/^@/, "").toLowerCase();
    if (!/^[a-z][a-z0-9]{2,23}$/.test(handle)) {
      showError("Enter a public handle with 3–24 letters or numbers.");
      field.focus();
      return;
    }
    void save({handle});
  });

  change.addEventListener("click", () => {
    if (profile) void save({handle:profile.handle, canPost:!profile.canPost});
  });

  field.addEventListener("input", () => {
    profile = null;
    status.textContent = "";
    showError();
    paint();
  });

  return () => { active = false; profile = null; };
}
