import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../assets/js/launch-screen.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../assets/css/launch-screen.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

function fixture(hidden = false) {
  const entry = new EventTarget();
  const document = new EventTarget();
  const message = {textContent:"Opening K1ND.WORLD…"};
  const retry = new EventTarget();
  const splash = {
    hidden, dataset:{launchStage:"opening"},
    querySelector:selector => selector === "[data-launch-message]" ? message : retry,
  };
  document.getElementById = id => id === "launch-screen" ? splash : entry;
  let timer, reloads = 0;
  const window = {
    setTimeout(callback) { timer = callback; return 1; },
    clearTimeout() { timer = null; },
    location:{reload() { reloads += 1; }},
  };
  runInNewContext(script,{document,window});
  return {entry, document, message, retry, splash, tick:() => timer?.(), reloads:() => reloads};
}

test("startup shows the approved wordmark and tagline before either script starts", () => {
  assert.match(html, /<main id="launch-screen"[\s\S]+k1nd-world-wordmark\.png[\s\S]+Social\. With standards\./);
  assert.match(html, /data-launch-message role="status"/);
  assert.match(html, /data-launch-retry href="">Try again/);
  assert.match(html, /<div id="app" hidden>/);
  assert.match(css, /animation: launch-recovery 0s [0-9]+s forwards/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*?animation:\s*none/);
});

test("slow startup exposes recovery and retry reloads the same page", () => {
  const page = fixture();
  assert.equal(page.splash.dataset.launchStage,"opening");
  page.tick();
  assert.equal(page.splash.dataset.launchStage,"slow");
  assert.match(page.message.textContent,/Still connecting/);
  const click = new Event("click",{cancelable:true});
  page.retry.dispatchEvent(click);
  assert.equal(page.reloads(),1);
  assert.equal(click.defaultPrevented,true);
});

test("entry failures and app boot failures surface retry immediately", () => {
  for (const how of ["entry","app"]) {
    const page = fixture();
    if (how === "entry") page.entry.dispatchEvent(new Event("error"));
    else page.document.dispatchEvent(new Event("k1nd:launch-error"));
    page.tick();
    assert.equal(page.splash.dataset.launchStage,"failed");
    assert.match(page.message.textContent,/Check your connection and try again/);
  }
});

test("a ready app cancels recovery and late events never change a completed launch", () => {
  for (const alreadyReady of [true,false]) {
    const page = fixture(alreadyReady);
    page.splash.hidden = true;
    page.document.dispatchEvent(new Event("k1nd:launch-ready"));
    page.tick();
    page.entry.dispatchEvent(new Event("error"));
    page.document.dispatchEvent(new Event("k1nd:launch-error"));
    assert.equal(page.splash.dataset.launchStage,"opening");
    assert.equal(page.message.textContent,"Opening K1ND.WORLD…");
  }
});
