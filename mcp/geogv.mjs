// Line and station data crawled from cnrail.geogv.org (中国铁路地图) by scripts/crawl-geogv.mjs.
import fs from 'node:fs';
import {indexConnections, indexExtensions, indexFamilies, inferSections, junctionKey} from './geogv-topology.mjs';

const UNLISTED = '未收录线路';
const TILE_SOURCE = '中国铁路地图瓦片（车站接口未收录）';
let data = null;

function load() {
  if (data) return data;
  const file = new URL('./data/geogv.json', import.meta.url);
  if (!fs.existsSync(file)) throw new Error('缺少线路数据 data/geogv.json，请先运行 node scripts/crawl-geogv.mjs');
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tileLines = new URL('./data/geogv-tile-lines.json', import.meta.url);
  if (fs.existsSync(tileLines)) addTileLines(data, JSON.parse(fs.readFileSync(tileLines, 'utf8')));
  const topology = new URL('./data/geogv-connections.json', import.meta.url);
  const {connections, tileSource} = fs.existsSync(topology)
    ? JSON.parse(fs.readFileSync(topology, 'utf8'))
    : {connections: []};
  data.connections = connections.map(connection => ({...connection, tileSource}));
  data.connectionsByPair = indexConnections(connections);
  data.stationLines = new Map(Object.entries(data.stations).map(([name, station]) =>
    [name, new Set(station.lines.map(line => data.lines[line.eid]?.name).filter(Boolean))]));
  const lines = Object.values(data.lines);
  data.families = indexFamilies(lines, data.stations);
  data.catalogFamilies = new Map();
  data.lineTypes = new Map();
  for (const line of lines) {
    const family = data.families.get(line.name);
    if (!data.catalogFamilies.has(family)) data.catalogFamilies.set(family, []);
    data.catalogFamilies.get(family).push(line);
    data.lineTypes.set(line.name, line.type);
  }
  for (const [family, lines] of data.catalogFamilies) {
    if (lines.every(line => line.type === lines[0].type)) data.lineTypes.set(family, lines[0].type);
  }
  // Station links the line's own station list lacks, such as those found on the map's tiles, count as well.
  data.linesAt = new Map();
  const link = (station, line) => {
    const key = junctionKey(station);
    if (!data.linesAt.has(key)) data.linesAt.set(key, new Set());
    data.linesAt.get(key).add(line);
  };
  for (const line of lines) for (const [station] of line.stations) link(station, line);
  for (const [name, {lines}] of Object.entries(data.stations)) for (const {eid} of lines) if (data.lines[eid]) link(name, data.lines[eid]);
  return data;
}

// Joins the links scripts/crawl-geogv-tile-lines.mjs found on the map's tiles: lines the station API lacks get the
// id tile:<name>, and every added line or station link records that it came from the tiles.
function addTileLines(target, {source, zoom, lines, links}) {
  const origin = {kind: 'tiles', source, zoom};
  for (const {name, mapTypes, runs} of lines) {
    target.lines[`tile:${name}`] = {name, ...(mapTypes.every(type => type === 'HSR') && {type: '高速铁路'}), mapTypes,
      stations: runs.flat(), runs, origin};
  }
  const ids = new Map(Object.entries(target.lines).map(([eid, line]) => [line.name, eid]));
  for (const {line, station, catalog} of links) {
    const eid = ids.get(line);
    if (catalog !== !eid.startsWith('tile:')) throw new Error(`geogv-tile-lines.json 与 geogv.json 不一致：${line}`);
    const run = target.lines[eid].runs?.find(stops => stops.some(([name]) => name === station)) ?? [];
    const index = run.findIndex(([name]) => name === station);
    target.stations[station].lines.push({eid, previous: index > 0 ? [run[index - 1][0]] : [],
      next: index >= 0 && index < run.length - 1 ? [run[index + 1][0]] : [], origin});
  }
}

const bare = name => String(name).trim().replace(/线$/, '');
// A catalog section matches its own name and its parent line. A request for one section
// must keep its own key even when it shares a parent with another requested section.
export const lineKey = name => String(name).trim().replace(/(客运专线|客专线?)$/, '客专').replace(/线$/, '')
  .replace(/(高速铁路|高铁|高速)$/, '高速').replace(/城际铁路$/, '城际').replace(/铁路$/, '');

export function lineKeys(name) {
  const family = load().families.get(name) ?? name;
  return family === name ? [lineKey(name)] : [lineKey(name), lineKey(family)];
}

