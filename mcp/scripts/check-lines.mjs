// Checks the line names the timetable gives every stop pair against the fare tables (data/fare-lines.json).
// Run after updating the timetable or the fare tables, or changing how lines are named; `--all` also counts
// trains without a route. A stop pair is
//   ok       on the table its label names (compared as via and lines compare names), which holds both stops, or the
//            one of them in any table (the other being a junction no table lists);
//   gap      on a table lacking one of the stops, which the route's line passes all the same (passes in
//            fare-lines.mjs: 胶济线 passes 青州市, which the tables list under 胶济客专线 only);
//   wrong    on a table lacking a stop where another table holds both;
//   unnamed  on a name no table has (lines the tables lack, 未收录线路);
//   unknown  between stops no table holds together, or with one stop in no table.
// Stop pairs given as ok are then checked against the timetable's distance between the stops: `farOff` counts
// those the label's table puts more than 2 km away, mostly a station placed differently along the same line.
import {distances, fareTables, lineKey, names, offBy, passes} from '../fare-lines.mjs';
import {timetable} from '../timetable.mjs';

const tables = fareTables();
const byStation = new Map();
for (const table of tables) {
  for (const station of table.km.keys()) {
    if (!byStation.has(station)) byStation.set(station, []);
    byStation.get(station).push(table);
  }
}
const named = new Map();
// The tables a label stands for: the section it names exactly, else every table of the line it names. Labels are
// the names sections are shown with, so a section name keeps to its section.
function tablesOf(label) {
  if (!named.has(label)) {
    const exact = tables.filter(table => lineKey(table.name) === lineKey(label));
    named.set(label, exact.length ? exact : tables.filter(table => names(label, table.name)));
  }
  return named.get(label);
}

// Every stretch of the route between the two stops is on a candidate table or passes a station it leaves out.
function tableGap(route, from, to, candidates) {
  const start = route.findIndex(node => node.station === from);
  const end = route.findIndex((node, i) => i > start && node.station === to);
  if (start < 0 || end < 0) return false;
  for (let i = start + 1; i <= end; i++) {
    const a = route[i - 1].station, b = route[i].station, {line} = route[i];
    if (!candidates.some(table => (table.km.has(a) && table.km.has(b)) || (line && passes(line, a, b, table)))) return false;
  }
  return true;
}

function verdict(from, to, lines, route) {
  const ends = [from, to].filter(station => byStation.has(station));
  if (from === to || !ends.length) return 'skip';
  const candidates = lines.flatMap(tablesOf);
  if (!candidates.length) return 'unnamed';
  if (candidates.some(table => ends.every(station => table.km.has(station)))) return 'ok';
  if (ends.length < 2 || !byStation.get(from).some(table => table.km.has(to))) return 'unknown';
  return route && tableGap(route, from, to, candidates) ? 'gap' : 'wrong';
}

const tt = await timetable();
const all = process.argv.includes('--all');
const tally = {ok: 0, gap: 0, wrong: 0, unnamed: 0, unknown: 0, farOff: 0}, samples = {wrong: new Map(), gap: new Map(), farOff: new Map()};
const note = (kind, key, text) => {
  if (!samples[kind].has(key)) samples[kind].set(key, {n: 0, text});
  samples[kind].get(key).n++;
};
tt.network.trains.forEach((train, index) => {
  const route = tt.route(train.id);
  if (!route && !all) return;
  tt.stopLines(index).forEach((parts, stop) => {
    for (const {from, to, lines} of parts) {
      const kind = verdict(from, to, lines, route);
      if (kind === 'skip') continue;
      tally[kind]++;
      const key = `${from}—${to} ${lines.join('/')}`;
      if (samples[kind]) note(kind, key, `${key} ${train.c[0]}`);
      if (kind !== 'ok' || parts.length !== 1 || lines.length !== 1 || train.d === false) continue;
      const km = train.s[stop + 1][3] - train.s[stop][3];
      const held = tablesOf(lines[0]).filter(table => table.km.has(from) && table.km.has(to));
      if (km > 0 && held.length && Math.min(...held.map(table => offBy(table, from, to, km))) > 2) {
        tally.farOff++;
        note('farOff', key, `${key} ${train.c[0]} 时刻表 ${km} km，表 ${held.flatMap(table => distances(table, from, to)).join('/')} km`);
      }
    }
  });
});
const judged = tally.ok + tally.gap + tally.wrong + tally.unnamed + tally.unknown;
console.log(`${all ? '全部车次' : '有径路的车次'}：${judged} 个区间，正确 ${tally.ok}（${(100 * tally.ok / judged).toFixed(2)}%），`
  + `表里缺站 ${tally.gap}，判错 ${tally.wrong}，表里没有的线路 ${tally.unnamed}，无法判定 ${tally.unknown}；正确区间里与时刻表里程不符 ${tally.farOff}`);
const top = Number(process.env.TOP ?? 20);
for (const [kind, title] of [['wrong', '判错'], ['gap', '表里缺站'], ['farOff', '与时刻表里程不符']]) {
  const list = [...samples[kind].values()].sort((a, b) => b.n - a.n);
  if (!list.length) continue;
  console.log(`\n${title}（${list.length} 种）`);
  for (const {n, text} of list.slice(0, top)) console.log(`${n}\t${text}`);
}
