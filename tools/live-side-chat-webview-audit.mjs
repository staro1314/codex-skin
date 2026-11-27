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
const result = await send('Runtime.evaluate', { expression: `(() => {
  const compact = n => { const r=n.getBoundingClientRect(), s=getComputedStyle(n); return { tag:n.tagName, part:n.getAttribute('data-ds-part'), testid:n.getAttribute('data-testid'), className:String(n.className).slice(0,120), x:r.x,y:r.y,w:r.width,h:r.height,bg:s.backgroundColor,src:n.getAttribute('src') }; };
  return { webviews:[...document.querySelectorAll('webview')].map(n => { const chain=[]; for(let p=n,i=0;p&&i<8;p=p.parentElement,i++)chain.push(compact(p));return chain; }),
    sideChat:[...document.querySelectorAll('[data-ds-part="side-chat"]')].map(compact),
    browser:[...document.querySelectorAll('[data-ds-part="browser-content"]')].map(compact),
    rightPanel:[...document.querySelectorAll('[data-app-shell-tab-panel-controller="right"]')].map(compact) };
})()`, returnByValue: true });
console.log(JSON.stringify(result.result.value, null, 2));
ws.close();
