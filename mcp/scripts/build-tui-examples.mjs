// Regenerates skill/rail-trip/references/tui-examples.md from plan_trip and train_route results saved in fixtures/, so the
// examples the skill shows always match what format.mjs prints. Run after changing the Markdown renderers.
import {readFileSync, writeFileSync} from 'node:fs';
import {renderers} from '../format.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const examples = [
  ['行程规划', 'plan_trip：深圳机场到琶洲，2026-12-12 14:00后出发，线路范围“城际”，5个方案，附1个范围外方案。范围外方案只列一行说明，不展开分程。',
    renderers.plan.markdown(fixture('plan-shenzhen-airport-pazhou.json'))],
  ['候补和车内换座', 'plan_trip：北京南到上海虹桥，2026-12-13 17:00 出发的 G25 全程只能候补，seatChange 找到在南京南换座。',
    renderers.plan.markdown(fixture('plan-g25-seat-change.json'))],
  ['列车径路', 'train_route：G1262 2026-12-12 胜芳到保定东，含经联络线的换线；没有里程和时刻的单元格显示“—”。',
    renderers.route.markdown(fixture('route-g1262.json'))],
];

const fence = '````';
const page = ['# TUI 表格范例', '',
  '下面是 `show_results` 以 `format: "markdown"` 返回的实际输出，由 `mcp/scripts/build-tui-examples.mjs` 根据保存的查询结果生成。'
  + '在 TUI 和聊天中展示行程或径路时，原样使用 MCP 返回的 Markdown，表头、列顺序和行顺序都和范例一致。'
  + '需要自己补充的说明写在表格之外。', '',
  ...examples.flatMap(([title, source, markdown]) => [`## ${title}`, '', source, '', `${fence}markdown`, markdown, fence, ''])].join('\n');
writeFileSync(new URL('../skill/rail-trip/references/tui-examples.md', import.meta.url), page);
