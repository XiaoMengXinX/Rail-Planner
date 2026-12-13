// Builds data/geogv-tile-lines.json: line-to-station links that the map draws but its station API leaves out, such
// as 琶莲城际线 through 化龙南 and 深井. Every pair of consecutive timetable stops that shares no line in
// data/geogv.json is checked against the named tracks of the map's vector tiles. A link is kept only when one line
// passes both stations and the distance along its track agrees with the timetable mileage; other findings are
// listed as candidates and not used. Run after scripts/crawl-geogv.mjs, whose cache supplies station positions.
import fs from 'node:fs/promises';
import path from 'node:path';
import {CACHE_DIR, mapLimited} from '../cache.mjs';
import {readTimetable} from '../timetable.mjs';
import {decode} from './geogv-response.mjs';
import {openTiles, request, tileKilometres, tilePosition, tileRectangle} from './geogv-tiles.mjs';

const OUTPUT = new URL('../data/geogv-tile-lines.json', import.meta.url);
const ZOOM = 9;
const WIDTH = 6;
// In detail-zoom tile units (about 1.1 km at these latitudes).
const STATION_RADIUS = 0.13;
const SNAP_RADIUS = 0.05;
const MARGIN = 1;
// A longer stop pair is an express crossing several lines, which tells nothing of one line's stations.
const MAX_TILES = 9;
// Lines found at ZOOM are measured again at the finest zoom that covers the pair with this many tiles: ZOOM draws
// 长沙西城际线 from 麓谷 to 开福寺 with four points, which adds a kilometre or two to its short stop pairs.
const MEASURE_TILES = 4;
const kmAgrees = (track, timetable) => Math.abs(track - timetable) <= Math.max(1.5, timetable * 0.08);
// Conventional passenger codes. K and T are left out: from 2026-12-28 they name EMU classes.
const CONVENTIONAL = /^([ZNVY]|\d)/;

const geogv = JSON.parse(await fs.readFile(new URL('../data/geogv.json', import.meta.url), 'utf8'));
const catalogByName = new Map(Object.entries(geogv.lines).map(([eid, line]) => [line.name, eid]));
const poiLines = name => new Set((geogv.stations[name]?.lines ?? []).map(({eid}) => geogv.lines[eid]?.name).filter(Boolean));

// Positions from the station crawler's cached answers; stations it never fetched are looked up once.
const crawled = new Map();
for (const line of (await fs.readFile(path.join(CACHE_DIR, 'geogv-crawl.jsonl'), 'utf8').catch(() => '')).split('\n')) {
  if (line) crawled.set(...JSON.parse(line));
}
const {tileSource, detailZoom, readTile, stats} = await openTiles();
async function position(name) {
  const kid = geogv.stations[name]?.kid;
  if (!kid) return null;
  const key = `poi/${kid}?locale=zhcn`;
  let poi = crawled.get(key);
  if (poi === undefined) {
    const response = await request(`https://cnrail.geogv.org/api/${key}`);
    poi = response.status === 404 ? null : decode(await response.json());
    crawled.set(key, poi);
  }
  const coordinates = poi?.geom?.coordinates;
  return coordinates ? tilePosition(coordinates[0], coordinates[1], detailZoom) : null;
}

// Pairs of consecutive stops that no line of geogv.json covers, with the trains and mileage that show them.
const timetable = await readTimetable();
const pairs = new Map();
for (const train of timetable.trains) {
  if (train.d === false) continue;
  for (let index = 1; index < train.s.length; index++) {
    const [from, to] = [train.s[index - 1], train.s[index]].map(stop => timetable.stations[stop[0]][0]);
    const km = train.s[index][3] - train.s[index - 1][3];
    if (km <= 0 || from === to || !geogv.stations[from] || !geogv.stations[to]) continue;
    const shared = poiLines(to);
    if ([...poiLines(from)].some(line => shared.has(line))) continue;
    const key = [from, to].sort().join('|');
    const pair = pairs.get(key) ?? {from, to, km, trains: []};
    if (pair.trains.length < 3 && !pair.trains.includes(train.c[0])) pair.trains.push(train.c[0]);
    pairs.set(key, pair);
  }
}

