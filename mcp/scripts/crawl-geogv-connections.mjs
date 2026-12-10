import fs from 'node:fs/promises';
import {mapLimited} from '../cache.mjs';
import {decode} from './geogv-response.mjs';
import {openTiles, request, tilePosition, tileRectangle} from './geogv-tiles.mjs';

const SITE = 'https://cnrail.geogv.org';
const OUTPUT = new URL('../data/geogv-connections.json', import.meta.url);
const DISCOVERY_ZOOM = 9;
const SEED_ZOOM = 5;
const WIDTH = 6;
const args = process.argv.slice(2);
if (args.length % 2) throw new Error('请为每个扫描区域提供两个对角车站');
const areas = Array.from({length: args.length / 2}, (_, index) => args.slice(index * 2, index * 2 + 2));

const {lines} = JSON.parse(await fs.readFile(new URL('../data/geogv.json', import.meta.url), 'utf8'));
const catalog = new Map(Object.values(lines).map(line => [line.name, line]));
const stations = [...catalog.values()].flatMap(line => line.stations);
const stationLines = new Map();
for (const {name, stations} of catalog.values()) {
  for (const [, , kid] of stations) {
    if (!kid) continue;
    const names = stationLines.get(kid) ?? new Set();
    names.add(name);
    stationLines.set(kid, names);
  }
}
const mapPoints = new Map();
const locations = new Map();
const discovered = new Set();
const matchesByName = new Map();
const coarseByName = new Map();
const anonymousTracks = [];
const isConnector = name => name.endsWith('联络线');

const {tileSource, tileJSON, detailZoom, readTile, stats} = await openTiles();
const discoveryZoom = Math.min(DISCOVERY_ZOOM, detailZoom);

function location(kid) {
  if (!locations.has(kid)) {
    locations.set(kid, request(`${SITE}/api/poi/${kid}?locale=zhcn`).then(async response => {
      if (response.status === 404) return null;
      const coordinates = decode(await response.json())?.geom?.coordinates;
      return coordinates ? tilePosition(coordinates[0], coordinates[1], detailZoom) : null;
    }));
  }
  return locations.get(kid);
}

function readPoints(layers, x, y, zoom, junctionTiles) {
  const factor = 2 ** (detailZoom - zoom);
  let mainland = false;
  for (const layer of [layers.railpoi0, layers.railpoi1].filter(Boolean)) {
    for (let index = 0; index < layer.length; index++) {
      const feature = layer.feature(index);
      const kid = feature.properties.kid;
      if (!stationLines.has(kid)) continue;
      const [[point]] = feature.loadGeometry();
      if (!point) continue;
      mainland = true;
      const position = [(x + point.x / feature.extent) * factor, (y + point.y / feature.extent) * factor];
      if ((mapPoints.get(kid)?.zoom ?? -1) < zoom) mapPoints.set(kid, {zoom, point: position});
      if (junctionTiles && stationLines.get(kid).size > 1) {
        const uncertainty = factor / feature.extent;
        for (const tile of tileRectangle(position.map(value => value - uncertainty), position.map(value => value + uncertainty))) {
          junctionTiles.add(tile);
        }
      }
    }
  }
  return mainland;
}

function namedRail(layer) {
  const tracks = [];
  for (let index = 0; index < (layer?.length ?? 0); index++) {
    const feature = layer.feature(index);
    const {type, 'name:zh': name} = feature.properties;
    if (name && type && !type.endsWith('_CON') && (catalog.has(name) || isConnector(name))) {
      tracks.push({name, type, feature});
    }
  }
  return tracks;
}

function trackGeometry(tracks) {
  const mainlines = new Map(), connectors = new Map();
  for (const {name, type, feature} of tracks) {
    const brunnel = feature.properties.brunnel ?? '';
    const graph = isConnector(name) ? connectors.get(name) ?? new Map() : null;
    const segments = catalog.has(name) ? mainlines.get(name) ?? [] : null;
    if (graph) connectors.set(name, graph);
    if (segments) mainlines.set(name, segments);
    for (const track of feature.loadGeometry()) {
      for (let index = 1; index < track.length; index++) {
        const start = track[index - 1], end = track[index];
        if (start.x === end.x && start.y === end.y) continue;
        segments?.push({start, end, brunnel});
        if (graph) {
          const first = vertex(graph, start), last = vertex(graph, end);
          const edge = {brunnel, type: type.replace(/2$/, ''), extent: feature.extent};
          first.neighbors.set(last, edge);
          last.neighbors.set(first, edge);
        }
      }
    }
  }
  return {mainlines, connectors};
}

