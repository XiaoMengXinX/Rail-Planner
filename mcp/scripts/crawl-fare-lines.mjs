// Saves the lines of the passenger fare-distance tables (铁路客运运价里程表) from jprailfan.com's line search into
// data/fare-lines.json: {line: [[station, km], ...]} in table order. One request a second; pages already fetched are
// kept in ~/.cache/rail-planner-mcp/fare-lines/, so an interrupted run picks up where it stopped. `--refresh` starts
// over from the site.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SITE = 'https://www.jprailfan.com/tools/stat/index.php';
// The site turns away requests without a browser's headers.
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};
const cache = path.join(os.homedir(), '.cache', 'rail-planner-mcp', 'fare-lines');
const output = new URL('../data/fare-lines.json', import.meta.url);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function page(name) {
  const file = path.join(cache, `${encodeURIComponent(name)}.html`);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${SITE}?linename=${encodeURIComponent(name)}`, {headers: HEADERS}).catch(error => error);
    if (response.ok) {
      const html = await response.text();
      fs.writeFileSync(file, html);
      await pause(1000);
      return html;
    }
    if (attempt === 2) throw new Error(`${name}: ${response.status ?? response.message}`);
    await pause(5000);
  }
}

const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
// Rows of the line's table: line, station, pinyin, telecode, number, bureau, province, km ("1,007km"), ...
function stations(html, name) {
  const table = html.slice(html.indexOf('下面显示该线路的里程表'));
  return [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)]
    .map(([, row]) => [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, cell]) => text(cell)))
    .filter(cells => cells.length >= 8 && cells[0] === name)
    .map(cells => [cells[1], Number.parseFloat(cells[7].replace(/,/g, ''))]);
}

if (process.argv.includes('--refresh')) fs.rmSync(cache, {recursive: true, force: true});
fs.mkdirSync(cache, {recursive: true});
const first = await page('京沪线');
const list = first.slice(first.indexOf('<datalist'), first.indexOf('</datalist>'));
const names = [...new Set([...list.matchAll(/<option value=([^>]+)>/g)].map(([, name]) => name.trim()))];
const lines = {};
for (const name of names) {
  lines[name] = stations(await page(name), name);
  if (!lines[name].length) throw new Error(`${name}: 没有解析出车站`);
}
fs.writeFileSync(output, JSON.stringify(lines));
console.error(`${names.length} lines written to ${output.pathname}`);