// Named tracks per tile in detail-zoom units. "广惠城际线 狮子洋隧道" is a stretch of 广惠城际线.
const tracks = new Map();
function tileTracks(zoom, tile) {
  const key = `${zoom}/${tile}`;
  if (!tracks.has(key)) {
    tracks.set(key, (async () => {
      const [x, y] = tile.split('/').map(Number);
      const layer = (await readTile(zoom, x, y)).rail;
      const factor = 2 ** (detailZoom - zoom);
      const byLine = new Map();
      for (let index = 0; index < (layer?.length ?? 0); index++) {
        const feature = layer.feature(index);
        const {type, 'name:zh': fullName} = feature.properties;
        const name = fullName?.split(' ')[0];
        if (!name?.endsWith('线') || name.endsWith('联络线') || !type || type.endsWith('_CON')) continue;
        const entry = byLine.get(name) ?? {types: new Set(), paths: []};
        entry.types.add(type.replace(/2$/, ''));
        for (const points of feature.loadGeometry()) {
          entry.paths.push(points.map(point => [(x + point.x / feature.extent) * factor, (y + point.y / feature.extent) * factor]));
        }
        byLine.set(name, entry);
      }
      return byLine;
    })());
  }
  return tracks.get(key);
}

const tilesAround = (ends, zoom, margin = MARGIN) => {
  const factor = 2 ** (detailZoom - zoom);
  return tileRectangle(
    [(Math.min(ends[0][0], ends[1][0]) - margin) / factor, (Math.min(ends[0][1], ends[1][1]) - margin) / factor],
    [(Math.max(ends[0][0], ends[1][0]) + margin) / factor, (Math.max(ends[0][1], ends[1][1]) + margin) / factor]);
};
// Track between two stations can bend well outside the box they span: 南凭高速线 runs 3 km north of both 宁明东
// and 龙州, 30 km apart.
const measuringMargin = ends => Math.max(MARGIN, Math.hypot(ends[0][0] - ends[1][0], ends[0][1] - ends[1][1]) / 4);

// Along-track distance between the stations on every line, of those named in `only`, that passes both.
async function measure(ends, zoom, only) {
  const lines = new Map();
  for (const byLine of await Promise.all(tilesAround(ends, zoom, measuringMargin(ends)).map(tile => tileTracks(zoom, tile)))) {
    for (const [name, {types, paths}] of byLine) {
      if (only && !only.has(name)) continue;
      const entry = lines.get(name) ?? {types: new Set(), paths: []};
      for (const type of types) entry.types.add(type);
      entry.paths.push(...paths);
      lines.set(name, entry);
    }
  }
  const measured = [];
  for (const [line, {types, paths}] of lines) {
    const trackKm = trackKilometres(paths, ...ends);
    if (trackKm !== null) measured.push({line, types: [...types].sort(), trackKm: Math.round(trackKm * 10) / 10});
  }
  return measured;
}

function nearestOnPaths(point, paths) {
  let best = {distance: Infinity};
  for (const [pathIndex, points] of paths.entries()) {
    for (let index = 1; index < points.length; index++) {
      const [start, end] = [points[index - 1], points[index]];
      const dx = end[0] - start[0], dy = end[1] - start[1];
      const fraction = Math.max(0, Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / (dx * dx + dy * dy || 1)));
      const at = [start[0] + fraction * dx, start[1] + fraction * dy];
      const distance = Math.hypot(point[0] - at[0], point[1] - at[1]);
      if (distance < best.distance) best = {distance, pathIndex, index, at};
    }
  }
  return best;
}

// Shortest distance along the line between two stations, in km; null when its tracks do not join them.
function trackKilometres(paths, from, to) {
  const ends = [from, to].map(point => nearestOnPaths(point, paths));
  if (ends.some(end => end.distance > STATION_RADIUS)) return null;
  const nodes = [], edges = [], grid = new Map();
  const node = point => {
    nodes.push(point);
    edges.push([]);
    const id = nodes.length - 1;
    const cell = point.map(value => Math.floor(value / SNAP_RADIUS));
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const other of grid.get(`${cell[0] + dx}/${cell[1] + dy}`) ?? []) {
        const gap = Math.hypot(point[0] - nodes[other][0], point[1] - nodes[other][1]);
        if (gap <= SNAP_RADIUS) link(id, other, gap);
      }
    }
    const key = cell.join('/');
    grid.set(key, [...(grid.get(key) ?? []), id]);
    return id;
  };
  const link = (a, b, length) => {
    const km = length * tileKilometres((nodes[a][1] + nodes[b][1]) / 2, detailZoom);
    edges[a].push([b, km]);
    edges[b].push([a, km]);
  };
  const ids = paths.map(points => points.map(node));
  for (const [pathIndex, points] of paths.entries()) {
    for (let index = 1; index < points.length; index++) {
      link(ids[pathIndex][index - 1], ids[pathIndex][index], Math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]));
    }
  }
  const [source, target] = ends.map(({pathIndex, index, at}) => {
    const id = node(at);
    for (const vertex of [index - 1, index]) {
      const point = paths[pathIndex][vertex];
      link(id, ids[pathIndex][vertex], Math.hypot(at[0] - point[0], at[1] - point[1]));
    }
    return id;
  });
  const distance = new Float64Array(nodes.length).fill(Infinity);
  const done = new Uint8Array(nodes.length);
  distance[source] = 0;
  for (;;) {
    let current = -1;
    for (let id = 0; id < nodes.length; id++) if (!done[id] && distance[id] < Infinity && (current < 0 || distance[id] < distance[current])) current = id;
    if (current < 0) return null;
    if (current === target) return distance[target];
    done[current] = 1;
    for (const [next, km] of edges[current]) distance[next] = Math.min(distance[next], distance[current] + km);
  }
}

