import { isServerAuthenticated, useCurrentUser } from "../store.js?v=4.24.1.brand1";

export function renderYourData(outlet) {
  const personal = isServerAuthenticated() && useCurrentUser()?.personalProfile === true;
  outlet.innerHTML = `<section class="auth-shell account-security">
    <div class="card account-security-card">
      <header class="account-security-panel">
        <h1>Your data</h1>
        <p>Ask about the personal information K1ND.WORLD holds about you. You can contact us even if you don’t have an account or can’t sign in.</p>
      </header>
      <section class="account-security-section" aria-labelledby="privacy-contact-title">
        <h2 id="privacy-contact-title">Make a privacy request</h2>
        <p>Email us to ask for a copy of your information, correct or delete something, limit how we use it or raise a privacy concern.</p>
        <p class="muted">Tell us what you need and include your handle if you have one. Leave passwords, codes and identity documents out of your first email. If we need to verify your identity, we’ll explain how.</p>
        <a class="btn btn-ghost" href="mailto:info@k1nd.world?subject=K1ND.WORLD%20privacy%20request">Email info@k1nd.world</a>
      </section>
      ${personal ? `<section class="account-security-section" aria-labelledby="privacy-profile-title">
        <h2 id="privacy-profile-title">Update your public profile</h2>
        <p>Choose Edit profile to change your display name, bio or photo.</p>
        <a class="text-link" data-link href="/profile">Go to my profile</a>
      </section>` : ""}
      <section class="account-security-section" aria-labelledby="privacy-deletion-title">
        <h2 id="privacy-deletion-title">Account deletion</h2>
        <p>${personal ? "You can ask us to delete your personal profile." : "Sign in to request deletion of your personal profile."} If you already have a private reference, you can check the status without signing in.</p>
        <a class="text-link" data-link href="/delete-account">Request or check account deletion</a>
      </section>
      <nav class="safety-links" aria-label="Related information">
        <a class="text-link" href="https://k1nd.world/privacy.html">Website privacy notice</a>
        <a class="text-link" data-link href="/safety">Safety and support</a>
      </nav>
    </div>
  </section>`;
}
