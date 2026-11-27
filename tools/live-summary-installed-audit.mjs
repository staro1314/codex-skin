const targets = await (await fetch('http://127.0.0.1:9335/json/list')).json();
const target = targets.find(item => item.type === 'page' && item.url === 'app://-/index.html');
if (!target) throw new Error('Codex renderer unavailable');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
const id = 1;
const result = new Promise((resolve, reject) => {
  ws.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.id !== id) return;
    if (message.error) reject(new Error(message.error.message)); else resolve(message.result?.result?.value);
  });
});
ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { returnByValue: true, expression: `(() => {
  const selector = 'html[data-dream-skin="active"] [class~="group/summary-panel"][class~="bg-surface-elevated-secondary"]';
  const node = document.querySelector('[class~="group/summary-panel"]');
  if (!node) return { absent: true };
  const header = node.querySelector('header');
  const details = element => element && ({ className: element.className, background: getComputedStyle(element).backgroundColor, inline: element.getAttribute('style') });
  const allSheets = [...document.styleSheets, ...document.adoptedStyleSheets];
  const sheets = allSheets.flatMap((sheet, index) => { try { return [...sheet.cssRules].filter(rule => rule.cssText?.includes('summary-panel')).map(rule => ({ index, href: sheet.href, rule: rule.cssText.slice(0, 700) })); } catch { return []; } });
  const injected = [...document.querySelectorAll('style')].filter(style => style.textContent?.includes('data-dream-skin')).map(style => ({ id: style.id, length: style.textContent.length, summaryRule: style.textContent.includes('group/summary-panel'), start: style.textContent.slice(0, 80) }));
  const lastSheetText = (() => { try { return [...allSheets.at(-1).cssRules].map(rule => rule.cssText).join(' '); } catch { return ''; } })();
  return { rootActive: document.documentElement.getAttribute('data-dream-skin'), selectorMatches: node.matches(selector), variable: getComputedStyle(document.documentElement).getPropertyValue('--ds-window-opacity-summary-panel'), node: details(node), header: details(header), sheetCount: allSheets.length, sheets, injected, lastSheetLength: lastSheetText.length, hasSideChatRule: lastSheetText.includes('data-ds-part="side-chat"'), hasGroupSummaryRule: lastSheetText.includes('group/summary-panel') };
})()` } }));
console.log(JSON.stringify(await result, null, 2));
ws.close();