const coverage = {gapPairs: pairs.size, unlocated: 0, crossLine: 0, checked: 0, noTrack: 0};
const confirmed = [], candidates = [];
const positions = new Map();
await mapLimited([...pairs.values()], WIDTH, async pair => {
  const ends = await Promise.all([pair.from, pair.to].map(async name => {
    if (!positions.has(name)) positions.set(name, await position(name));
    return positions.get(name);
  }));
  if (ends.some(point => !point)) return void coverage.unlocated++;
  if (tilesAround(ends, ZOOM).length > MAX_TILES) return void coverage.crossLine++;
  coverage.checked++;
  const found = await measure(ends, ZOOM);
  if (!found.length) return void coverage.noTrack++;
  let zoom = detailZoom;
  while (zoom > ZOOM && tilesAround(ends, zoom, measuringMargin(ends)).length > MEASURE_TILES) zoom--;
  const measured = zoom > ZOOM ? await measure(ends, zoom, new Set(found.map(({line}) => line))) : found;
  const agreeing = measured.filter(({trackKm}) => kmAgrees(trackKm, pair.km));
  // The map colours lines by kind (types HSR 高速铁路, RR 快速铁路和城际铁路, R 普通铁路). Conventional trains do
  // not run on high-speed lines; where parallel lines both fit, EMUs run on the faster one (广清城际线 beside
  // 京广线 at 白云湖).
  const conventional = pair.trains.every(code => CONVENTIONAL.test(code));
  const fast = ({types}) => types.some(type => type === 'HSR' || type === 'RR');
  const fitting = conventional ? agreeing.filter(({types}) => types.some(type => type !== 'HSR'))
    : agreeing.length > 1 && agreeing.some(fast) ? agreeing.filter(fast) : agreeing;
  const evidence = {...pair, zoom, measured};
  if (fitting.length === 1) {
    confirmed.push({...evidence, line: fitting[0].line, types: fitting[0].types, trackKm: fitting[0].trackKm});
  } else if ([pair.from, pair.to].some(station => !poiLines(station).size)) {
    candidates.push({...evidence, reason: agreeing.length && !fitting.length ? '普速列车不会走高速铁路'
      : fitting.length ? '多条线路的轨道距离都与里程相符' : '轨道距离与时刻表里程不符'});
  }
});

// The catalog lists some lines by section ("渝厦高速线渝常段") where the tiles name the whole line; a pair that
// already touches one such section continues on it.
for (const pair of confirmed) {
  if (catalogByName.has(pair.line)) continue;
  const sections = new Set([pair.from, pair.to].flatMap(station => [...poiLines(station)])
    .filter(line => line.startsWith(pair.line) || line.startsWith(pair.line.replace(/线$/, ''))));
  if (sections.size === 1) pair.line = [...sections][0];
}

