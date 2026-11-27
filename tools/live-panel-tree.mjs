const port = Number(process.env.CODEX_DREAM_SKIN_PORT || 9335);
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = targets.find((item) => item.type === "page" && item.url?.startsWith("app://-/index.html"));
if (!target) throw new Error("No Codex renderer target");
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const current = ++id;
  const timer = setTimeout(() => reject(new Error(`${method} timeout`)), 10000);
  const handler = (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id !== current) return;
    clearTimeout(timer);
    ws.removeEventListener("message", handler);
    if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
  };
  ws.addEventListener("message", handler);
  ws.send(JSON.stringify({ id: current, method, params }));
});
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});
if (process.argv.includes("--open-chat-actions")) {
  const click = await send("Runtime.evaluate", { expression: `(() => {
    const buttons = [...document.querySelectorAll('button[aria-label="聊天操作"]')]
      .filter(button => { const r=button.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.y >= 0; });
    if (buttons.length !== 1) return { clicked: false, count: buttons.length };
    const r=buttons[0].getBoundingClientRect();
    return { clicked: true, count: 1, x: r.x + r.width / 2, y: r.y + r.height / 2, expanded: buttons[0].getAttribute('aria-expanded') };
  })()`, returnByValue: true });
  if (!click.result?.value?.clicked) throw new Error("Visible chat-actions trigger is not unique");
  if (click.result.value.expanded !== "true") {
    const { x, y } = click.result.value;
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }
  await new Promise(resolve => setTimeout(resolve, 250));
}
const expression = `(() => {
  const compact = (node) => {
    const rect = node.getBoundingClientRect();
    const css = getComputedStyle(node);
    return { tag: node.tagName, className: String(node.className).slice(0, 300), testid: node.getAttribute('data-testid'), part: node.getAttribute('data-ds-part'), right: node.getAttribute('data-app-shell-tab-panel-controller'), id: node.id, role: node.getAttribute('role'), labelledby: node.getAttribute('aria-labelledby'), controls: node.getAttribute('aria-controls'), rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height }, display: css.display, visibility: css.visibility, background: css.backgroundColor, image: css.backgroundImage, opacity: css.opacity };
  };
  const trace = (node) => { const chain = []; for (let i = 0; node && i < 12; node = node.parentElement, i++) chain.push(compact(node)); return chain; };
  const floating = [...document.querySelectorAll('.sidebar-navigation')].filter(n => n.getBoundingClientRect().width > 150).map(trace);
  const canvas = [...document.querySelectorAll('[class~="bg-surface-canvas"]')].filter(n => n.closest('[data-app-shell-tab-panel-controller="right"]')).map(trace);
  const toolbar = [...document.querySelectorAll('[class~="h-12"][class~="border-b"][class~="bg-surface"]')].filter(n => n.closest('[data-app-shell-tab-panel-controller="right"]')).map(trace);
  const utilityCandidates = [...document.querySelectorAll('div[class~="absolute"][class~="top-0"][class~="bottom-0"][class~="left-0"][class~="min-w-0"][class~="border-l"][class~="border-default"]')].map(node => ({ chain: trace(node).slice(0, 2), hasTabs: !!node.querySelector('[data-app-shell-tabs="true"]'), hasBottom: !!node.querySelector('[data-app-shell-tab-panel-controller="bottom"]'), visibleRight: [...node.querySelectorAll('[data-app-shell-tab-panel-controller="right"]')].filter(n => n.getBoundingClientRect().width > 0).length }));
  const panelTriggers = [...document.querySelectorAll('button[aria-label]')].filter(node => /侧边|面板|sidebar|panel/i.test(node.getAttribute('aria-label') || '')).map(node => ({ label:node.getAttribute('aria-label'), pressed:node.getAttribute('aria-pressed'), expanded:node.getAttribute('aria-expanded'), rect:compact(node).rect }));
  const question = [...document.querySelectorAll('[class~="@container/request-card"]')].map(node => ({ chain: trace(node), controls: [...node.querySelectorAll('button,textarea,[contenteditable]')].map(el => ({ tag: el.tagName, text: (el.textContent || '').trim().slice(0, 30), aria: el.getAttribute('aria-label'), placeholder: el.getAttribute('placeholder'), className: String(el.className).slice(0, 130) })), editor: node.querySelector('[aria-label="回复…"]') ? trace(node.querySelector('[aria-label="回复…"]')).slice(0, 5) : [] }));
  const topRight = [...document.querySelectorAll('body *')]
    .filter(node => { const r=node.getBoundingClientRect(); const bg=getComputedStyle(node).backgroundColor; return r.width > 180 && r.width < 600 && r.height > 100 && r.x > innerWidth / 2 && r.y < innerHeight / 2 && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent'; })
    .slice(0, 12).map(node => ({ chain: trace(node), labels: [...node.querySelectorAll('button')].slice(0, 4).map(b => b.getAttribute('aria-label') || (b.textContent || '').trim().slice(0, 24)) }));
  const topButtons = [...document.querySelectorAll('button')].filter(node => { const r=node.getBoundingClientRect(); return r.x > innerWidth / 2 && r.y < 145 && r.width > 10; }).map(node => ({ ...compact(node), aria: node.getAttribute('aria-label'), title: node.getAttribute('title'), text: (node.textContent || '').trim().slice(0, 20), expanded: node.getAttribute('aria-expanded') }));
  const chatTrigger = document.querySelector('button[aria-label="聊天操作"]');
  const chatMenu = chatTrigger?.getAttribute('aria-controls') && document.getElementById(chatTrigger.getAttribute('aria-controls'));
  return { floating, canvas, toolbar, utilityCandidates, panelTriggers, question, topRight, topButtons, chatMenu: chatMenu ? trace(chatMenu).slice(0, 3) : null };
})()`;
const result = await send("Runtime.evaluate", { expression, returnByValue: true });
console.log(JSON.stringify(result.result?.value, null, 2));
if (process.argv.includes("--capture-chat-actions") && result.result?.value?.chatMenu) {
  const fs = await import("node:fs/promises");
  await fs.mkdir("artifacts", { recursive: true });
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await fs.writeFile("artifacts/codex-26-1013-chat-actions-installed-r7.png", Buffer.from(shot.data, "base64"));
}
ws.close();
