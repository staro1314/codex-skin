import fs from 'node:fs/promises';

const targets = await (await fetch('http://127.0.0.1:9335/json/list')).json();
const target = targets.find(item => item.type === 'page' && item.url === 'app://-/index.html');
if (!target) throw new Error('Codex renderer unavailable');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
let id = 0;
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const current = ++id;
  const handler = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== current) return;
    ws.removeEventListener('message', handler);
    if (message.error || message.result?.exceptionDetails) reject(new Error(message.error?.message || message.result.exceptionDetails.text));
    else resolve(message.result);
  };
  ws.addEventListener('message', handler);
  ws.send(JSON.stringify({ id: current, method, params }));
});
const css = `html[data-dream-skin="active"] [class~="group/summary-panel"] header[class~="bg-surface-elevated-secondary"],
html[data-dream-skin="active"] [class~="group/summary-panel"] header[class~="bg-surface-elevated-secondary"]::before {
  background-color: transparent !important;
  background-image: none !important;
}`;
const read = async () => (await send('Runtime.evaluate', { expression: `(() => {
  const root=document.querySelector('[class~="group/summary-panel"]');
  const header=root?.querySelector('header[class~="bg-surface-elevated-secondary"]');
  return { root:root&&getComputedStyle(root).backgroundColor, header:header&&getComputedStyle(header).backgroundColor, before:header&&getComputedStyle(header,'::before').backgroundColor };
})()`, returnByValue: true })).result.value;
const screenshot = async path => {
  const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(path, Buffer.from(result.data, 'base64'));
};
await fs.mkdir('artifacts', { recursive: true });
if (process.argv.includes('--installed-only')) {
  const installed = await read();
  await screenshot('artifacts/codex-26-1013-summary-inner-installed-r7.png');
  console.log(JSON.stringify({ installed }));
  ws.close();
  process.exit(0);
}
let applied = false;
try {
  const before = await read();
  if (!before.header) throw new Error('Summary header is not visible');
  await screenshot('artifacts/codex-26-1013-summary-inner-before-r7.png');
  await send('Runtime.evaluate', { expression: `(() => { const s=new CSSStyleSheet(); s.replaceSync(${JSON.stringify(css)}); window.__dreamSkinSummaryAB=s; document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]; })()` });
  applied = true;
  const after = await read();
  await screenshot('artifacts/codex-26-1013-summary-inner-after-r7.png');
  console.log(JSON.stringify({ before, after }));
} finally {
  if (applied) await send('Runtime.evaluate', { expression: `(() => { const s=window.__dreamSkinSummaryAB; document.adoptedStyleSheets=document.adoptedStyleSheets.filter(x=>x!==s); delete window.__dreamSkinSummaryAB; })()` });
  ws.close();
}
