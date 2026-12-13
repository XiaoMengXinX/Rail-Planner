// Lines of the passenger fare-distance tables (铁路客运运价里程表), saved by scripts/crawl-fare-lines.mjs: station
// order and fare kilometres of every line. lltskb's routes are made of these lines under names cut to five
// characters (京港合安段 for 京港高速线合安段) with the same kilometres, which is how a route line is told apart from
// the tables.
import fs from 'node:fs';

let data = null;
const KM = 1;

// Line names everywhere (route lines, via, lines, line_info, the map's catalog) are compared by this key: one for
// all writings of a name, 高铁 or 高速铁路 for 高速, 客运专线 for 客专, with 线, 铁路 and brackets left out.
export const lineKey = name => String(name).trim().replace(/客运专线|客专线/g, '客专').replace(/高速铁路|高铁/g, '高速')
  .replace(/城际铁路/g, '城际').replace(/铁路|线|[()（）]/g, '');
// The line a section or direction belongs to: 京港高速线 for 京港高速线合安段, 宁启线 for 宁启线(北京).
export const fareFamily = name => String(name).trim().replace(/[(（].*[)）]$/, '').replace(/^(.+线)[^线]+段$/, '$1');
// A name stands for itself and, being a section or direction, for its whole line too.
export function lineKeys(name) {
  const own = lineKey(name), family = lineKey(fareFamily(name));
  return own === family ? [own] : [own, family];
}
// The keys a name someone writes stands for: its own and, for a name the map uses for a fare-table line (aliases),
// that line's.
export function wantedKeys(wanted) {
  const key = lineKey(wanted), alias = mapAliases().get(key);
  return alias ? [key, lineKey(alias)] : [key];
}
// Whether `wanted` names the line `name`: its own name, the map's name for it or, `name` being a section, the whole
// line.
export const names = (wanted, name) => lineKeys(name).some(key => wantedKeys(wanted).includes(key));
// Of `known` names, the ones `wanted` may have meant: holding its key, sharing its first two characters, or holding it
// without the kind of line, so 沪宁城际 is offered 沪宁高速线 and 沪宁沿江高速线, and 赣深高速 京港高速线赣深段.
export function similarLines(wanted, known) {
  const key = lineKey(wanted);
  if (!key) return [];
  const core = key.replace(/(高速|客专|城际|联络)$/, '');
  return [...new Set(known)].filter(name => !names(wanted, name) && lineKeys(name).some(other => other.includes(key)
    || other.startsWith(key.slice(0, 2)) || (core.length >= 2 && other.includes(core)))).slice(0, 8);
}

function load() {
  if (data) return data;
  const file = new URL('./data/fare-lines.json', import.meta.url);
  if (!fs.existsSync(file)) throw new Error('缺少线路数据 mcp/data/fare-lines.json，请先在仓库根目录运行 node mcp/scripts/crawl-fare-lines.mjs');
  const tables = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))).map(([name, rows]) => {
    // A loop line lists a station at both ends (哈环线 starts and ends at 哈尔滨), so a station keeps every place, and
    // `loop` is the length round.
    const km = new Map();
    for (const [station, at] of rows) km.set(station, [...km.get(station) ?? [], at]);
    const loop = rows[0][0] === rows.at(-1)[0] ? rows.at(-1)[1] - rows[0][1] : 0;
    return {name, key: lineKey(name), family: fareFamily(name), rows, km, loop};
  });
  const families = new Map(), byStation = new Map();
  for (const table of tables) {
    if (!families.has(table.family)) families.set(table.family, []);
    families.get(table.family).push(table);
    for (const station of table.km.keys()) {
      if (!byStation.has(station)) byStation.set(station, []);
      byStation.get(station).push(table);
    }
  }
  data = {tables, families, byStation};
  return data;
}

// Distances between two stations of a table, for every pair of their places and, on a loop line, either way round
// (香坊 to 滨江 on 哈环线, 18 or 10 km).
export const distances = (table, a, b) => [...new Set(table.km.get(a).flatMap(x => table.km.get(b).map(y => {
  const d = Math.abs(x - y);
  return table.loop ? [d, table.loop - d] : [d];
}).flat()))];
// How far a known distance between two stations is from the closest of the table's.
export const offBy = (table, a, b, km) => Math.min(...distances(table, a, b).map(d => Math.abs(d - km)));
// Whether `short` keeps the characters of `long` in order, as lltskb's cut names do.
function cutFrom(short, long) {
  let i = 0;
  for (const c of long) if (c === short[i]) i++;
  return i === short.length;
}
// lltskb also names sections of its own (武九大庐段 runs over 武九客专线's 大阳段 and 阳庐段): two characters in a row
// shared with the table's line, which distances must then confirm.
function related(short, family) {
  for (let i = 0; i + 2 <= short.length; i++) if (family.includes(short.slice(i, i + 2))) return true;
  return false;
}

