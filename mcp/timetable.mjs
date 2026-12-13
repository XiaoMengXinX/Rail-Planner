// Loads the lltskb timetable once per process and resolves station names against it.
import fs from 'node:fs/promises';
import path from 'node:path';
import {convert, rollingStockLookup, routeLookup, unzip} from '../lib/lltskb-db.mjs';
import {RELEASE_URL} from '../lib/release.mjs';
import {dayClock, formatTime, parseTime} from '../web/dates.mjs';
import {createNetwork, dateDay, operates} from '../web/router.mjs';
import {createSearch} from '../web/router-wasm.mjs';
import {CACHE_DIR} from './cache.mjs';
import {fareMatcher} from './fare-lines.mjs';
import {linesByStop, mergeSections, routeByStop, transferPairs} from './geogv.mjs';

// The release is synced from lltskb once a day (.github/workflows/sync-lltskb.yml), so it is checked as often.
const CHECK_INTERVAL = 86400 * 1000;
const PACKAGE = path.join(CACHE_DIR, 'an.db');
const RELEASE = path.join(CACHE_DIR, 'release.json');

async function download(name, timeout) {
  const response = await fetch(RELEASE_URL + name, {signal: AbortSignal.timeout(timeout)});
  if (!response.ok) throw new Error(`时刻表数据请求失败（${response.status}）`);
  return response;
}

async function replaceFile(file, content) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content);
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

// Decode before publishing a download. The package carries its own version, so an interrupted
// metadata write only costs another version check.
async function loadTimetable(decode, running) {
  if (process.env.RAIL_PLANNER_DB) {
    return {value: await decode(await fs.readFile(process.env.RAIL_PLANNER_DB)), checked: Infinity};
  }
  let value = running;
  if (!value) {
    const metadata = await fs.readFile(RELEASE, 'utf8').then(JSON.parse).catch(() => null);
    try {
      value = await decode(await fs.readFile(PACKAGE));
      if (metadata?.version === value.version && Date.now() - metadata.checked < CHECK_INTERVAL) {
        return {value, checked: metadata.checked};
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`Cannot load cached timetable: ${error.message}`);
    }
  }
  const checked = Date.now();
  try {
    const {version} = await (await download('version.json', 15000)).json();
    if (!value || version !== value.version) {
      const bytes = new Uint8Array(await (await download('an.db', 120000)).arrayBuffer());
      const next = await decode(bytes);
      if (next.version !== version) throw new Error('时刻表数据包与发布版本不一致');
      await fs.mkdir(CACHE_DIR, {recursive: true});
      await replaceFile(PACKAGE, bytes);
      value = next;
    }
    await replaceFile(RELEASE, JSON.stringify({version, checked}));
  } catch (error) {
    if (!value) throw error;
    console.error(`Keeping the available timetable: ${error.message}`);
  }
  return {value, checked};
}

export const readTimetable = async () => (await loadTimetable(async bytes => convert(await unzip(bytes)))).value;

const DAY = 1440;

// The ticket date is the boarding date. On a loop the same station can have several stop indices.
export function withTicketStops(timetable, result) {
  const day = dateDay(result.date);
  const [from, to] = [timetable.byName.get(result.from), timetable.byName.get(result.to)];
  return timetable.exclusive(network => {
    network.serviceCalendars = new Map();
    const recordsByCode = new Map(result.trains.map(train => [train.train, []]));
    for (const record of network.trains) {
      for (const code of record.c) recordsByCode.get(code)?.push(record);
    }
    return {...result, trains: result.trains.map(train => {
      const departure = parseTime(train.departure), arrival = parseTime(train.arrival);
      const candidates = [];
      for (const record of recordsByCode.get(train.train)) {
        const stops = record.s;
        for (const [board, [station, , depart]] of stops.entries()) {
          if (station !== from || depart < 0) continue;
          const running = operates(network, record, day - Math.floor(depart / DAY));
          for (let alight = board + 1; alight < stops.length; alight++) {
            const [target, arrive] = stops[alight];
            if (target !== to) continue;
            const timesMatch = depart % DAY === departure && arrive % DAY === arrival;
            const durationMatches = formatTime(arrive - depart) === train.duration;
            candidates.push({record, board, alight, running, timesMatch, durationMatches});
          }
        }
      }
      const compare = (a, b) => b.timesMatch - a.timesMatch || b.running - a.running || b.durationMatches - a.durationMatches;
      const [match, next] = candidates.sort(compare);
      if (!match?.timesMatch || !match.durationMatches || (next?.record === match.record && compare(match, next) === 0)) return train;
      const {record, board, alight} = match;
      return {...train, boardIndex: board, alightIndex: alight, stops: record.s.map(([station, arrive, depart], i) => ({
        station: timetable.name(station), arrive: i ? dayClock(arrive) : null, depart: depart >= 0 ? dayClock(depart) : null,
        ...(i && depart >= 0 && {stayMinutes: depart - arrive}),
      }))};
    })};
  });
}