export function stationSummary(name) {
  const station = load().stations[name];
  if (!station) return null;
  return {
    location: station.location ?? null, opened: station.opened ?? null, layout: station.layout ?? null,
    operators: station.operators ?? [],
    lines: station.lines.map(line => ({line: data.lines[line.eid]?.name ?? UNLISTED, previous: line.previous, next: line.next,
      ...(line.origin && {source: TILE_SOURCE})})),
    transferStations: station.transfers ?? [],
    ...(station.connected && {connectedPlaces: station.connected}),
  };
}

export function findLine(name) {
  const {lines: catalog, connections} = load();
  const lines = [...Object.values(catalog), ...connections.map(connection => ({
    ...connection, type: '联络线', stations: [],
  }))];
  const wanted = name.trim(), shortName = bare(wanted);
  let line = lines.find(item => item.name === wanted) ?? lines.find(item => bare(item.name) === shortName);
  if (!line) {
    const key = lineKey(wanted);
    const aliases = new Map();
    for (const entry of lines) {
      if (lineKeys(entry.name).includes(key) && !aliases.has(entry.name)) aliases.set(entry.name, entry);
    }
    if (aliases.size > 1) return {matches: [...aliases.keys()].slice(0, 20)};
    line = aliases.values().next().value;
  }
  if (!line) return {matches: [...new Set(lines.filter(item => item.name.includes(shortName)).map(item => item.name))].slice(0, 20)};
  const topology = connections.find(connection => connection.name === line.name);
  return {line: {name: line.name, type: line.type ?? null, designSpeed: line.designSpeed ?? null, tracks: line.tracks ?? null,
    electrified: line.electrified ?? null, updated: line.updated ?? null,
    ...(topology && {anchors: topology.anchors, mapType: topology.mapType, tileSource: topology.tileSource,
      ...(topology.variants && {variants: topology.variants.map(({anchors}) => ({anchors}))})}),
    ...(line.origin && {source: TILE_SOURCE, mapTypes: line.mapTypes, tileSource: line.origin.source,
      note: '只含经时刻表核实的车站，里程沿地图轨道量出'}),
    stations: line.stations.map(([station, km]) => ({name: station, km}))}};
}

// Pairs of timetable stations the map links for transfer on foot, such as 广州南 and 番禺.
export function transferPairs() {
  return Object.entries(load().stations).flatMap(([name, station]) => (station.transfers ?? []).map(other => [name, other]));
}

// The sections between every pair of consecutive stops of a train, entry i covering stop i to stop i + 1, and the
// lines they run on. `route`, the train's route from lltskb (routeLookup in lib/lltskb-db.mjs), names the line of
// every stretch of track, junctions included: G5 runs 京沪高速线 to 黄渡所, 黄渡联络线 to 南翔北所 and 沪宁城际线
// into 上海. Stop pairs the route does not cover, and trains without one, are named by the lines both stops lie on
// in the map's catalog, inferred across lines by inferSections, or 未收录线路.
// `code`, the train's code, picks between catalog lines that fit the mileage equally.
export function linesByStop(names, mileage, code, route, match = routeLineName) {
  const pairs = [];
  let cursor = 0;
  for (let i = 1; i < names.length; i++) {
    const from = names[i - 1], to = names[i];
    const start = route?.findIndex((node, index) => index >= cursor && node.station === from) ?? -1;
    const end = start < 0 ? -1 : route.findIndex((node, index) => index > start && node.station === to);
    if (end >= 0) cursor = end;
    const km = mileage?.[i] != null && mileage[i - 1] != null ? mileage[i] - mileage[i - 1] : 0;
    pairs.push(end >= 0 ? routeParts(route.slice(start, end + 1), match) : catalogParts(from, to, km, code));
  }
  return pairs;
}

// Join consecutive sections on one line while keeping both sides of a return to the same station.
export function mergeSections(parts) {
  const sections = [];
  for (const part of parts) {
    const last = sections.at(-1);
    if (last && last.from !== part.to && last.inferred === part.inferred && last.lines.join() === part.lines.join()) last.to = part.to;
    else sections.push({...part});
  }
  return sections;
}