// Steps between consecutive stations of a route line that the table also lists, how many keep their distance and
// how far off they are in all.
// A station lltskb lists twice in a row (三亚 ending 海南西环线) is no step.
function steps(line, table) {
  let agree = 0, pairs = 0, error = 0, previous;
  line.stations.forEach((station, i) => {
    if (!table.km.has(station) || station === line.stations[previous]) return;
    if (previous != null) {
      pairs++;
      const off = offBy(table, line.stations[previous], station, Math.abs(line.km[i] - line.km[previous]));
      error += off;
      if (off <= KM) agree++;
    }
    previous = i;
  });
  return {agree, pairs, error};
}

// The table a route line is. Its name must be the table's, cut from it or related to it, and the distances decide
// between such tables (京港合安段 is 京港高速线合安段, not 合安线). With no distance to go by, one such table holding
// most of the line's stations is it (海南西环线, counted at the old line's kilometres, is 海南环岛高速线西段). A name
// lltskb made up (北龙线 and 龙黑线 for the two halves of 北黑线) needs the line to follow one table step by step over
// most of its stations.
function identify(line) {
  const tables = load().tables.filter(table => usable(line, table));
  const key = lineKey(line.name);
  const stations = line.stations.filter(station => !/所$/.test(station));
  const cover = table => stations.filter(station => table.km.has(station)).length / stations.length;
  const named = tables.filter(table => cutFrom(key, table.key) || related(key, lineKey(table.family)))
    .map(table => ({table, ...steps(line, table)}));
  // Distances within KM agree, so the closer table and then the one named alike win a tie (南夏宋联络 at 4 km is
  // 南夏宋联络线, not 大王庄联络线 at 5 km sharing its 联络).
  const proven = named.filter(c => c.agree && c.agree * 2 >= c.pairs)
    .sort((a, b) => b.agree - a.agree || a.error - b.error || (b.table.key === key) - (a.table.key === key) || a.pairs - b.pairs);
  if (proven.length) return proven[0].table;
  const exact = named.find(c => c.table.key === key);
  if (exact) return exact.table;
  const covering = named.filter(c => cover(c.table) >= 0.6);
  if (covering.length === 1) return covering[0].table;
  const followed = tables.map(table => ({table, ...steps(line, table), cover: cover(table)}))
    .filter(c => c.agree >= 2 && c.agree >= 0.8 * c.pairs && c.cover >= 0.6)
    .sort((a, b) => b.agree - a.agree);
  return followed.length === 1 || followed[0]?.agree > followed[1]?.agree ? followed[0].table : null;
}

// Names a stretch of an lltskb route line, `from` and `to` being consecutive points on it: the table of the line or
// the one of its sections and directions holding both ends. Where none of them does, the stretch runs on another
// line: the single table holding both ends at lltskb's distance (青藏线 runs on 兰新线 and 兰青线 from 兰州 to 西宁).
// Where each end lies on another of the line's own tables (滠武线's two branches meet beyond 丹水池 and 滠口), that
// distance is derived from both and the table holding both ends is taken regardless. Lines no table is known for
// keep lltskb's name.
export function fareMatcher() {
  const known = new Map();
  return (line, from, to) => {
    if (!known.has(line)) known.set(line, identify(line));
    return stretchTable(line, known.get(line), from, to);
  };
}

// lltskb names the freight lines its trains run on as such (金温货线, 西环货线), so a line it names otherwise is not
// one: its 海南西环线 is the high-speed line, though it keeps the kilometres of 海南西环货线 the fares are counted by.
const usable = (line, table) => line.name.includes('货') || !/货线$/.test(table.name);

// A station a table leaves out: the line, run on from both ends to the nearest stations its table lists, keeps the
// table's distance between them (海南西环线 passes 乐东, which the tables list under 海南环岛高速线西段 only).
export function passes(line, from, to, table) {
  let a = line.stations.indexOf(from), b = line.stations.indexOf(to);
  if (a < 0 || b < 0 || a === b) return false;
  const step = Math.sign(b - a);
  while (a >= 0 && a < line.stations.length && !table.km.has(line.stations[a])) a -= step;
  while (b >= 0 && b < line.stations.length && !table.km.has(line.stations[b])) b += step;
  if (a < 0 || b < 0 || a >= line.stations.length || b >= line.stations.length) return false;
  return offBy(table, line.stations[a], line.stations[b], Math.abs(line.km[b] - line.km[a])) <= KM;
}

