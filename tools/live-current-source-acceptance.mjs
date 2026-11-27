import fs from 'node:fs/promises';
import path from 'node:path';
import { loadPayload, installVideoBlob } from '../windows/scripts/injector.mjs';

const statePath = path.join(process.env.LOCALAPPDATA, 'CodexDreamSkin', 'state.json');
const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
const theme = await loadPayload(state.themeDir);
if (!theme.videoPath || !theme.theme?.video) throw new Error('Active theme has no video');
const targets = await (await fetch(`http://127.0.0.1:${state.port}/json/list`)).json();
const target = targets.find(item => item.type === 'page' && item.url === 'app://-/index.html');
if (!target) throw new Error('Codex renderer unavailable');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
let id = 0;
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const current = ++id;
  const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 30000);
  const handler = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== current) return;
    clearTimeout(timer);
    ws.removeEventListener('message', handler);
    if (message.error || message.result?.exceptionDetails) reject(new Error(message.error?.message || message.result.exceptionDetails.text));
    else resolve(message.result?.result?.value);
  };
  ws.addEventListener('message', handler);
  ws.send(JSON.stringify({ id: current, method, params }));
});
const session = { evaluate: expression => send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) };
try {
  await session.evaluate("(()=>{document.getElementById('ds-main-video-test')?.remove();document.getElementById('ds-261120-shell-fix')?.remove();for(const k of ['__dsTestSheet','__dsShadowFix']){if(window[k])document.adoptedStyleSheets=document.adoptedStyleSheets.filter(s=>s!==window[k]);delete window[k]}const r=document.querySelector('[class*=\"--app-shell-left-panel-width:\"]');if(r){r.style.removeProperty('isolation');r.style.removeProperty('background-image')}return true})()");await session.evaluate(theme.payload);const applied=await installVideoBlob(session,theme);
  const read = () => session.evaluate(`(() => ({ media:document.documentElement.getAttribute('data-dream-media'), visibility:document.visibilityState, videos:[...document.querySelectorAll('[data-dream-skin-video]')].map(v=>({ srcKind:v.src?.split(':')[0], readyState:v.readyState, paused:v.paused, currentTime:v.currentTime, error:v.error ? { code:v.error.code, message:v.error.message } : null })) }))()`);
  const immediate = await read();
  await new Promise(resolve => setTimeout(resolve, 150));
  const shortlyAfter = await read();
  await new Promise(resolve => setTimeout(resolve, 1200));
  const later = await read();
  console.log(JSON.stringify({applied,immediate,shortlyAfter,later}));
} finally {
  ws.close();
}
