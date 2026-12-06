import { useCurrentUser, isServerAuthenticated } from "../store.js?v=4.24.1.brand1";
import { loginServerSession } from "../serverPlatform.js?v=4.24.1.brand1";
import { navigate } from "../lib/router.js";
import { escapeHtml } from "../lib/util.js";
import { toast } from "../lib/ui.js";
import { conversationHref, conversationRequest } from "../lib/conversation.js";

const PREVIEW_ACCOUNTS = [
  { id:"u_adult", name:"Priya Anand" },
  { id:"u_u18", name:"Noah Kim" },
  { id:"u_trusted", name:"Elena Duarte" },
  { id:"u_fan", name:"Amira Hassan" },
  { id:"u_admin", name:"Jordan Blake" },
];

export function signInDestination(search = window.location.search) {
  const params = new URLSearchParams(search);
  const next = params.get("next");
  if (next === "submissions" || next === "appeals") return "/" + next;
  const request = conversationRequest(search);
  return next === "conversation" && request.postId ? conversationHref(request.postId, request) : "/feed";
}

export function renderSignIn(outlet) {
  if (isServerAuthenticated()) {
    const user = useCurrentUser();
    outlet.innerHTML = `<section class="auth-shell"><div class="auth-card card card-pad stack">
      <span class="eyebrow">Your account</span><h1>Signed in as ${escapeHtml(user.displayName)}</h1>
      <p class="muted">Pick up where you left off.</p>
      <div><a class="btn btn-teal" data-link href="/profile">${user.personalProfile ? "My profile" : "Create my profile"}</a>
      <a class="btn btn-ghost" data-link href="${escapeHtml(signInDestination())}">${new URLSearchParams(window.location.search).get("next") === "conversation" ? "Return to conversation" : "Continue to feed"}</a></div>
    </div></section>`;
    return;
  }
  outlet.innerHTML = `<section class="auth-shell product-auth">
    <div class="auth-intro"><span class="eyebrow">Your account</span><h1>Sign in</h1>
      <p>Sign in with your personal handle or a supplied preview account.</p>
    </div>
    <form class="auth-card card card-pad stack" data-auth-form>
      <label>Account<select name="userId" required>
        <optgroup label="Invited preview accounts">${PREVIEW_ACCOUNTS.map((a) => `<option value="${a.id}">${escapeHtml(a.name)}</option>`).join("")}</optgroup>
        <option value="personal">My personal profile</option>
      </select></label>
      <div data-handle-field hidden><label>Public handle<input name="handle" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="24" disabled></label></div>
      <label><span data-secret-label>PIN</span><input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="current-password" required placeholder="4-digit PIN"></label>
      <button class="btn btn-teal" type="submit">Sign in</button>
      <p class="form-error" data-auth-error role="alert" hidden></p>
    </form>
    <p class="product-auth-note">Have an invitation code? <a data-link class="text-link" href="/profile">Create a profile</a>.</p>
  </section>`;
  const form = outlet.querySelector("[data-auth-form]");
  const chooseAccount = () => {
    const personal = form.elements.userId.value === "personal";
    form.querySelector("[data-handle-field]").hidden = !personal;
    form.elements.handle.disabled = !personal;
    form.elements.handle.required = personal;
    form.querySelector("[data-secret-label]").textContent = personal ? "Password" : "PIN";
    const pin = form.elements.pin;
    pin.value = "";
    pin.placeholder = personal ? "Your password" : "4-digit PIN";
    pin.maxLength = personal ? 128 : 4;
    pin.inputMode = personal ? "text" : "numeric";
    if (personal) pin.removeAttribute("pattern");
    else pin.pattern = "[0-9]{4}";
  };
  form.elements.userId.addEventListener("change", chooseAccount);
  if (new URLSearchParams(window.location.search).get("account") === "personal") {
    form.elements.userId.value = "personal";
    chooseAccount();
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector("button[type=submit]");
    const error = form.querySelector("[data-auth-error]");
    submit.disabled = true; submit.textContent = "Signing in…"; error.hidden = true;
    try {
      const selected = form.elements.userId.value;
      const account = selected === "personal" ? "member_" + form.elements.handle.value.trim().toLowerCase() : selected;
      await loginServerSession(account, form.elements.pin.value);
      toast("Signed in");
      navigate(signInDestination());
    } catch (problem) {
      error.textContent = problem.message || "Sign-in failed"; error.hidden = false;
    } finally {
      submit.disabled = false; submit.textContent = "Sign in";
    }
  });
}