function routeParts(nodes, match) {
  const parts = [];
  for (let index = 1; index < nodes.length; index++) {
    const from = nodes[index - 1].station, to = nodes[index].station;
    const line = match(nodes[index].line, from, to), last = parts.at(-1);
    if (last?.lines[0] === line && last.from !== to) last.to = to;
    else parts.push({from, to, lines: [line]});
  }
  return parts;
}

export function routeMatcher(routes) {
  const extension = indexExtensions(routes, Object.values(load().lines));
  return (line, from, to) => extension(line, from, to) ?? routeLineName(line, from, to);
}

const routeLineNames = new WeakMap();
function routeLineName(line, from, to) {
  if (!routeLineNames.has(line)) routeLineNames.set(line, matchRoute(line));
  const {name, stations} = routeLineNames.get(line);
  if (!stations) return name;
  const left = stations.get(junctionKey(from)), right = stations.get(junctionKey(to));
  const shared = left && right ? left.filter(section => right.includes(section)) : left ?? right;
  return shared?.length === 1 ? shared[0] : name;
}

// Match the short lltskb line name to a family before identifying sections along the route.
function matchRoute(line) {
  const {catalogFamilies, linesAt, families} = load();
  let name = [line.name, `${line.name}线`].find(candidate => catalogFamilies.has(candidate));
  if (!name) {
    const connecting = CONNECTING_NAME.test(line.name);
    const conventional = [...line.classes].every(initial => CONVENTIONAL.test(initial));
    const fits = ({name: candidate, type}) => (!connecting || isConnecting(candidate, type))
      && !(conventional && (type === '高速铁路' || type === '快速铁路'));
    const shared = new Map();
    for (const station of line.stations) {
      const matches = new Set([...linesAt.get(junctionKey(station)) ?? []].filter(fits).map(candidate => families.get(candidate.name)));
      for (const family of matches) shared.set(family, (shared.get(family) ?? 0) + 1);
    }
    const [[best, count] = [], [, runnerUp = 0] = []] = [...shared].sort((a, b) => b[1] - a[1]);
    const clear = count - runnerUp >= Math.max(2, line.stations.length * 0.2)
      || (count > runnerUp && best.startsWith(line.name.slice(0, 2)));
    name = count >= line.stations.length * 0.8 && clear ? best : line.name;
  }
  const sections = catalogFamilies.get(name);
  if (!sections || (sections.length === 1 && sections[0].name === name)) return {name};
  const stations = new Map();
  for (const station of line.stations) {
    const key = junctionKey(station), at = linesAt.get(key);
    const matches = sections.filter(section => at?.has(section)).map(section => section.name);
    if (matches.length) stations.set(key, matches);
  }
  // A missing junction between two stops of one section belongs to that section too
  // (海口–荣山村所–长流). Leave extensions beyond the catalog endpoints unassigned.
  const order = line.stations.map(junctionKey);
  let previous;
  for (const [index, key] of order.entries()) {
    if (!stations.has(key)) continue;
    if (previous != null && index > previous + 1) {
      const shared = stations.get(order[previous]).filter(section => stations.get(key).includes(section));
      if (shared.length === 1) for (let i = previous + 1; i < index; i++) stations.set(order[i], shared);
    }
    previous = index;
  }
  return {name, stations};
}

// Names of connecting lines, lltskb cutting them short at five characters: 黄渡联络线, 衢州西联络, 南平北联线.
const CONNECTING_NAME = /联(络)?线?$/;
// Connecting lines are the catalog's LINK lines (仙宁线) and lines named as such, whatever type the catalog gives
// them (徐州东联络线 is a 高速铁路 line there, 安庆联络线 a 快速铁路 one).
const isConnecting = (name, type) => type === 'LINK' || CONNECTING_NAME.test(name);

// Sections between two stops named by the lines both lie on in the map's catalog, or inferred across lines by
// inferSections; one 未收录线路 section when neither works.
function catalogParts(from, to, km, code) {
  const {stationLines, stations, lines: catalog, connectionsByPair} = load();
  const features = name => stations[name]?.lines.map(({eid}) => catalog[eid]).filter(Boolean) ?? [];
  const before = stationLines.get(from), after = stationLines.get(to);
  const shared = before && after ? fittingLines([...before].filter(line => after.has(line)), from, to, km, features, code) : [];
  const inferred = !shared.length && km > 0 && before && after
    ? inferSections(from, to, km, stations[from].kid, stations[to].kid, features(from), features(to), connectionsByPair)
    : [];
  const parts = inferred.length ? inferred : [{from, to, lines: shared.length ? shared : [UNLISTED]}];
  // Sections of one line joined at a junction are that line, not an inference.
  if (parts.length > 1 && parts.every(part => part.lines.join() === parts[0].lines.join())) {
    return [{from, to, lines: parts[0].lines}];
  }
  return parts;
}

