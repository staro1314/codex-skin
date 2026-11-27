import fs from 'node:fs/promises';

const targets = await (await fetch('http://127.0.0.1:9335/json/list')).json();
const target = targets.find(item => item.type === 'page' && item.url === 'app://-/index.html');
if (!target) throw new Error('Codex renderer unavailable');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
let id = 0;
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const current = ++id;
  const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 10000);
  const handler = event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== current) return;
    clearTimeout(timer);
    ws.removeEventListener('message', handler);
    if (message.error || message.result?.exceptionDetails) reject(new Error(message.error?.message || message.result.exceptionDetails.text));
    else resolve(message.result);
  };
  ws.addEventListener('message', handler);
  ws.send(JSON.stringify({ id: current, method, params }));
});
const read = async () => (await send('Runtime.evaluate', { expression: `(() => {
  const child=document.querySelector('[data-ds-part="floating-sidebar"]');
  const parent=child?.parentElement;
  const rail=child?.closest('aside.app-shell-left-panel');
  const rect=child?.getBoundingClientRect();
  return { child:child&&getComputedStyle(child).backgroundColor,
    candidates:[...document.querySelectorAll('aside.app-shell-left-panel .sidebar-navigation > .sidebar-navigation')].map(n=>({railWidth:n.closest('aside.app-shell-left-panel')?.offsetWidth,part:n.getAttribute('data-ds-part'),rect:n.getBoundingClientRect().toJSON()})),
    parent:parent&&getComputedStyle(parent).backgroundColor,
    rail:rail&&getComputedStyle(rail).backgroundColor,
    skin:document.documentElement.getAttribute('data-dream-skin'),
    media:document.documentElement.getAttribute('data-dream-media'),
    markerRuleLoaded:[...document.styleSheets,...document.adoptedStyleSheets].some(s => { try { return [...s.cssRules].some(r => r.cssText?.includes('floating-sidebar')); } catch { return false; } }),
    parentClearRuleLoaded:[...document.styleSheets,...document.adoptedStyleSheets].some(s => { try { return [...s.cssRules].some(r => r.cssText?.includes('.sidebar-navigation:has(> [data-ds-part="floating-sidebar"])')); } catch { return false; } }),
    rect:rect&&{x:rect.x,y:rect.y,w:rect.width,h:rect.height},
    parentClass:parent?.className,
    childVisibility:child&&getComputedStyle(child).visibility,
    childOpacity:child&&getComputedStyle(child).opacity,
    parentVisibility:parent&&getComputedStyle(parent).visibility,
    parentOpacity:parent&&getComputedStyle(parent).opacity,
    parentTransform:parent&&getComputedStyle(parent).transform,
    hitAtMenu:document.elementFromPoint(130,200)?.className?.toString().slice(0,140) };
})()`, returnByValue: true })).result.value;
const screenshot = async path => {
  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await fs.writeFile(path, Buffer.from(shot.data, 'base64'));
};
const css = `html[data-dream-skin="active"] aside.app-shell-left-panel .sidebar-navigation:has(> [data-ds-part="floating-sidebar"]) { background: transparent !important; background-image: none !important; backdrop-filter: none !important; }`;
let applied = false;
let sidebarHidden = false;
let savedOpacity;
const clickButton = async label => {
  const found = await send('Runtime.evaluate', { expression: `(() => { const nodes=[...document.querySelectorAll('button[aria-label=${JSON.stringify(label)}]')].filter(n=>{const r=n.getBoundingClientRect();return r.width>0&&r.height>0}); if(nodes.length!==1)return {count:nodes.length}; const r=nodes[0].getBoundingClientRect();return {count:1,x:r.x+r.width/2,y:r.y+r.height/2}; })()`, returnByValue: true });
  const { count, x, y } = found.result.value;
  if (count !== 1) throw new Error(`Expected one visible ${label} button; found ${count}`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await new Promise(resolve => setTimeout(resolve, 350));
};
try {
  if (process.argv.includes('--hide-sidebar')) { await clickButton('隐藏侧边栏'); sidebarHidden = true; }
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 26, y: 70 });
  await new Promise(resolve => setTimeout(resolve, 300));
  const before = await read();
  if (!before.child || !before.parent) { console.log(JSON.stringify({ before, skipped: 'floating-sidebar marker not present' })); process.exitCode=2; } else {
  await fs.mkdir('artifacts', { recursive: true });
  await screenshot('artifacts/codex-26-1013-floating-sidebar-r7-before.png');
  if (process.argv.includes('--slider-ab')) {
    savedOpacity = (await send('Runtime.evaluate', { expression: `(() => ({ value:document.documentElement.style.getPropertyValue('--ds-window-opacity-floating-sidebar'), priority:document.documentElement.style.getPropertyPriority('--ds-window-opacity-floating-sidebar') }))()`, returnByValue: true })).result.value;
    for (const value of ['0.95', '0.20']) {
      await send('Runtime.evaluate', { expression: `document.documentElement.style.setProperty('--ds-window-opacity-floating-sidebar', ${JSON.stringify(value)}, 'important')` });
      await new Promise(resolve => setTimeout(resolve, 150));
      await screenshot(`artifacts/codex-26-1013-floating-sidebar-r8-${value.replace('.', '_')}.png`);
      console.log(JSON.stringify({ sliderValue:value, computed:(await read()).child }));
    }
  }
  await send('Runtime.evaluate', { expression: `(() => { const s=new CSSStyleSheet(); s.replaceSync(${JSON.stringify(css)}); window.__dreamSkinFloatingAB=s; document.adoptedStyleSheets=[...document.adoptedStyleSheets,s]; })()` });
  applied = true;
  const after = await read();
  await screenshot('artifacts/codex-26-1013-floating-sidebar-hotfix-after.png');
  console.log(JSON.stringify({ before, after }));
  }
} finally {
  if (savedOpacity) await send('Runtime.evaluate', { expression: savedOpacity.value
    ? `document.documentElement.style.setProperty('--ds-window-opacity-floating-sidebar', ${JSON.stringify(savedOpacity.value)}, ${JSON.stringify(savedOpacity.priority)})`
    : `document.documentElement.style.removeProperty('--ds-window-opacity-floating-sidebar')` });
  if (applied) await send('Runtime.evaluate', { expression: `(() => { const s=window.__dreamSkinFloatingAB; document.adoptedStyleSheets=document.adoptedStyleSheets.filter(x=>x!==s); delete window.__dreamSkinFloatingAB; })()` });
  if (sidebarHidden) await clickButton('显示侧边栏');
  ws.close();
}