async function build(bytes) {
  const files = await unzip(bytes);
  const data = convert(files);
  const byName = new Map(), byCode = new Map();
  data.stations.forEach(([name, , , telecode], id) => {
    byName.set(name, id);
    if (telecode) byCode.set(telecode, id);
  });
  // Stations the map links on foot join the router's station changes next to lltskb's whole-city groups.
  const walks = new Set();
  for (const [a, b] of transferPairs()) {
    const [from, to] = [byName.get(a), byName.get(b)];
    if (from === undefined || to === undefined) continue;
    data.groups.push([from, to]);
    walks.add(`${from}-${to}`).add(`${to}-${from}`);
  }
  const network = createNetwork(data);
  const router = fs.readFile(new URL('../web/router.wasm', import.meta.url)).then(bytes => WebAssembly.compile(bytes));
  const search = await createSearch(network, router);
  const traffic = new Array(data.stations.length).fill(0);
  for (const train of data.trains) for (const stop of train.s) traffic[stop[0]]++;
  return new Timetable(data.version, network, search, router, byName, byCode, traffic, walks, rollingStockLookup(files),
    sharedRoutes(network.trains, routeLookup(files)));
}

// lltskb often has no route yet for the records of a new timetable. A record of the same code calling at the same
// stations runs the same way, unless records like that disagree.
function sharedRoutes(trains, route) {
  const known = new Map(), shape = path => path.map(({station, line}) => `${station}@${line?.code}`).join();
  const key = (code, train) => `${code}:${train.s.map(stop => stop[0]).join()}`;
  for (const train of trains) {
    const path = route(train.id);
    if (!path) continue;
    for (const code of train.c) {
      const other = known.get(key(code, train));
      known.set(key(code, train), other === undefined || (other && shape(other) === shape(path)) ? path : null);
    }
  }
  const borrowed = new Map();
  for (const train of trains) {
    if (route(train.id)) continue;
    const path = train.c.map(code => known.get(key(code, train))).find(Boolean);
    if (path) borrowed.set(train.id, path);
  }
  return id => route(id) ?? borrowed.get(id);
}

class Timetable {
  constructor(version, network, search, router, byName, byCode, traffic, walks, rollingStock, route) {
    Object.assign(this, {version, network, search, router, byName, byCode, traffic, walks, rollingStock, route});
    this.matchRoute = fareMatcher();
    this.queue = Promise.resolve();
  }

  // A search over another network built from this timetable, such as one corrected by 12306 ticket times.
  searchFor(network) { return createSearch(network, this.router); }

  // Router options for changing station: `walk` minutes between stations the map links on foot, `city` minutes
  // between other stations of one lltskb city group; null turns either off.
  stationChanges(walk, city, overrides = []) {
    if (walk === null && city === null) return {cityTransfer: null, cityPairs: {}};
    const cityPairs = {};
    this.network.sameCity.forEach((others, from) => {
      for (const to of others) {
        const pair = `${from}-${to}`;
        if (this.walks.has(pair)) cityPairs[pair] = walk ?? false;
        else if (city === null) cityPairs[pair] = false;
      }
    });
    for (const {from, to, minutes} of overrides) {
      const a = this.resolve(from), b = this.resolve(to);
      if (!this.network.sameCity[a].includes(b)) continue;
      if ((this.walks.has(`${a}-${b}`) ? walk : city) === null) continue;
      cityPairs[`${a}-${b}`] = cityPairs[`${b}-${a}`] = minutes ?? false;
    }
    return {cityTransfer: city ?? walk, cityPairs};
  }

  // Searches keep their service calendars on the shared network, so tool calls take turns using it.
  exclusive(task) {
    const run = this.queue.then(() => task(this.network));
    this.queue = run.catch(() => {});
    return run;
  }