// Of the lines both stations lie on, the ones whose distance between them fits the timetable mileage best:
// 秦皇岛 to 唐山 is 147 km, as on 津秦高速线, while 津山线 takes 157 km. Lines that fit equally, such as 京哈线
// and 京哈高速线 from 哈尔滨 to 哈尔滨西, go by train class: EMUs take high-speed lines, or else the faster lines such
// as 京哈线, which runs on the former 秦沈客运专线 from 山海关 to 秦皇岛; conventional trains take the lines that
// are not high-speed only. All of them when nothing tells them apart.
function fittingLines(lines, from, to, km, features, code) {
  if (lines.length < 2) return lines;
  let fitting = lines;
  if (km > 0) {
    const ends = [from, to].map(name => load().stations[name].kid);
    const error = new Map(lines.map(name => {
      const line = features(from).find(feature => feature.name === name);
      const [a, b] = ends.map(kid => line.stations.find(([, , stationKid]) => stationKid === kid)?.[1]);
      return [name, a == null || b == null ? Infinity : Math.abs(Math.abs(b - a) - km)];
    }));
    const best = Math.min(...error.values());
    if (best <= Math.max(2, km * 0.05)) fitting = lines.filter(name => error.get(name) <= best + 1);
  }
  if (fitting.length < 2 || !code) return fitting;
  const type = name => load().lineTypes.get(name);
  const preferred = CONVENTIONAL.test(code)
    ? [fitting.filter(name => type(name) !== '高速铁路')]
    : [fitting.filter(name => type(name) === '高速铁路'), fitting.filter(name => FASTER.has(type(name)))];
  return preferred.find(names => names.length) ?? fitting;
}

// Conventional passenger codes. K and T are left out: from 2026-12-28 they name EMU classes.
const CONVENTIONAL = /^([ZNVY]|\d)/;
const FASTER = new Set(['快速铁路', '高速/普速铁路']);

// `scope` lists 城际, 高铁 or line names. 城际 covers sections on lines named …城际, 高铁 sections on 高速铁路
// lines. Connecting lines (isConnecting) count as having no type of their own, so one the scope does not name
// follows the lines it joins: it is covered when the nearest sections on other lines before and after it are, or
// the one of them a leg has when it starts or ends on the connecting line. Sections of unknown type,
// 未收录线路 and other lltskb lines the catalog lacks (杭甬线), and a connecting line with no other line beside it,
// are covered by 城际 when the train is a C or S train and by 高铁 when it is a G or T train (T names 300 km/h
// EMUs from 2026-12-28); with only line names they pass, as they cannot be checked. Returns the sections no entry
// covers.
export function outsideSections(code, sections, scope) {
  const names = scope.filter(item => item !== '城际' && item !== '高铁').map(lineKey);
  const intercity = scope.includes('城际'), highSpeed = scope.includes('高铁');
  const coversUnknown = (intercity && 'CS'.includes(code[0])) || (highSpeed && 'GT'.includes(code[0])) || (!intercity && !highSpeed);
  const {lineTypes} = load();
  const named = line => lineKeys(line).some(key => names.includes(key)) || (intercity && line.includes('城际'));
  const covered = line => named(line) || (lineTypes.has(line) ? highSpeed && lineTypes.get(line) === '高速铁路' : coversUnknown);
  const connectingLine = line => !named(line) && isConnecting(line, lineTypes.get(line));
  const own = sections.map(section => section.lines.some(covered));
  const connecting = sections.map(({lines}) => lines.every(connectingLine));
  const beside = (index, step) => {
    for (let at = index + step; at >= 0 && at < sections.length; at += step) if (!connecting[at]) return own[at];
    return null;
  };
  return sections.filter((section, index) => {
    if (!connecting[index]) return !own[index];
    const sides = [beside(index, -1), beside(index, 1)].filter(side => side !== null);
    return sides.length ? sides.includes(false) : !coversUnknown;
  });
}

// Whether a section runs on one of the lines named in `scope`.
export function onNamedLine(section, scope) {
  const names = scope.map(lineKey);
  return section.lines.some(line => lineKeys(line).some(key => names.includes(key)));
}
