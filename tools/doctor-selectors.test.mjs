import assert from "node:assert/strict";
import fs from "node:fs/promises";
import {
  codexVersionFromState,
  extractCodexVersion,
  gradeDoctorResult,
  selectSelectorProfile,
  selectMainCdpTarget,
  selectorMatchesScope,
} from "./doctor-selectors.mjs";

const contract = JSON.parse(await fs.readFile(new URL("./selectors.json", import.meta.url), "utf8"));
const cdpTarget = (url, id) => ({ type: "page", url,
  webSocketDebuggerUrl: `ws://127.0.0.1:9335/devtools/page/${id}` });
assert.equal(selectMainCdpTarget([
  cdpTarget("app://-/index.html?initialRoute=%2Favatar-overlay", "aux"),
  cdpTarget("app://-/index.html", "main"),
], 9335)?.url, "app://-/index.html", "Doctor must inspect the main renderer, not an auxiliary overlay.");
assert.equal(selectMainCdpTarget([cdpTarget("app://-/index.html", "wrong-port")], 9341), null);
const selectorFor = (key) => contract.selectors.find((entry) => entry.key === key)?.selector;
assert.equal(
  extractCodexVersion({ Browser: "Codex/26.727.40816 Chrome/150.0" }),
  "26.727.40816",
);
assert.equal(extractCodexVersion({ Browser: "Chrome/150.0" }), null);
assert.equal(extractCodexVersion({ Browser: "Chrome/155.0.8059.80" }), null);
assert.equal(extractCodexVersion({ codexVersion: "26.1013.4894.0" }), "26.1013.4894.0");
const browserEndpoint = { webSocketDebuggerUrl: "ws://127.0.0.1:9335/devtools/browser/current-id" };
assert.equal(codexVersionFromState({ port: 9335, browserId: "current-id", codexVersion: "26.1013.4894.0" },
  9335, browserEndpoint), "26.1013.4894.0");
assert.equal(codexVersionFromState({ port: 9335, browserId: "old-id", codexVersion: "26.924.2738.0" },
  9335, browserEndpoint), null, "A stale session must not supply the Codex version.");
assert.equal(selectSelectorProfile(contract, "26.727.40816", "darwin").id, "codex-26.727-macos");
assert.equal(selectSelectorProfile(contract, "26.1120.50957", "win32").id, "codex-26.1120-windows-snapshot",
  "The current Windows release must remain explicitly classified as snapshot evidence.");
assert.equal(selectSelectorProfile(contract, "26.727.40816", "win32").known, false);
assert.equal(selectSelectorProfile(contract, "99.1.2", "darwin").mode, "conservative");
assert.equal(
  selectorFor("shell-main"),
  "main:is(.main-surface, [data-app-shell-main-surface], [class*=\"_MainContentSurface_\"])",
  "The shell contract must support both legacy and Codex 26.727 main surfaces.",
);
assert.equal(
  selectorFor("header-tint"),
  "header:is(.app-header-tint, [data-app-shell-titlebar], [data-app-shell-header-edge-scroll], [class*=\"_Header_\"])",
  "The header contract must support the Codex 26.1120 titlebar and historical headers.",
);
assert.match(selectorFor("shell-main"), /\[class\*=\"_MainContentSurface_\"\]/);
assert.match(selectorFor("header-tint"), /\[class\*=\"_Header_\"\]/);
assert.doesNotMatch(selectorFor("shell-main"), /_[A-Za-z]+_[a-z0-9]{4,}/);
assert.doesNotMatch(selectorFor("header-tint"), /_[A-Za-z]+_[a-z0-9]{4,}/);
assert.match(selectorFor("composer-chrome"), /_ComposerLayoutRoot_/);
assert.match(selectorFor("composer-toolbar"), /_ComposerLayoutFooter_/);
assert.equal(
  selectorFor("main-content-top-fade"),
  ':is(.app-shell-main-content-top-fade, [data-app-shell-main-content-top-fade][aria-hidden="true"], [class*="_MainContentTopFade_"])',
);
assert.equal(
  selectorFor("message"),
  ':is([data-message-author-role], [data-local-conversation-user-anchor], [data-local-conversation-final-assistant])',
  "The message contract must bridge both legacy and Codex 26.727 role boundaries.",
);
assert.equal(
  selectorFor("settings-panel"),
  '[data-settings-panel-slug="general-settings"]',
  "The Settings contract must use the stable Codex 26.727 general-settings panel marker.",
);
assert.doesNotMatch(
  selectorFor("bottom-panel"),
  /\[class~="bg-surface"\]/,
  "Codex 26.924 removed bg-surface from the bottom panel root; the structural anchor must remain valid.",
);
assert.match(
  selectorFor("bottom-panel"),
  /data-app-shell-tab-panel-controller="bottom"/,
);
const resultFor = (baseState, hits, overlay = false) => gradeDoctorResult(contract, {
  baseState,
  overlay,
  appearance: "dark",
  probes: contract.selectors.map(({ key }) => ({ key, count: hits.includes(key) ? 1 : 0 })),
});

const home = resultFor("home", [
  "shell-main", "left-panel", "header-tint", "home-icon", "home-route", "home-route-css",
]);
assert.equal(home.pass, true);
assert.equal(home.exitCode, 0);
assert.equal(home.compatibility.known, false);
assert.equal(home.tiers.L1.length, 6);
assert.equal(home.tiers.L2.find(({ key }) => key === "project-selector").status, "miss(config)");

const brokenHome = resultFor("home", ["shell-main", "left-panel", "header-tint", "home-icon"]);
assert.equal(brokenHome.pass, false);
assert.equal(brokenHome.exitCode, 1);

const settings = resultFor("settings", ["settings-panel"]);
assert.equal(settings.pass, true);
assert.equal(settings.tiers.L1.length, 0, "Settings must not inherit home/all L1 requirements");
assert.deepEqual(settings.tiers.L2.map(({ key }) => key), ["settings-panel", "settings-page", "appearance-radio"]);
assert.equal(settings.tiers.L2.find(({ key }) => key === "settings-panel").status, "ok");
assert.equal(settings.tiers.L2.find(({ key }) => key === "appearance-radio").status, "miss");

assert.equal(selectorMatchesScope("home+thread", { baseState: "thread", overlay: false }), true);
assert.equal(selectorMatchesScope("home config", { baseState: "home", overlay: false }), true);
assert.equal(selectorMatchesScope("overlay", { baseState: "home", overlay: true }), true);

console.log("PASS: selector doctor applies state scopes and L1 grading.");