  // The lines a train runs on from stop `board` to stop `alight` (the whole run by default), sections on one line
  // joined. Lines are worked out stop pair by stop pair over the whole run, once per train, so a ride boarding at a
  // station the route passes twice is matched where it boards.
  sections(trainIndex, board = 0, alight = this.network.trains[trainIndex].s.length - 1) {
    return mergeSections(this.stopLines(trainIndex).slice(board, alight).flat());
  }

  stopLines(trainIndex) {
    this.lines ??= new Map();
    if (!this.lines.has(trainIndex)) {
      const train = this.network.trains[trainIndex];
      this.lines.set(trainIndex, linesByStop(train.s.map(stop => this.name(stop[0])),
        train.d === false ? undefined : train.s.map(stop => stop[3]), train.c[0], this.route(train.id), this.matchRoute));
    }
    return this.lines.get(trainIndex);
  }

  // For each pair of adjacent stops, the stations and junctions the train passes after the first stop, up to and
  // including the next one. Without a route between them, only the next stop.
  stopPasses(trainIndex) {
    const train = this.network.trains[trainIndex], names = train.s.map(stop => this.name(stop[0]));
    const mileage = train.d === false ? undefined : train.s.map(stop => stop[3]);
    return routeByStop(names, this.route(train.id), mileage).map((nodes, i) => nodes?.slice(1).map(node => node.station) ?? [names[i + 1]]);
  }

  name(id) { return this.network.stations[id][0]; }
  telecode(id) { return this.network.stations[id][3] || null; }
  // The 12306 city a station belongs to, which left-ticket queries widen to; the station itself when 12306 gives none.
  city(id) { return this.network.stations[id][4] || this.telecode(id); }

  // Exact station name (a trailing 站 is ignored) or 12306 telecode.
  resolve(text) {
    const value = String(text).trim().replace(/站$/, '');
    const id = this.byName.get(value) ?? this.byCode.get(value.toUpperCase());
    if (id !== undefined) return id;
    const similar = this.find(value, 8).map(station => station.name);
    throw new Error(`时刻表中没有车站“${value}”${similar.length ? `，相近的有：${similar.join('、')}` : '，可能尚未开通或不办理客运'}`);
  }

  // Name substring, pinyin or initials prefix, or telecode; busier stations first.
  find(keyword, limit = 20) {
    const value = String(keyword).trim().replace(/站$/, '');
    const lower = value.toLowerCase();
    const matches = [];
    this.network.stations.forEach(([name, pinyin, initials, telecode], id) => {
      if (name.includes(value) || (lower && (pinyin.startsWith(lower) || initials.startsWith(lower))) || telecode === value.toUpperCase()) {
        matches.push(id);
      }
    });
    return matches.sort((a, b) => (this.name(b) === value) - (this.name(a) === value) || this.traffic[b] - this.traffic[a])
      .slice(0, limit).map(id => this.describe(id));
  }

  describe(id) {
    const others = this.network.sameCity[id], walks = other => this.walks.has(`${id}-${other}`);
    return {name: this.name(id), telecode: this.telecode(id), stops: this.traffic[id],
      transferStations: others.filter(walks).map(other => this.name(other)),
      sameCity: others.filter(other => !walks(other)).map(other => this.name(other))};
  }
}

// The process keeps one timetable. A call made CHECK_INTERVAL after the last check asks the release again in the
// background and gets the current timetable at once; a newer release is built beside it and replaces it for the
// calls after. Searches already running finish on the timetable they started with.
let current = null, checked = 0, refreshing = null;

export function timetable() {
  if (!current) {
    checked = Date.now();
    const loading = loadTimetable(build).then(loaded => {
      checked = loaded.checked;
      return loaded.value;
    });
    current = loading;
    loading.catch(() => {
      if (current === loading) current = null;
    });
  } else if (!refreshing && Date.now() - checked >= CHECK_INTERVAL) {
    checked = Date.now();
    refreshing = refresh().catch(error => console.error(`Keeping the current timetable: ${error.message}`))
      .finally(() => { refreshing = null; });
  }
  return current;
}

async function refresh() {
  const running = await current;
  const {value} = await loadTimetable(build, running);
  if (value === running) return;
  current = Promise.resolve(value);
  console.error(`Timetable updated to release ${value.version}`);
}
