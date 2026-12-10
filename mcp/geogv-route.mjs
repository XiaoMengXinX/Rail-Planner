import {connectionsBetween, lineFamily, onApproach} from './geogv-topology.mjs';

const distance = (first, last) => Math.hypot(last[0] - first[0], last[1] - first[1]);
const TRACK_ANGLE_COSINE = Math.cos(Math.PI / 10);

function alignRoute(coordinates, start, end, zoom) {
  if (!start || !end || coordinates.some(point => !Array.isArray(point)
    || !Number.isFinite(point[0]) || !Number.isFinite(point[1]))) return [];
  const scale = 2 ** zoom;
  const points = coordinates.map(([lon, lat]) => [
    (lon + 180) / 360 * scale,
    (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * scale,
  ]);
  const lengths = [0];
  for (let index = 1; index < points.length; index++) {
    lengths.push(lengths[index - 1] + distance(points[index - 1], points[index]));
  }
  const total = lengths.at(-1);
  if (!(total > 0)) return [];
  const firstOffset = start.map((value, axis) => value - points[0][axis]);
  const lastOffset = end.map((value, axis) => value - points.at(-1)[axis]);
  return points.map((point, index) => point.map((value, axis) =>
    value + firstOffset[axis] + (lastOffset[axis] - firstOffset[axis]) * lengths[index] / total));
}

function projectOntoRoute(point, route, tolerance) {
  let projection = null, closest = tolerance;
  for (let index = 1; index < route.length; index++) {
    const start = route[index - 1], end = route[index];
    const dx = end[0] - start[0], dy = end[1] - start[1];
    const lengthSquared = dx * dx + dy * dy;
    if (lengthSquared === 0) continue;
    const fraction = Math.max(0, Math.min(1, ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSquared));
    const gap = Math.hypot(point[0] - start[0] - fraction * dx, point[1] - start[1] - fraction * dy);
    if (gap < closest) {
      closest = gap;
      projection = {position: index - 1 + fraction, point: [start[0] + fraction * dx, start[1] + fraction * dy]};
    }
  }
  return projection;
}

function followsPath(route, path, zoom) {
  const tolerance = 5 * 2 ** (zoom - 9) / 1024;
  const projections = path.map(point => projectOntoRoute(point, route, tolerance));
  if (!projections.every((hit, index) => hit && (!index || hit.position >= projections[index - 1].position))) return false;
  const entered = projections[0], exited = projections.at(-1);
  const expected = path[0].map((value, axis) => path.at(-1)[axis] - value);
  const observed = exited.point.map((value, axis) => value - entered.point[axis]);
  const span = distance(path[0], path.at(-1)), progress = distance(entered.point, exited.point);
  return span > 0 && progress > 0
    && (expected[0] * observed[0] + expected[1] * observed[1]) >= TRACK_ANGLE_COSINE * span * progress;
}

function connectionsOnRoute(start, end, fromLine, toLine, route, topology, exactAllowed) {
  const {catalog, connectionsByPair, zoom} = topology;
  return connectionsBetween(connectionsByPair, fromLine, toLine).flatMap(({name, start: entrance, end: exit, path}) => {
    if ((entrance.station && !onApproach(catalog.get(fromLine), start.kid, entrance))
      || (exit.station && !onApproach(catalog.get(toLine), end.kid, exit))) return [];
    const exact = Boolean(exactAllowed && name && start.name === entrance.station && end.name === exit.station);
    if (!exact && (!path || !followsPath(route, path, zoom))) return [];
    return [{fromLine, toLine, connector: name, evidence: exact ? 'route-anchors' : 'route-polyline'}];
  });
}

function describeChange(from, to, matches) {
  const [first] = matches;
  if (!first || matches.some(match => match.fromLine !== first.fromLine || match.toLine !== first.toLine)) return null;
  const uniqueConnector = matches.every(match => match.connector === first.connector);
  return {from, to, fromLine: first.fromLine, toLine: first.toLine,
    ...(uniqueConnector && {connector: first.connector}),
    evidence: matches.some(match => match.evidence === 'route-anchors') ? 'route-anchors' : 'route-polyline'};
}

function withinSegment(segment, start, end, route, topology) {
  if (!start || !end) return null;
  const shared = [...start.lines].filter(line => end.lines.has(line));
  const matches = [];
  for (const fromLine of start.lines) {
    for (const toLine of end.lines) {
      if (lineFamily(fromLine) === lineFamily(toLine)) continue;
      const found = connectionsOnRoute(start, end, fromLine, toLine, route, topology, true);
      matches.push(...found.filter(match => shared.every(line => line === match.connector)));
    }
  }
  return describeChange(segment.from, segment.to, matches);
}

export function routeLineChanges(segments, topology) {
  const spans = segments.map(segment => {
    const start = topology.node(segment.from), end = topology.node(segment.to);
    const route = alignRoute(segment.coordinates, start?.point, end?.point, topology.zoom);
    return {start, end, route, change: withinSegment(segment, start, end, route, topology)};
  });
  const changes = [];
  for (const [index, segment] of segments.entries()) {
    const {start, route, change} = spans[index];
    if (change) changes.push(change);
    const next = segments[index + 1];
    if (!next || segment.to !== next.from) continue;
    const following = spans[index + 1];
    const fromLine = change?.toLine ?? (segment.lineCandidates.length === 1 ? segment.lineCandidates[0] : null);
    const toLine = following.change?.fromLine ?? (next.lineCandidates.length === 1 ? next.lineCandidates[0] : null);
    if (!fromLine || !toLine || lineFamily(fromLine) === lineFamily(toLine)) continue;
    const geometry = !change && !following.change && route.length && following.route.length
      ? connectionsOnRoute(start, following.end, fromLine, toLine, [...route, ...following.route.slice(1)], topology, false)
      : [];
    const mapped = describeChange(segment.from, next.to, geometry);
    changes.push(mapped ? {...mapped, via: segment.to} : {from: segment.to, to: segment.to, fromLine, toLine, evidence: 'route-node'});
  }
  return changes;
}
