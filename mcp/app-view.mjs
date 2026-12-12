// The MCP Apps view (ui://rail-planner/result.html) that compatible hosts render in the chat for show_results. Hosts load it in a sandbox that allows inline scripts but no network, so the page carries the
// HTML template, the renderers of format.mjs and dates.mjs, and the host handshake in one file; it draws the
// tool result's structuredContent with the same layout as the standalone HTML files.
import {readFileSync} from 'node:fs';
import {fillTemplate} from './format.mjs';

const {name, version} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const APP_INFO = {name, version};
export const VIEW_URI = 'ui://rail-planner/result.html';
export const VIEW_MIME_TYPE = 'text/html;profile=mcp-app';

// Inlines an ES module by dropping its single-line imports and `export` keywords; the modules inlined here
// only import each other, and a duplicate name fails the syntax check in buildView.
function inline(url) {
  const source = readFileSync(url, 'utf8');
  return source.split('\n').filter(line => !/^import .* from '[^']+';$/.test(line))
    .map(line => line.replace(/^export (?=const |function |async function )/, '')).join('\n');
}

// Speaks the host protocol of the MCP Apps specification (2026-01-26): ui/initialize, then
// ui/notifications/initialized; tool results arrive as ui/notifications/tool-result.
const client = String.raw`(() => {
  const main = document.querySelector('main');
  const waiting = new Map();
  let nextId = 0;
  const post = message => parent.postMessage({jsonrpc: '2.0', ...message}, '*');
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, {resolve, reject});
    post({id, method, params});
  });
  function show(result) {
    const data = result?.structuredContent;
    const kind = Array.isArray(data?.results) ? 'results' : null;
    if (!kind) {
      main.innerHTML = '<p class="meta">' + escapeHtml(result?.content?.[0]?.text ?? '没有可显示的结果') + '</p>';
      return;
    }
    const {title, heading = title, body} = htmlParts(kind, data);
    document.title = title;
    main.innerHTML = '<h1>' + escapeHtml(heading) + '</h1>' + body;
  }
  addEventListener('message', ({source, data: message}) => {
    if (source !== parent || message?.jsonrpc !== '2.0') return;
    if (message.method === undefined) {
      const reply = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reply?.reject(message.error);
      else reply?.resolve(message.result);
      return;
    }
    if (message.method === 'ui/notifications/tool-result') show(message.params);
    else if (message.method === 'ui/notifications/tool-cancelled') main.innerHTML = '<p class="meta">查询已取消</p>';
    if (message.id !== undefined) post({id: message.id, result: {}});
  });
  // Only the height is reported: the host sets the width, and the document's width shifts while a vertical
  // scrollbar comes and goes during a resize.
  new ResizeObserver(() => post({method: 'ui/notifications/size-changed',
    params: {height: Math.ceil(document.body.getBoundingClientRect().height)}})).observe(document.body);
  // The ext-apps SDK validates appInfo (ZCode rejects the request without it); the specification's examples
  // still name it clientInfo, so both are sent.
  const info = ${JSON.stringify(APP_INFO)};
  request('ui/initialize', {protocolVersion: '2026-01-26', appInfo: info, clientInfo: info,
    appCapabilities: {availableDisplayModes: ['inline']}})
    .then(() => post({method: 'ui/notifications/initialized', params: {}}))
    .catch(error => { main.innerHTML = '<p class="meta">客户端拒绝了页面初始化：' + escapeHtml(error?.message ?? String(error)) + '</p>'; });
})();`;

export function buildView() {
  const script = [inline(new URL('../web/dates.mjs', import.meta.url)), inline(new URL('./format.mjs', import.meta.url)), client].join('\n');
  new Function(script); // Fails here rather than in the host when the inlined modules clash or do not parse.
  const template = readFileSync(new URL('./skill/rail-trip/assets/result.html', import.meta.url), 'utf8');
  const page = fillTemplate(template, {title: '铁路出行', body: '<p class="meta">等待查询结果…</p>'});
  // The frame grows after its content, so a scrollbar shows for a moment when a trip opens; gutters on both
  // edges keep the centred content from shifting sideways when it does.
  return page.replace('</head>', '<style>html { scrollbar-gutter: stable both-edges; }</style>\n</head>')
    .replace('</body>', () => `<script>\n${script}\n</script>\n</body>`);
}