function stretchTable(line, table, from, to) {
  const {families, byStation} = load();
  const own = table ? [table, ...families.get(table.family).filter(other => other !== table)] : [];
  const ends = [from, to].filter(station => byStation.has(station));
  const holds = candidate => ends.every(station => candidate.km.has(station));
  const section = own.find(holds);
  if (section) return section.name;
  const split = ends.length === 2 && ends.every(station => own.some(candidate => candidate.km.has(station)));
  const holders = ends.length === 2 ? byStation.get(from).filter(candidate => holds(candidate) && usable(line, candidate)) : [];
  if (split && holders.length === 1) return holders[0].name;
  const passed = own.find(candidate => passes(line, from, to, candidate));
  if (passed) return passed.name;
  if (ends.length === 2) {
    const step = Math.abs(line.km[line.stations.indexOf(to)] - line.km[line.stations.indexOf(from)]);
    const off = candidate => offBy(candidate, from, to, step);
    holders.sort((a, b) => off(a) - off(b));
    // Parallel lines at one distance: the one sharing the most stations with the route line.
    const shared = candidate => line.stations.filter(station => candidate.km.has(station)).length;
    const close = holders.filter(candidate => off(candidate) <= KM).sort((a, b) => off(a) - off(b) || shared(b) - shared(a));
    if (close.length === 1 || close.length > 1 && (off(close[0]) < off(close[1]) || shared(close[0]) > shared(close[1]))) return close[0].name;
    // lltskb derives the kilometres of a stretch its line shares with another; one line holding both ends is it.
    if (table && holders.length && holders.every(candidate => candidate.family === holders[0].family)) return holders[0].name;
  }
  if (!table) return line.name;
  const held = candidate => ends.filter(station => candidate.km.has(station)).length;
  return own.reduce((best, candidate) => held(candidate) > held(best) ? candidate : best).name;
}

// The sections between two consecutive stops of a train without a route: the table holding both at the
// timetable's distance (`km`, null when unknown), or else two tables meeting at a station where the distances on
// each add up to it. Parallel tables at one distance are narrowed by `prefer` (names to the ones that suit the
// train) and listed together when it cannot tell them apart. Null when nothing fits.
export function fareSections(from, to, km, prefer) {
  const {byStation} = load();
  const direct = (byStation.get(from) ?? []).filter(table => table.km.has(to) && (km == null || offBy(table, from, to, km) <= KM))
    .map(table => table.name);
  if (direct.length) return [{from, to, lines: direct.length > 1 ? prefer(direct) : direct}];
  if (km == null) return null;
  const found = [];
  for (const first of byStation.get(from) ?? []) {
    for (const junction of first.km.keys()) {
      if (junction === from || junction === to) continue;
      const before = distances(first, from, junction).filter(d => d < km);
      for (const second of byStation.get(junction)) {
        if (second === first || !second.km.has(to) || !before.some(d => offBy(second, junction, to, km - d) <= KM)) continue;
        found.push([{from, to: junction, lines: [first.name]}, {from: junction, to, lines: [second.name]}]);
      }
    }
  }
  return found.length === 1 ? found[0] : null;
}

// The map's names for fare-table lines it writes differently (沪宁城际线 for 沪宁高速线, 广深线 for 广九线), by lineKey:
// a map line is identified the way a route line is, and must be that table: at least 60% of its stations (junctions
// aside) on the table, and both ends of the table on it. A map line running over part of a table (宁蓉线宁渝段 stops
// at 重庆北, the table runs on to 成都东), or a table over part of it (新长线 over 新靖线新海段), gets no alias.
let aliases = null;
export function mapAliases() {
  if (aliases) return aliases;
  aliases = new Map();
  const file = new URL('./data/geogv.json', import.meta.url);
  const share = (stations, other) => {
    const own = [...stations].filter(station => !/所$/.test(station));
    return own.filter(station => other.has(station)).length / own.length;
  };
  for (const {name, stations} of Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).lines)) {
    const known = stations.filter(([, km]) => km != null);
    if (known.length < 2) continue;
    const key = lineKey(name);
    // A name the tables use themselves stays theirs.
    if (load().tables.some(table => table.key === key || lineKey(table.family) === key)) continue;
    const table = identify({name, stations: known.map(([station]) => station), km: known.map(([, km]) => km)});
    if (!table) continue;
    const mine = new Set(stations.map(([station]) => station));
    const ends = table.rows.map(([station]) => station).filter(station => !/所$/.test(station));
    if (share(mine, table.km) >= 0.6 && mine.has(ends[0]) && mine.has(ends.at(-1))) aliases.set(key, table.name);
  }
  return aliases;
}

// The tables `wanted` names: every table of the line it names in whole (昆河线 is 昆河线 and its 北段 and 南段), else
// the section or direction it names.
export function fareLines(wanted) {
  const {tables} = load();
  const keys = wantedKeys(wanted);
  const whole = tables.filter(table => keys.includes(lineKey(table.family)));
  const exact = tables.filter(table => keys.includes(table.key));
  return (whole.length ? whole : exact)
    .map(table => ({name: table.name, line: table.family, stations: table.rows.map(([station, km]) => ({name: station, km}))}));
}

export const fareTables = () => load().tables;
