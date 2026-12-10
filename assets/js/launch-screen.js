(() => {
  const splash = document.getElementById("launch-screen");
  const entry = document.getElementById("k1nd-app-entry");
  const message = splash?.querySelector("[data-launch-message]");
  if (!splash || !entry || !message || splash.hidden) return;

  const wait = window.setTimeout(() => {
    if (splash.hidden) return;
    splash.dataset.launchStage = "slow";
    message.textContent = "Still connecting. Try again if this continues.";
  }, 6000);

  function failed() {
    window.clearTimeout(wait);
    if (splash.hidden) return;
    splash.dataset.launchStage = "failed";
    message.textContent = "K1ND.WORLD couldn’t open. Check your connection and try again.";
  }

  function ready() {
    window.clearTimeout(wait);
    entry.removeEventListener("error", failed);
    document.removeEventListener("k1nd:launch-error", failed);
  }

  splash.querySelector("[data-launch-retry]")?.addEventListener("click", event => {
    event.preventDefault();
    window.location.reload();
  });
  entry.addEventListener("error", failed, {once:true});
  document.addEventListener("k1nd:launch-error", failed);
  document.addEventListener("k1nd:launch-ready", ready, {once:true});
})();