function vertex(graph, point) {
  const key = `${point.x}/${point.y}`;
  if (!graph.has(key)) graph.set(key, {point, neighbors: new Map()});
  return graph.get(key);
}

const vector = (from, to) => [to.x - from.x, to.y - from.y];
const length = ([dx, dy]) => Math.hypot(dx, dy);
const cosine = (first, last) => (first[0] * last[0] + first[1] * last[1]) / (length(first) * length(last));
const TURN_COSINE = Math.cos(18 * Math.PI / 180);
const LEVEL_COSINE = Math.cos(6 * Math.PI / 180);

function outwardFrom(endpoint, neighbor) {
  let previous = endpoint, current = neighbor;
  let remaining = 60;
  for (;;) {
    const step = vector(previous.point, current.point);
    const size = length(step);
    if (size >= remaining) {
      const back = vector(previous.point, endpoint.point);
      return back.map((value, index) => value - step[index] * remaining / size);
    }
    if (current.neighbors.size !== 2) return vector(current.point, endpoint.point);
    remaining -= size;
    const following = [...current.neighbors.keys()].find(node => node !== previous);
    previous = current;
    current = following;
  }
}

function terminalEnds(connectors, coarse = false) {
  const ends = [];
  for (const [name, graph] of connectors) {
    const terminals = [];
    for (const node of graph.values()) {
      const {point, neighbors} = node;
      const [first, second] = neighbors.keys();
      const folded = neighbors.size === 2
        && cosine(vector(point, first.point), vector(point, second.point)) >= (coarse ? Math.SQRT1_2 : TURN_COSINE);
      if (neighbors.size !== 1 && !folded && !(coarse && graph.size <= 3)) continue;
      const edge = neighbors.get(first);
      if (!coarse && folded && edge.brunnel !== neighbors.get(second).brunnel) continue;
      terminals.push({name, point, ...edge, outward: coarse ? null : outwardFrom(node, first)});
    }
    for (const endpoint of terminals) {
      const {point, extent, outward} = endpoint;
      if (point.x < 0 || point.y < 0 || point.x >= extent || point.y >= extent) continue;
      if (!coarse && terminals.some(other => {
        if (other === endpoint) return false;
        const gap = vector(point, other.point);
        return length(gap) <= 20 && cosine(gap, outward) > 0.8 && cosine(gap, other.outward) < -0.8;
      })) continue;
      ends.push(endpoint);
    }
  }
  return ends;
}

