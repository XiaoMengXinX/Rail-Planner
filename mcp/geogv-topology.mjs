const pairKey = (first, last) => `${first}\0${last}`;

export const junctionKey = name => name.replace(/线路所$/, '所');

// A separately catalogued parent can be a namesake. Missing locations or types
// cannot establish that the two lines are unrelated.
export function indexFamilies(lines, stations) {
  const byName = new Map(lines.map(line => [line.name, line]));
  const provinces = line => new Set(line.stations.map(([name]) =>
    stations[name]?.location?.match(/^(\S+?(?:省|自治区|市|特别行政区))(?=\s|$)/)?.[1]).filter(Boolean));
  function unrelated(line, parent) {
    if (!parent.type || !line.type || parent.type === line.type) return false;
    if (line.stations.some(([name, , id]) => parent.stations.some(([other, , kid]) =>
      (id && id === kid) || junctionKey(name) === junctionKey(other)))) return false;
    const a = provinces(line), b = provinces(parent);
    return a.size && b.size && ![...a].some(region => b.has(region));
  }
  const families = new Map();
  for (const line of lines) {
    const family = line.name.replace(/^(.+?(?:线|铁路))[^线]+段$/, '$1');
    const parent = family !== line.name && byName.get(family);
    families.set(line.name, parent && unrelated(line, parent) ? line.name : family);
  }
  return families;
}

// Look for a route continuing beyond a catalog endpoint. Include the first stop
// inside the line so a train merely passing the junction cannot supply evidence.
function extensions(line, order) {
  const stops = line.stations.map(junctionKey).filter((name, i, all) => !i || name !== all[i - 1]);
  const tails = [];
  for (const sequence of [stops, stops.slice().reverse()]) {
    const end = sequence.findIndex(name => order.has(name));
    if (end < 1 || end + 1 >= sequence.length) continue;
    const at = order.get(sequence[end]);
    if (at !== 0 && at !== order.size - 1) continue;
    const inside = sequence.findIndex((name, i) => i > end && order.has(name));
    if (inside < 0) continue;
    tails.push({line, end, sequence: sequence.slice(0, inside + 1), directions: new Set(), alternatives: new Map()});
  }
  return tails;
}

function observe(tail, route, i, step, catalog) {
  const {line, sequence, directions, alternatives} = tail;
  for (let j = 1; j < sequence.length; j++) {
    const node = route[i + step * j];
    if (!node || junctionKey(node.station) !== sequence[j]) return;
  }
  // A route node labels the incoming edge in travel order.
  const labels = sequence.slice(0, tail.end).map((_, j) => route[i + step * j + (step > 0 ? 1 : 0)].line);
  if (labels.every(other => other === line)) {
    directions.add(step);
    return;
  }
  const names = [];
  let previousDirection;
  for (const [j, other] of labels.entries()) {
    const candidate = catalog.get(other);
    if (!candidate || other === line) return;
    const direction = Math.sign(candidate.order.get(sequence[j + 1]) - candidate.order.get(sequence[j]));
    if (!direction || (other === labels[j - 1] && direction !== previousDirection)) return;
    previousDirection = direction;
    names.push(candidate.name);
  }
  const key = names.join('\0');
  if (!alternatives.has(key)) alternatives.set(key, {names, directions: new Set()});
  alternatives.get(key).directions.add(step);
}

// Compare entire observed stretches in reverse. Bidirectional use of the original
// designation is common on shared approaches, even outside the map's endpoints.
export function indexExtensions(routes, lines) {
  const byName = new Map(lines.filter(line => !line.runs).map(line => [line.name, line]));
  const catalog = new Map(), starts = new Map();
  for (const route of routes) for (const {line} of route) {
    if (!line || catalog.has(line)) continue;
    const entry = byName.get(line.name) ?? byName.get(line.name + '线');
    if (!entry) {
      catalog.set(line, null);
      continue;
    }
    const order = new Map(entry.stations.map(([name], i) => [junctionKey(name), i]));
    // A repeated station has no unique ordinal on a loop.
    if (order.size !== entry.stations.length) {
      catalog.set(line, null);
      continue;
    }
    catalog.set(line, {name: entry.name, order});
    for (const tail of extensions(line, order)) {
      const first = tail.sequence[0];
      if (!starts.has(first)) starts.set(first, []);
      starts.get(first).push(tail);
    }
  }
  for (const route of routes) {
    for (let i = 0; i < route.length; i++) {
      const tails = starts.get(junctionKey(route[i].station));
      if (!tails) continue;
      for (const tail of tails) {
        observe(tail, route, i, 1, catalog);
        observe(tail, route, i, -1, catalog);
      }
    }
  }
  const changes = new Map();
  for (const tails of starts.values()) for (const {line, sequence, directions, alternatives} of tails) {
    if (directions.size !== 1 || alternatives.size !== 1) continue;
    const [direction] = directions;
    const [alternative] = alternatives.values();
    if (!alternative.directions.has(-direction)) continue;
    if (!changes.has(line)) changes.set(line, new Map());
    const edges = changes.get(line);
    alternative.names.forEach((name, i) => {
      const a = sequence[i], b = sequence[i + 1];
      edges.set(pairKey(a, b), name);
      edges.set(pairKey(b, a), name);
    });
  }
  return (line, from, to) => changes.get(line)?.get(pairKey(junctionKey(from), junctionKey(to)));
}

