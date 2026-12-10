const pairKey = (first, last) => `${first}\0${last}`;

// The line a catalog section belongs to: 京港高速线合安段 and 京港高速线安九段 are both 京港高速线.
export const lineFamily = name => name.replace(/^(.+?(?:线|铁路))[^线]+段$/, '$1');

export function indexConnections(connections, includeUnanchored = false) {
  const pairs = new Map();
  for (const connection of connections) {
    for (const {anchors: [first, last], contacts, track} of connection.variants ?? [connection]) {
      if (!includeUnanchored && (!first.station || !last.station)) continue;
      const geometry = track ?? contacts;
      for (const [start, end, path] of [[first, last, geometry], [last, first, geometry?.toReversed()]]) {
        const key = pairKey(start.line, end.line);
        const entries = pairs.get(key) ?? [];
        entries.push({name: connection.name ?? null, start, end, path});
        pairs.set(key, entries);
      }
    }
  }
  return pairs;
}

export function onApproach(line, endpointKid, {station, towards}) {
  const anchor = line.stations.findIndex(([name]) => name === station);
  const direction = line.stations.findIndex(([name]) => name === towards);
  const endpoint = line.stations.findIndex(([, , kid]) => kid === endpointKid);
  return anchor >= 0 && direction >= 0 && endpoint >= 0 && (endpoint - anchor) * (direction - anchor) >= 0;
}

export const connectionsBetween = (index, first, last) => index.get(pairKey(first, last)) ?? [];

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
