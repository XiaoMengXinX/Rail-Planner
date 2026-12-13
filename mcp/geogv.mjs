// Line and station data crawled from cnrail.geogv.org (中国铁路地图) by scripts/crawl-geogv.mjs.
import fs from 'node:fs';
import {fareFamily, fareLines, fareTables, fareSections, lineKey, lineKeys, mapAliases, names, similarLines} from './fare-lines.mjs';

const UNLISTED = '未收录线路';
const TILE_SOURCE = '中国铁路地图瓦片（车站接口未收录）';
let data = null;

function load() {
  if (data) return data;
  const file = new URL('./data/geogv.json', import.meta.url);
  if (!fs.existsSync(file)) throw new Error('缺少线路数据 mcp/data/geogv.json，请先在仓库根目录运行 node mcp/scripts/crawl-geogv.mjs');
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tileLines = new URL('./data/geogv-tile-lines.json', import.meta.url);
  if (fs.existsSync(tileLines)) addTileLines(data, JSON.parse(fs.readFileSync(tileLines, 'utf8')));
  const topology = new URL('./data/geogv-connections.json', import.meta.url);
  const {connections, tileSource} = fs.existsSync(topology)
    ? JSON.parse(fs.readFileSync(topology, 'utf8'))
    : {connections: []};
  data.connections = connections.map(connection => ({...connection, tileSource}));
  // Types by lineKey, so fare-table names find them, and under the fare-table name of a line the map names otherwise
  // (mapAliases); a line's type also stands for the sections the map splits differently when they all share it.
  data.lineTypes = new Map();
  const byFamily = new Map();
  for (const line of Object.values(data.lines)) {
    data.lineTypes.set(lineKey(line.name), line.type);
    const family = lineKey(fareFamily(line.name));
    if (!byFamily.has(family)) byFamily.set(family, new Set());
    byFamily.get(family).add(line.type);
  }
  for (const [family, types] of byFamily) if (types.size === 1 && !data.lineTypes.has(family)) data.lineTypes.set(family, [...types][0]);
  for (const line of Object.values(data.lines)) {
    const alias = mapAliases().get(lineKey(line.name));
    if (alias && !data.lineTypes.has(lineKey(alias))) data.lineTypes.set(lineKey(alias), line.type);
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

// The map's type of a line: by its name, by the line its section belongs to, else 高速铁路 for a fare-table
// 高速线. Undefined when unknown.
export function lineType(name) {
  const {lineTypes} = load();
  return lineKeys(name).map(key => lineTypes.get(key)).find(Boolean) ?? (/高速线/.test(name) ? '高速铁路' : undefined);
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

// What line_info tells of a line: the fare-table sections `wanted` names (fareLines, the map's names included), each
// with its stations and fare kilometres, and what the map's catalog says of the line under whatever name it uses.
// Lines missing from the fare tables, such as freight lines and the newest ones, come from the catalog alone.
// Unknown names get the similar ones.
export function findLine(wanted) {
  const {lines: catalog, connections} = load();
  // Connecting lines the catalog lists too keep its entry; mapDetails adds what the tiles tell of them.
  const listed = new Set(Object.values(catalog).map(line => line.name));
  const entries = [...Object.values(catalog), ...connections.filter(connection => !listed.has(connection.name))
    .map(connection => ({...connection, type: '联络线', stations: []}))];
  const key = lineKey(wanted);
  const exact = entries.filter(entry => lineKey(entry.name) === key);
  const mapped = exact.length ? exact : entries.filter(entry => names(wanted, entry.name));
  const sections = fareLines(wanted);
  if (sections.length) {
    const map = exact.length ? exact : entries.filter(entry => sections.some(section => names(entry.name, section.name)));
    const lines = [...new Set(sections.map(section => section.line))];
    const siblings = lines.length === 1 ? fareLines(lines[0]).map(section => section.name) : [];
    // A whole line has a type when its sections share it (海南环岛高速线 has none: 东段 is 高速铁路, 西段 快速铁路).
    const types = new Set(sections.map(section => lineType(section.name) ?? null));
    return {line: {name: lines.length === 1 ? lines[0] : sections[0].name, type: types.size === 1 ? [...types][0] : null,
      sections, ...(siblings.length > sections.length && {otherSections: siblings.filter(name => !sections.some(section => section.name === name))}),
      ...(map.length === 1 && {map: mapDetails(map[0], connections, false)})}};
  }
  if (mapped.length > 1) return {matches: mapped.map(entry => entry.name).slice(0, 20)};
  if (mapped.length) return {line: mapDetails(mapped[0], connections, true)};
  return {matches: similarLines(wanted, [...fareTables().map(table => table.name), ...entries.map(entry => entry.name)])};
}

function mapDetails(line, connections, withStations) {
  const topology = connections.find(connection => connection.name === line.name);
  return {name: line.name, type: line.type ?? null, designSpeed: line.designSpeed ?? null, tracks: line.tracks ?? null,
    electrified: line.electrified ?? null, updated: line.updated ?? null,
    ...(topology && {anchors: topology.anchors, mapType: topology.mapType, tileSource: topology.tileSource,
      ...(topology.variants && {variants: topology.variants.map(({anchors}) => ({anchors}))})}),
    ...(line.origin && {source: TILE_SOURCE, mapTypes: line.mapTypes, tileSource: line.origin.source,
      ...(withStations && {note: '只含经时刻表核实的车站，里程沿地图轨道量出'})}),
    ...(withStations && {stations: line.stations.map(([station, km]) => ({name: station, km}))})};
}

// Pairs of timetable stations the map links for transfer on foot, such as 广州南 and 番禺.
export function transferPairs() {
  return Object.entries(load().stations).flatMap(([name, station]) => (station.transfers ?? []).map(other => [name, other]));
}

// The sections between every pair of consecutive stops of a train, entry i covering stop i to stop i + 1, and the
// lines they run on. `route`, the train's route from lltskb (routeLookup in lib/lltskb-db.mjs), names the line of
// every stretch of track, junctions included: G5 runs 京沪高速线 to 黄渡所, 黄渡联络线 to 南翔北所 and 沪宁高速线
// into 上海; `match` (fareMatcher) gives each stretch its fare-table name. Stop pairs the route does not cover, and
// trains without one, take the fare-table lines fitting the timetable's distance (fareSections), or 未收录线路.
// `code`, the train's code, picks between parallel lines at the same distance.
export function linesByStop(names, mileage, code, route, match) {
  return routeByStop(names, route, mileage).map((nodes, i) => {
    if (nodes) return routeParts(nodes, match);
    const from = names[i], to = names[i + 1];
    // A step of 0 km between two stations is a gap in the timetable, not a distance.
    const km = mileage?.[i + 1] > mileage?.[i] ? mileage[i + 1] - mileage[i] : null;
    return fareSections(from, to, km, lines => byTrainClass(lines, code)) ?? [{from, to, lines: [UNLISTED]}];
  });
}

// For each pair of adjacent stops, the route nodes from one stop to the next, or null where the route does not lead
// from one to the other. A route passing a station twice is matched in order; when the route leaves a stop more than
// once before reaching the next one (D2987 runs 桂林北, 桂林, 桂林北, 阳朔), `mileage` picks the stretch of the
// timetable's distance, else the first.
export function routeByStop(names, route, mileage) {
  const pairs = [];
  let cursor = 0;
  for (let i = 1; i < names.length; i++) {
    const from = names[i - 1], to = names[i];
    const km = mileage?.[i] > mileage?.[i - 1] ? mileage[i] - mileage[i - 1] : null;
    let best = null;
    for (let start = cursor; route && start < route.length; start++) {
      if (route[start].station !== from) continue;
      const end = route.findIndex((node, index) => index > start && node.station === to);
      if (end < 0) break;
      const nodes = route.slice(start, end + 1), off = km === null ? 0 : Math.abs(routeKm(nodes) - km);
      if (!best || off < best.off || (Number.isNaN(best.off) && !Number.isNaN(off))) best = {nodes, off, end};
      if (km === null) break;
    }
    if (best) cursor = best.end;
    pairs.push(best?.nodes ?? null);
  }
  return pairs;
}

// Fare distance along route nodes, each step measured on the line leading to it; NaN when a line does not list a
// station, and then any other stretch is preferred.
function routeKm(nodes) {
  let total = 0;
  for (let i = 1; i < nodes.length; i++) {
    const {stations, km} = nodes[i].line;
    total += Math.abs(km[stations.indexOf(nodes[i].station)] - km[stations.indexOf(nodes[i - 1].station)]);
  }
  return total;
}

// Of parallel lines, the ones the train class runs on: EMUs take high-speed lines, or else the faster ones (京哈线
// from 山海关 to 秦皇岛 is the former 秦沈客运专线); conventional trains take the lines that are not high-speed. All of
// them when nothing tells them apart.
function byTrainClass(lines, code) {
  const preferred = CONVENTIONAL.test(code)
    ? [lines.filter(line => lineType(line) !== '高速铁路')]
    : [lines.filter(line => lineType(line) === '高速铁路'), lines.filter(line => FASTER.has(lineType(line)))];
  return preferred.find(names => names.length) ?? lines;
}

// Conventional passenger codes. K and T are left out: from 2026-12-28 they name EMU classes.
const CONVENTIONAL = /^([ZNVY]|\d)/;
const FASTER = new Set(['快速铁路', '高速/普速铁路']);

// Join consecutive sections on one line while keeping both sides of a return to the same station.
export function mergeSections(parts) {
  const sections = [];
  for (const part of parts) {
    const last = sections.at(-1);
    if (last && last.from !== part.to && last.lines.join() === part.lines.join()) last.to = part.to;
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

// Names of connecting lines, lltskb cutting them short at five characters: 黄渡联络线, 衢州西联络, 南平北联线.
const CONNECTING_NAME = /联(络)?线?$/;
// Connecting lines are the catalog's LINK lines (仙宁线) and lines named as such, whatever type the catalog gives
// them (徐州东联络线 is a 高速铁路 line there, 安庆联络线 a 快速铁路 one).
const isConnecting = name => lineType(name) === 'LINK' || CONNECTING_NAME.test(name);

// `scope` lists line names, and 城际 for every line named …城际. A section is covered when one of its lines is named
// (names, so a whole line covers its sections). Connecting lines (isConnecting) the scope does not name follow the
// lines they join: one is covered when the nearest sections on other lines before and after it are, or the one of
// them a leg has when it starts or ends on the connecting line. 未收录线路 cannot be checked and passes, with 城际
// only for C and S trains, as does a connecting line with no other line beside it. Returns the sections no entry
// covers.
export function outsideSections(code, sections, scope) {
  const intercity = scope.includes('城际'), wanted = scope.filter(item => item !== '城际');
  const unknownPasses = !intercity || 'CS'.includes(code[0]);
  const named = line => wanted.some(item => names(item, line)) || (intercity && line.includes('城际'));
  const covered = line => named(line) || (line === UNLISTED && unknownPasses);
  const connectingLine = line => !named(line) && isConnecting(line);
  const own = sections.map(section => section.lines.some(covered));
  const connecting = sections.map(({lines}) => lines.every(connectingLine));
  const beside = (index, step) => {
    for (let at = index + step; at >= 0 && at < sections.length; at += step) if (!connecting[at]) return own[at];
    return null;
  };
  return sections.filter((section, index) => {
    if (!connecting[index]) return !own[index];
    const sides = [beside(index, -1), beside(index, 1)].filter(side => side !== null);
    return sides.length ? sides.includes(false) : !unknownPasses;
  });
}

// Whether a section runs on one of the lines named in `scope`.
export const onNamedLine = (section, scope) => section.lines.some(line => scope.some(wanted => names(wanted, line)));