export function indexConnections(connections) {
  const pairs = new Map();
  for (const connection of connections) {
    for (const {anchors: [first, last]} of connection.variants ?? [connection]) {
      if (!first.station || !last.station) continue;
      for (const [start, end] of [[first, last], [last, first]]) {
        const key = pairKey(start.line, end.line);
        const entries = pairs.get(key) ?? [];
        entries.push({name: connection.name, start, end});
        pairs.set(key, entries);
      }
    }
  }
  return pairs;
}

function onApproach(line, endpointKid, {station, towards}) {
  const anchor = line.stations.findIndex(([name]) => name === station);
  const direction = line.stations.findIndex(([name]) => name === towards);
  const endpoint = line.stations.findIndex(([, , kid]) => kid === endpointKid);
  return anchor >= 0 && direction >= 0 && endpoint >= 0 && (endpoint - anchor) * (direction - anchor) >= 0;
}

const connectionsBetween = (index, first, last) => index.get(pairKey(first, last)) ?? [];

// Sections of a ride between two stations that share no line, when the mileage fits exactly one way across: a
// junction at the end of either line or a named connecting line, or failing those, a station both lines pass
// (虎门北 to 广州莲花山 changes from 穗深城际线 to 广惠城际线 at 东莞西). Stations both lines pass are tried last,
// as on lines that run side by side they offer several fits where an end junction is the only one.
export function inferSections(from, to, km, fromKid, toKid, fromLines, toLines, connections) {
  const atEnds = [], passing = [];
  for (const first of fromLines) {
    for (const last of toLines) {
      const boardKm = first.stations.find(([, , kid]) => kid === fromKid)?.[1];
      const alightKm = last.stations.find(([, , kid]) => kid === toKid)?.[1];
      if (boardKm == null || alightKm == null) continue;
      const junctions = new Map(last.stations.filter(([, mileage, kid]) => mileage != null && kid)
        .map(([, mileage, kid]) => [kid, mileage]));
      for (const [index, [station, mileage, kid]] of first.stations.entries()) {
        if (!kid || mileage == null || !junctions.has(kid)) continue;
        if (Math.round(Math.abs(boardKm - mileage) + Math.abs(alightKm - junctions.get(kid))) !== km) continue;
        const atEnd = index === 0 || index === first.stations.length - 1
          || last.stations[0][2] === kid || last.stations.at(-1)[2] === kid;
        (atEnd ? atEnds : passing).push([
          {from, to: station, lines: [first.name]},
          {from: station, to, lines: [last.name]},
        ]);
      }
      for (const {name, start, end} of connectionsBetween(connections, first.name, last.name)) {
        if (!onApproach(first, fromKid, start) || !onApproach(last, toKid, end)) continue;
        const firstKm = first.stations.find(([name]) => name === start.station)[1];
        const lastKm = last.stations.find(([name]) => name === end.station)[1];
        if (firstKm == null || lastKm == null || Math.round(Math.abs(boardKm - firstKm) + Math.abs(alightKm - lastKm)) >= km) continue;
        atEnds.push([
          ...(from === start.station ? [] : [{from, to: start.station, lines: [first.name]}]),
          {from: start.station, to: end.station, lines: [name]},
          ...(to === end.station ? [] : [{from: end.station, to, lines: [last.name]}]),
        ]);
      }
    }
  }
  const candidates = atEnds.length ? atEnds : passing;
  const [chosen] = candidates;
  if (!chosen) return [];
  const signature = JSON.stringify(chosen);
  return candidates.every(candidate => JSON.stringify(candidate) === signature)
    ? chosen.map(section => ({...section, inferred: true}))
    : [];
}
