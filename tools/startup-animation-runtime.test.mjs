import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { installStartupAnimation } from '../windows/scripts/injector.mjs';

const key = '__CODEX_DREAM_SKIN_STARTUP__';
async function fixture(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ds-startup-'));
  try {
    const videoPath = path.join(root, 'startup.mp4');
    await fs.writeFile(videoPath, Buffer.from('000000186674797069736f6d00000200', 'hex'));
    await fs.writeFile(path.join(root, 'startup-animation.json'), JSON.stringify({ videoPath }));
    await fn(root);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
function renderer({ present = true, host = '-' } = {}) {
  let played = 0, mounted = 0, removed = 0, revoked = 0, observer;
  const logo = { style: { display: '' } };
  const video = { style: {}, setAttribute() {}, play() { played++; this.onplaying(); return Promise.resolve(); }, pause() {}, removeAttribute() {}, load() {}, remove() { removed++; } };
  const root = { querySelector: () => present ? loader : null };
  const loader = { isConnected: present, parentNode: root, querySelector: () => logo, append() { mounted++; } };
  const timers = [];
  const context = vm.createContext({
    window: {}, location: { protocol: 'app:', host }, Uint8Array, Blob,
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    URL: { createObjectURL: () => 'blob:startup-test', revokeObjectURL() { revoked++; } },
    document: { documentElement: {}, getElementById: () => root, createElement: () => video,
      body: { append() { throw new Error('Startup must never cover the chat body'); } } },
    MutationObserver: class { constructor(callback) { observer = callback; } observe() {} disconnect() {} },
    setTimeout(fn, ms) { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {},
  });
  return { session: { evaluate: async source => vm.runInContext(source, context) }, context, video, loader, logo,
    removeLoader() { present = false; loader.isConnected = false; observer?.(); },
    addLoader() { present = true; loader.isConnected = true; },
    get counts() { return { played, mounted, removed, revoked }; } };
}

test('startup replaces only the official loader and releases blob when React removes it', () => fixture(async directory => {
  const r = renderer();
  assert.equal((await installStartupAnimation(r.session, directory)).status, 'installed');
  assert.equal(r.logo.style.display, 'none');
  assert.equal(r.video.src, 'blob:startup-test');
  assert.deepEqual(r.counts, { played: 1, mounted: 1, removed: 0, revoked: 0 });
  r.removeLoader();
  assert.deepEqual(r.counts, { played: 1, mounted: 1, removed: 1, revoked: 1 });
  r.video.onended();
  assert.equal(r.counts.revoked, 1, 'cleanup is idempotent');
  assert.equal(r.logo.style.display, '');
  assert.equal(r.context.window[key].phase, 'finished');
}));

test('a ready shell is permanently skipped even if a loader appears later', () => fixture(async directory => {
  const r = renderer({ present: false });
  assert.equal((await installStartupAnimation(r.session, directory)).status, 'loader-unavailable');
  r.addLoader();
  assert.equal((await installStartupAnimation(r.session, directory)).status, 'loader-unavailable');
  assert.equal(r.counts.played, 0);
}));

test('React replacing the loader during transfer prevents late playback', () => fixture(async directory => {
  const r = renderer();
  const evaluate = r.session.evaluate;
  r.session.evaluate = async source => {
    if (source.includes('state.chunks.push')) r.removeLoader();
    return evaluate(source);
  };
  assert.equal((await installStartupAnimation(r.session, directory)).status, 'skipped');
  assert.equal(r.counts.mounted, 0);
  assert.equal(r.context.window[key].chunks.length, 0);
  r.addLoader();
  await installStartupAnimation(r.session, directory);
  assert.equal(r.counts.played, 0);
}));

test('playback failure restores the original logo without retrying', () => fixture(async directory => {
  const r = renderer();
  await installStartupAnimation(r.session, directory);
  r.video.onerror();
  assert.equal(r.logo.style.display, '');
  await installStartupAnimation(r.session, directory);
  assert.equal(r.counts.played, 1);
  assert.equal(r.counts.revoked, 1);
}));

test('untrusted app host and out-of-root video are rejected', () => fixture(async directory => {
  const wrongHost = renderer({ host: 'other' });
  assert.equal((await installStartupAnimation(wrongHost.session, directory)).status, 'loader-unavailable');
  await fs.writeFile(path.join(directory, 'startup-animation.json'), JSON.stringify({ videoPath: path.join(directory, '..', 'outside.mp4') }));
  const r = renderer();
  assert.equal((await installStartupAnimation(r.session, directory)).status, 'skipped');
  assert.equal(r.counts.mounted, 0);
}));

test('startup mode is authorized only for a newly launched verified browser', async () => {
  const start = await fs.readFile(new URL('../windows/scripts/start-dream-skin.ps1', import.meta.url), 'utf8');
  assert.match(start, /if \(\$launchedWithCdp -and -not \$RequireUnpaused\)/);
  assert.match(start, /'--startup', '--port', "\$Port", '--browser-id', \$cdpIdentity.BrowserId/);
  assert.ok(start.indexOf("$Injector, '--startup'") < start.indexOf('$recordedInjectorStopped ='));
  const injector = await fs.readFile(new URL('../windows/scripts/injector.mjs', import.meta.url), 'utf8');
  const fastPath = injector.slice(injector.indexOf('async function runStartup('), injector.indexOf('export function earlyPayloadFor'));
  assert.doesNotMatch(fastPath, /loadPayload|probeSession|connectCodexTargets|waitForVerifiedSession/);
});