function pointToSegment({x, y}, start, end) {
  const dx = end.x - start.x, dy = end.y - start.y;
  const fraction = Math.max(0, Math.min(1, ((x - start.x) * dx + (y - start.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - start.x - fraction * dx, y - start.y - fraction * dy);
}

function candidates(endpoint, mainlines, tolerance, checkDirection, allowLevelGap = false) {
  const matches = [];
  for (const [name, segments] of mainlines) {
    if (name === endpoint.name) continue;
    let nearest = Infinity, soft = Infinity;
    for (const {start, end, brunnel} of segments) {
      const {x, y} = endpoint.point;
      if (x < Math.min(start.x, end.x) - tolerance || x > Math.max(start.x, end.x) + tolerance
        || y < Math.min(start.y, end.y) - tolerance || y > Math.max(start.y, end.y) + tolerance) continue;
      const alignment = checkDirection ? Math.abs(cosine(endpoint.outward, vector(start, end))) : 1;
      if (!(alignment >= TURN_COSINE)) continue;
      const gap = pointToSegment(endpoint.point, start, end);
      if (!checkDirection || brunnel === endpoint.brunnel) nearest = Math.min(nearest, gap);
      else if (allowLevelGap && (!brunnel || !endpoint.brunnel) && alignment >= LEVEL_COSINE) soft = Math.min(soft, gap);
    }
    if (nearest <= tolerance) matches.push({line: name, distance: nearest, levelGap: false});
    else if (soft <= Math.SQRT2) matches.push({line: name, distance: soft, levelGap: true});
  }
  return matches;
}

function rememberComponents(connectors, x, y, zoom) {
  const factor = 2 ** (detailZoom - zoom);
  for (const [name, graph] of connectors) {
    const seen = new Set(), visited = new Set(), components = coarseByName.get(name) ?? [];
    for (const node of graph.values()) {
      if (seen.has(node)) continue;
      const nodes = [node], edges = [];
      seen.add(node);
      for (const current of nodes) {
        for (const [next, {extent}] of current.neighbors) {
          if (!visited.has(next)) edges.push([current.point, next.point, extent]);
          if (seen.has(next)) continue;
          seen.add(next);
          nodes.push(next);
        }
        visited.add(current);
      }
      components.push({x, y, factor, edges});
    }
    coarseByName.set(name, components);
  }
}

async function discoverTiles() {
  const [west, south, east, north] = tileJSON.bounds;
  const seedZoom = Math.min(SEED_ZOOM, discoveryZoom);
  let tiles = tileRectangle(tilePosition(west, north, seedZoom), tilePosition(east, south, seedZoom));
  const detail = new Set();
  const discovery = [];
  for (let zoom = seedZoom; zoom <= discoveryZoom; zoom++) {
    const children = new Set();
    await mapLimited(tiles, WIDTH, async tile => {
      const [x, y] = tile.split('/').map(Number);
      const layers = await readTile(zoom, x, y);
      const hasStation = readPoints(layers, x, y, zoom, zoom === discoveryZoom ? detail : undefined);
      const tracks = namedRail(layers.rail);
      if (!hasStation && !tracks.some(({name}) => catalog.has(name))) return;
      if (zoom < discoveryZoom) {
        for (const offsetX of [0, 1]) for (const offsetY of [0, 1]) children.add(`${2 * x + offsetX}/${2 * y + offsetY}`);
        return;
      }
      const connectors = tracks.filter(({name}) => isConnector(name));
      if (!connectors.length) return;
      for (const {name} of connectors) discovered.add(name);
      const factor = 2 ** (detailZoom - zoom);
      const {mainlines, connectors: geometry} = trackGeometry(tracks);
      rememberComponents(geometry, x, y, zoom);
      for (const endpoint of terminalEnds(geometry, true)) {
        if (!candidates(endpoint, mainlines, 4, false).length) continue;
        const {point, extent} = endpoint;
        const center = [(x + point.x / extent) * factor, (y + point.y / extent) * factor];
        const margin = 4 / extent * factor;
        for (const tile of tileRectangle(center.map(value => value - margin), center.map(value => value + margin))) detail.add(tile);
      }
    });
    discovery.push({zoom, tiles: tiles.length});
    console.log(`z${zoom} 已扫描 ${tiles.length} 个瓦片，发现 ${discovered.size} 个联络线名称`);
    tiles = [...children];
  }
  return {tiles: detail, discovery};
}

async function regionalTiles() {
  const tiles = new Set();
  for (const area of areas) {
    const ends = await Promise.all(area.map(async name => {
      const kids = new Set(stations.filter(([station, , kid]) => station === name && kid).map(([, , kid]) => kid));
      const point = kids.size === 1 ? await location([...kids][0]) : null;
      if (!point) throw new Error(`无法唯一定位地图上的车站“${name}”`);
      return point;
    }));
    for (const tile of tileRectangle(...ends)) tiles.add(tile);
  }
  const factor = 2 ** (detailZoom - discoveryZoom);
  const parents = new Set([...tiles].map(tile => tile.split('/').map(value => Math.floor(Number(value) / factor)).join('/')));
  await mapLimited([...parents], WIDTH, async tile => {
    const [x, y] = tile.split('/').map(Number);
    const layers = await readTile(discoveryZoom, x, y);
    readPoints(layers, x, y, discoveryZoom);
    rememberComponents(trackGeometry(namedRail(layers.rail)).connectors, x, y, discoveryZoom);
  });
  return {tiles, discovery: []};
}

function compareMatches(first, second) {
  return Number(first.levelGap) - Number(second.levelGap) || first.distance - second.distance
    || first.at[0] - second.at[0] || first.at[1] - second.at[1]
    || first.outward[0] - second.outward[0] || first.outward[1] - second.outward[1];
}

function endpointMatch(endpoint, contact, x, y) {
  const {point, outward, extent, type} = endpoint;
  return {...contact, type, at: [x + point.x / extent, y + point.y / extent], outward, extent};
}

function collectAnonymous(layer, mainlines, x, y) {
  for (let index = 0; index < (layer?.length ?? 0); index++) {
    const feature = layer.feature(index);
    const {type, brunnel = ''} = feature.properties;
    if (!/^(MINOR|HSR2?|RR2?|R2?|F2?)$/.test(type) || Object.keys(feature.properties).some(key => key.startsWith('name'))) continue;
    const {extent} = feature;
    for (const track of feature.loadGeometry()) {
      if (track.length < 2) continue;
      const ends = [[track[0], track[1]], [track.at(-1), track.at(-2)]];
      const matches = ends.map(([point, next]) => {
        if (point.x < 0 || point.y < 0 || point.x >= extent || point.y >= extent) return null;
        const endpoint = {point, outward: vector(next, point), brunnel, extent, type};
        const contacts = candidates(endpoint, mainlines, 2, true);
        return contacts.length === 1 ? endpointMatch(endpoint, contacts[0], x, y) : null;
      });
      if (matches.every(Boolean) && matches[0].line !== matches[1].line) {
        anonymousTracks.push({matches, track: track.map(point => [x + point.x / extent, y + point.y / extent])});
      }
    }
  }
}

async function scanDetail(tiles) {
  await mapLimited([...tiles], WIDTH, async tile => {
    const [x, y] = tile.split('/').map(Number);
    const layers = await readTile(detailZoom, x, y);
    readPoints(layers, x, y, detailZoom);
    const tracks = namedRail(layers.rail);
    const {mainlines, connectors} = trackGeometry(tracks);
    if (mainlines.size > 1) collectAnonymous(layers.rail, mainlines, x, y);
    for (const name of connectors.keys()) discovered.add(name);
    for (const endpoint of terminalEnds(connectors)) {
      const {name} = endpoint;
      const contacts = candidates(endpoint, mainlines, 2, true, true);
      if (contacts.length !== 1) continue;
      const [{line}] = contacts;
      const matches = matchesByName.get(name) ?? new Map();
      const lineMatches = matches.get(line) ?? [];
      lineMatches.push(endpointMatch(endpoint, contacts[0], x, y));
      matches.set(line, lineMatches);
      matchesByName.set(name, matches);
    }
  });
}

const projection = (point, origin, direction) => (point[0] - origin[0]) * direction[0] + (point[1] - origin[1]) * direction[1];
const distance = (first, last) => Math.hypot(first[0] - last[0], first[1] - last[1]);

async function anchor(line, connection, {at, outward}) {
  const stops = catalog.get(line).stations;
  const shared = new Set((catalog.get(connection)?.stations ?? []).map(([, , kid]) => kid).filter(Boolean));
  const known = stops.map(([, , kid], index) => ({index, point: mapPoints.get(kid)?.point}))
    .filter(item => item.point)
    .sort((a, b) => distance(a.point, at) - distance(b.point, at));
  const indexes = new Set(known.slice(0, 2).flatMap(({index}) => [index - 1, index, index + 1]));
  for (const [index, [, , kid]] of stops.entries()) if (shared.has(kid)) indexes.add(index);
  const options = await Promise.all([...indexes].filter(index => stops[index]?.[2]).map(async index => {
    const [station, , kid] = stops[index];
    return {station, index, declared: shared.has(kid), point: mapPoints.get(kid)?.point ?? await location(kid)};
  }));
  const approach = options.filter(item => item.point && (item.declared || projection(item.point, at, outward) > 0))
    .sort((a, b) => Number(b.declared) - Number(a.declared) || distance(a.point, at) - distance(b.point, at))[0];
  if (!approach) return null;
  const neighbors = [stops[approach.index - 1], stops[approach.index + 1]].filter(Boolean);
  if (approach.declared && neighbors.length === 1) return {line, station: approach.station, towards: neighbors[0][0]};
  const direction = approach.declared ? outward : approach.point.map((value, index) => value - at[index]);
  const sides = await Promise.all(neighbors.filter(stop => stop[2])
    .map(async ([name, , kid]) => [name, mapPoints.get(kid)?.point ?? await location(kid)]));
  const forward = sides.filter(([, point]) => point && projection(point, approach.point, direction) > 0);
  return forward.length === 1 ? {line, station: approach.station, towards: forward[0][0]} : null;
}

function commonApproach(line, resolved) {
  if (resolved.length < 2) return resolved[0];
  const stops = catalog.get(line).stations;
  const positions = resolved.map(approach => {
    const index = stops.findIndex(([name]) => name === approach.station);
    const next = stops.findIndex(([name]) => name === approach.towards);
    return {approach, index, direction: Math.sign(next - index)};
  });
  const {direction} = positions[0];
  if (positions.some(position => position.direction !== direction)) return null;
  return positions.reduce((furthest, current) => (current.index - furthest.index) * direction > 0 ? current : furthest).approach;
}

function matchComponent({x, y, factor, edges}, {at}) {
  return edges.some(([start, end, extent]) => pointToSegment({
    x: (at[0] / factor - x) * extent, y: (at[1] / factor - y) * extent,
  }, start, end) <= 4);
}

function branches(name, entries) {
  const approach = sides => sides.map(([line, points]) => commonApproach(line, points.map(({anchor}) => anchor).filter(Boolean)));
  const primary = approach(entries);
  if (primary.every(Boolean)) return [{anchors: primary, contacts: entries.map(([, [point]]) => point.at)}];
  const variants = new Map();
  for (const component of coarseByName.get(name) ?? []) {
    const sides = entries.map(([line, points]) => [line, points.filter(point => matchComponent(component, point))]);
    if (sides.some(([, points]) => !points.length)) continue;
    const resolved = approach(sides);
    if (resolved.some((anchor, index) => !anchor && sides[index][1].some(point => point.anchor))) continue;
    const anchors = resolved.map((anchor, index) => anchor ?? {line: sides[index][0]});
    variants.set(JSON.stringify(anchors), {anchors, contacts: sides.map(([, [point]]) => point.at)});
  }
  const found = [...variants.values()].sort((first, last) =>
    last.anchors.filter(anchor => anchor.station).length - first.anchors.filter(anchor => anchor.station).length
    || JSON.stringify(first.anchors).localeCompare(JSON.stringify(last.anchors)));
  return found[0]?.anchors.every(anchor => anchor.station) ? found : [];
}

const {tiles, discovery} = await (areas.length ? regionalTiles() : discoverTiles());
await scanDetail(tiles);
console.log(`z${detailZoom} 已复核 ${tiles.size} 个接轨候选瓦片`);

const connections = [];
for (const [name, matches] of [...matchesByName].sort(([a], [b]) => a.localeCompare(b))) {
  const entries = [...matches].sort(([a], [b]) => a.localeCompare(b))
    .map(([line, points]) => {
      const strict = points.filter(point => !point.levelGap);
      const gaps = points.filter(point => point.levelGap);
      const paired = gaps.some((point, index) => gaps.slice(index + 1).some(other =>
        distance(point.at, other.at) > 2 / point.extent && cosine(point.outward, other.outward) >= TURN_COSINE));
      return [line, (paired ? points : strict).sort(compareMatches)];
    }).filter(([, points]) => points.length);
  if (entries.length !== 2) continue;
  const [[, [first]], [, [last]]] = entries;
  if (distance(first.at, last.at) <= 2 / first.extent) continue;
  const resolved = await Promise.all(entries.map(async ([line, points]) => [line, await Promise.all(points.map(async point =>
    ({...point, anchor: await anchor(line, name, point)})))]));
  const variants = branches(name, resolved);
  if (variants.length) {
    const [primary] = variants;
    connections.push({name, mapType: first.type, ...primary, ...(variants.length > 1 && {variants})});
  }
}
const anonymous = [];
for (const {matches, track} of anonymousTracks.sort((first, last) => compareMatches(first.matches[0], last.matches[0]))) {
  const anchors = await Promise.all(matches.map(async match => await anchor(match.line, null, match) ?? {line: match.line}));
  anonymous.push({anchors, track});
}
const recognized = new Set(connections.map(({name}) => name));
const unresolved = [...discovered].filter(name => !recognized.has(name)).sort((a, b) => a.localeCompare(b));
const routePoints = Object.fromEntries([...mapPoints].sort(([a], [b]) => a.localeCompare(b)).map(([kid, {point}]) => [kid, point]));
const output = {tileSource, ...(areas.length && {areas}), discovery, detail: {zoom: detailZoom, tiles: tiles.size},
  connections, anonymous, routePoints, unresolved};
const temporary = new URL(`./.geogv-connections-${process.pid}.json`, OUTPUT);
await fs.writeFile(temporary, JSON.stringify(output, null, 2) + '\n');
await fs.rename(temporary, OUTPUT);
console.log(`${connections.length} 条具名联络线、${anonymous.length} 段无名连接匹配两端接轨，${unresolved.length} 个名称待确认。下载 ${stats.downloads} 个瓦片，缓存命中 ${stats.cacheHits} 个`);