// Station links per line, and the station order of lines the catalog lacks, measured along their tracks. Only
// stations the station API gives no line are filled in, together with the other end of their stop pair, which is
// where the line joins the network (琶莲城际线 at 广州莲花山, 广清城际线 at 广州白云). Between two stations
// that already have lines the train may change lines between the stops (大同南 to 应县西 runs 张大客专 to 怀仁东,
// then 大西高速), which the track and mileage cannot tell apart.
const filling = confirmed.filter(pair => [pair.from, pair.to].some(station => !poiLines(station).size));
const links = new Map();
for (const pair of filling) {
  for (const station of [pair.from, pair.to]) {
    if (poiLines(station).has(pair.line)) continue;
    const key = `${pair.line}|${station}`;
    const link = links.get(key) ?? {line: pair.line, station, kid: geogv.stations[station].kid, evidence: []};
    link.evidence.push({trains: pair.trains, from: pair.from, to: pair.to, km: pair.km, trackKm: pair.trackKm});
    links.set(key, link);
  }
}
const newLines = new Map();
for (const pair of filling.filter(({line}) => !catalogByName.has(line))) {
  const entry = newLines.get(pair.line) ?? {name: pair.line, mapTypes: new Set(), pairs: []};
  for (const type of pair.types) entry.mapTypes.add(type);
  entry.pairs.push(pair);
  newLines.set(pair.line, entry);
}
// Orders stations into runs along the track. Pairs an express spans over an intermediate station (莲花山 to 琶洲
// past 化龙南 and 深井) are dropped first, so the remaining pairs chain neighbours; each connected run is ordered
// from one end. Runs that still branch are left out, as their order is not determined.
function stationRuns(pairs) {
  const names = [...new Set(pairs.flatMap(({from, to}) => [from, to]))];
  // Shortest distance from `from` to `to` over the other pairs, through at least one intermediate station.
  const around = skipped => {
    const distance = new Map([[skipped.from, 0]]), open = [skipped.from];
    while (open.length) {
      open.sort((a, b) => distance.get(b) - distance.get(a));
      const current = open.pop();
      for (const pair of pairs) {
        if (pair === skipped || (pair.from !== current && pair.to !== current)) continue;
        const other = pair.from === current ? pair.to : pair.from;
        const total = distance.get(current) + pair.trackKm;
        if (total < (distance.get(other) ?? Infinity)) {
          distance.set(other, total);
          open.push(other);
        }
      }
    }
    return distance.get(skipped.to);
  };
  const adjacent = pairs.filter(pair => !(Math.abs((around(pair) ?? Infinity) - pair.trackKm) <= 2));
  const next = new Map(names.map(name => [name, []]));
  for (const {from, to, trackKm} of adjacent) {
    next.get(from).push([to, trackKm]);
    next.get(to).push([from, trackKm]);
  }
  const runs = [], placed = new Set();
  for (const start of names.filter(name => next.get(name).length === 1).sort(sortText)) {
    if (placed.has(start)) continue;
    const run = [[start, 0]];
    placed.add(start);
    for (;;) {
      const [current, distance] = run.at(-1);
      const onward = next.get(current).filter(([name]) => !placed.has(name));
      if (onward.length !== 1) break;
      const [following, step] = onward[0];
      placed.add(following);
      run.push([following, Math.round((distance + step) * 10) / 10]);
    }
    if (run.length > 1) runs.push(run.map(([name, distance]) => [name, distance, geogv.stations[name].kid]));
  }
  return runs;
}

const sortText = (a, b) => a.localeCompare(b, 'zh');
const output = {
  source: tileSource, zoom: ZOOM, timetableVersion: timetable.version,
  rules: {stationRadiusKm: Math.round(STATION_RADIUS * tileKilometres(14000, detailZoom) * 1000) / 1000,
    mileage: '|轨道距离 − 时刻表里程| ≤ max(1.5 km, 8%)', conventional: '证据车次全为普速（Z、N、V、Y 或纯数字）时不确认仅为高速铁路的线路',
    parallel: '动车组区段有多条线路相符时，取高速铁路或城际铁路', maxTiles: MAX_TILES, measureTiles: MEASURE_TILES},
  coverage: {...coverage, confirmed: confirmed.length, candidates: candidates.length,
    tiles: tracks.size, tileDownloads: stats.downloads},
  lines: [...newLines.values()].sort((a, b) => sortText(a.name, b.name)).map(({name, mapTypes, pairs}) => ({
    name, mapTypes: [...mapTypes].sort(), runs: stationRuns(pairs)})),
  links: [...links.values()].sort((a, b) => sortText(a.line, b.line) || sortText(a.station, b.station))
    .map(link => ({...link, catalog: catalogByName.has(link.line)})),
  candidates: candidates.sort((a, b) => sortText(a.from, b.from) || sortText(a.to, b.to)),
};
const temporary = new URL(`./.geogv-tile-lines-${process.pid}.json`, OUTPUT);
await fs.writeFile(temporary, JSON.stringify(output, null, 2) + '\n');
await fs.rename(temporary, OUTPUT);
console.log(`${pairs.size} 个无共同线路的相邻停站区段，核查 ${coverage.checked} 个，确认 ${confirmed.length} 个，`
  + `候选 ${candidates.length} 个；新增线路 ${output.lines.length} 条，车站关联 ${output.links.length} 条。`
  + `读取 ${tracks.size} 个瓦片，下载 ${stats.downloads} 个`);
