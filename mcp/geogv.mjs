// Line and station data crawled from cnrail.geogv.org (中国铁路地图) by scripts/crawl-geogv.mjs.
import fs from 'node:fs';
import {indexConnections, inferSections, lineFamily} from './geogv-topology.mjs';
import {routeLineChanges} from './geogv-route.mjs';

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
  const {connections, anonymous = [], routePoints = {}, detail, tileSource} = fs.existsSync(topology)
    ? JSON.parse(fs.readFileSync(topology, 'utf8'))
    : {connections: []};
  data.connections = connections.map(connection => ({...connection, tileSource}));
  data.connectionsByPair = indexConnections(connections);
  data.routeTopology = {catalog: new Map(Object.values(data.lines).map(line => [line.name, line])),
    connectionsByPair: indexConnections([...connections, ...anonymous], true), routePoints, zoom: detail?.zoom};
  data.stationLines = new Map(Object.entries(data.stations).map(([name, station]) =>
    [name, new Set(station.lines.map(line => data.lines[line.eid]?.name).filter(Boolean))]));
  data.lineTypes = new Map(Object.values(data.lines).flatMap(line => [[lineFamily(line.name), line.type], [line.name, line.type]]));
  for (const {name, mapType} of connections) {
    if (mapType === 'HSR') data.lineTypes.set(name, '高速铁路');
  }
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
// Scope entries name whole lines; a catalog section in the scope stands for its line.
const scopeKey = name => bare(lineFamily(String(name).trim()));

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
  const wanted = bare(name);
  const line = lines.find(item => bare(item.name) === wanted);
  if (!line) return {matches: [...new Set(lines.filter(item => item.name.includes(wanted)).map(item => item.name))].slice(0, 20)};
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

// Sections of a ride named by the lines both ends of each consecutive stop pair lie on. Pairs the map has no
// shared line for are 未收录线路. Catalog sections are named by their whole line, so a ride from 桐城东 to 太湖南
// through the junction of 京港高速线合安段 and 安九段 stays on 京港高速线. `code`, the train's code, picks between
// lines that fit the mileage equally.
export function linesAlong(names, mileage, code) {
  const {stationLines, stations, lines: catalog, connectionsByPair} = load();
  const features = name => stations[name]?.lines.map(({eid}) => catalog[eid]).filter(Boolean) ?? [];
  const sections = [];
  for (let i = 1; i < names.length; i++) {
    const from = names[i - 1], to = names[i];
    const before = stationLines.get(from), after = stationLines.get(to);
    const km = mileage?.[i] != null && mileage[i - 1] != null ? mileage[i] - mileage[i - 1] : 0;
    const shared = before && after ? fittingLines([...before].filter(line => after.has(line)), from, to, km, features, code) : [];
    const inferred = !shared.length && km > 0 && before && after
      ? inferSections(from, to, km, stations[from].kid, stations[to].kid, features(from), features(to), connectionsByPair)
      : [];
    const parts = (inferred.length ? inferred : [{from, to, lines: shared.length ? shared : [UNLISTED]}])
      .map(part => ({...part, lines: [...new Set(part.lines.map(lineFamily))]}));
    // Sections of one line joined at a junction are that line, not an inference.
    if (parts.length > 1 && parts.every(part => part.lines.join() === parts[0].lines.join())) {
      parts.splice(0, parts.length, {from, to, lines: parts[0].lines});
    }
    for (const part of parts) {
      const last = sections.at(-1);
      if (last && last.inferred === part.inferred && last.lines.join() === part.lines.join()) last.to = part.to;
      else sections.push(part);
    }
  }
  return sections;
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

let routeNodes;

function indexRouteNodes() {
  const nodes = new Map();
  const add = (name, kid, line) => {
    const identities = nodes.get(name) ?? new Map();
    const lines = identities.get(kid) ?? new Set();
    lines.add(line);
    identities.set(kid, lines);
    nodes.set(name, identities);
  };
  const {lines: catalog, stations} = load();
  for (const line of Object.values(catalog)) {
    for (const [name, , kid] of line.stations) add(name, kid, line.name);
  }
  // Station links the line's own station list lacks, such as those found on the map's tiles.
  for (const [name, {kid, lines}] of Object.entries(stations)) {
    for (const {eid} of lines) if (catalog[eid]) add(name, kid, catalog[eid].name);
  }
  return nodes;
}

function routeNode(name) {
  routeNodes ??= indexRouteNodes();
  const canonical = routeNodes.has(name) ? name : name.replace(/所$/, '线路所');
  const identities = routeNodes.get(canonical);
  if (identities?.size !== 1) return null;
  const [kid, lines] = identities.entries().next().value;
  return {name: canonical, kid, lines, point: load().routeTopology.routePoints[kid]};
}

function routeLineCandidates(from, to) {
  const {connections} = load();
  const start = routeNode(from), end = routeNode(to);
  if (!start || !end) return [];
  const first = start.lines, last = end.lines;
  const candidates = [...first].filter(line => last.has(line));
  for (const connection of connections) {
    for (const {anchors: [left, right]} of connection.variants ?? [connection]) {
      if ((left.station === start.name && right.station === end.name && first.has(left.line) && last.has(right.line))
        || (right.station === start.name && left.station === end.name && first.has(right.line) && last.has(left.line))) {
        candidates.push(connection.name);
      }
    }
  }
  return [...new Set(candidates)];
}

export function analyseRoute(segments) {
  const annotated = segments.map(segment => ({...segment, lineCandidates: routeLineCandidates(segment.from, segment.to)}));
  return {segments: annotated, lineChanges: routeLineChanges(annotated, {...load().routeTopology, node: routeNode})};
}

// `scope` lists 城际, 高铁 or line names. 城际 covers sections on lines named …城际, 高铁 sections on 高速铁路
// lines. Sections the map has no line for are covered by 城际 when the train is a C or S train and by 高铁 when it
// is a G or T train (T names 300 km/h EMUs from 2026-12-28); with only line names they pass, as they cannot be
// checked. Returns the sections no entry covers.
export function outsideSections(code, sections, scope) {
  const names = scope.filter(item => item !== '城际' && item !== '高铁').map(scopeKey);
  const intercity = scope.includes('城际'), highSpeed = scope.includes('高铁');
  const coversUnlisted = (intercity && 'CS'.includes(code[0])) || (highSpeed && 'GT'.includes(code[0])) || (!intercity && !highSpeed);
  const covered = line => line === UNLISTED ? coversUnlisted : names.includes(scopeKey(line))
    || (intercity && line.includes('城际')) || (highSpeed && load().lineTypes.get(line) === '高速铁路');
  return sections.filter(section => !section.lines.some(covered));
}

// Whether a section runs on one of the lines named in `scope`.
export const onNamedLine = (section, scope) => section.lines.some(line => scope.map(scopeKey).includes(scopeKey(line)));
