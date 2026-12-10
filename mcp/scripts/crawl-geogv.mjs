// Builds data/geogv.json from cnrail.geogv.org (中国铁路地图): which lines every timetable station lies on,
// the station order and mileage of those lines, and the stations each one connects to on foot.
// Three requests run at a time, each followed by a pause; raw answers are kept in the cache directory, so an interrupted
// run resumes where it stopped.
import fs from 'node:fs/promises';
import path from 'node:path';
import {CACHE_DIR, mapLimited} from '../cache.mjs';
import {readTimetable} from '../timetable.mjs';
import {decode} from './geogv-response.mjs';

const BASE = 'https://cnrail.geogv.org/api/';
const PAUSE = 300;
const WIDTH = 3;
const RAW = path.join(CACHE_DIR, 'geogv-crawl.jsonl');
const OUTPUT = new URL('../data/geogv.json', import.meta.url);

const raw = new Map();
let requests = 0;

async function get(pathAndQuery) {
  if (raw.has(pathAndQuery)) return raw.get(pathAndQuery);
  for (let attempt = 1; ; attempt++) {
    try {
      await new Promise(resolve => setTimeout(resolve, PAUSE));
      const response = await fetch(BASE + pathAndQuery, {headers: {Referer: 'https://cnrail.geogv.org/zhcn/'}, signal: AbortSignal.timeout(20000)});
      if (response.status !== 404 && !response.ok) throw new Error(`HTTP ${response.status}`);
      const value = response.status === 404 ? null : decode(await response.json());
      raw.set(pathAndQuery, value);
      await fs.appendFile(RAW, JSON.stringify([pathAndQuery, value]) + '\n');
      if (++requests % 200 === 0) console.log(`${requests} requests`);
      return value;
    } catch (error) {
      if (attempt === 5) throw new Error(`${pathAndQuery}: ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 5000 * attempt));
    }
  }
}

const plain = text => String(text ?? '').replace(/<[^>]+>/g, '');
const neighbours = list => (list ?? []).map(item => item.adj?.name).filter(Boolean);

// Mainland trains also serve stations abroad (磨丁 to 万象 in Laos), so the station must also lie in China.
const mainland = (data, poi) => data.trainservice?.some(service => service.startsWith('CN-'))
  && /^(中国|\S+(省|自治区))( |$)/.test(poi.location ?? '');

// The mainland railway station for a timetable station: same name, and the same telecode where the map records
// one. Stations the map lists without a telecode must be mainland stations, which rules out namesakes in Taiwan
// or abroad.
async function station(name, telecode) {
  const results = await get(`search?keyword=${encodeURIComponent(name)}&locale=zhcn`) ?? [];
  let untagged = null;
  for (const item of results) {
    if (!item.query.startsWith('geo/') || ![name, `${name}站`].includes(item.name)) continue;
    const poi = await get(`poi/${item.query.slice(4)}?locale=zhcn`);
    const data = poi?.exd?.find(entry => entry.view === 'station')?.data;
    if (poi?.featureType !== '火车站' || !data) continue;
    const found = {kid: item.query.slice(4), poi, data};
    if (data.tele_code === telecode) return found;
    if (!data.tele_code && mainland(data, poi)) untagged ??= found;
  }
  return untagged;
}

async function crawl() {
  await fs.mkdir(CACHE_DIR, {recursive: true});
  if (process.argv.includes('--refresh')) await fs.writeFile(RAW, '');
  const lines = await fs.readFile(RAW, 'utf8').catch(() => '');
  for (const line of lines.split('\n')) if (line) raw.set(...JSON.parse(line));
  console.log(`${raw.size} cached answers`);

  const t = await readTimetable();
  const stations = {};
  const lineIds = new Map();
  let missing = 0;
  // Every national and intercity station sold by 12306 has a telecode; the rest are not looked up.
  const listed = t.stations.filter(([, , , telecode]) => telecode);
  const found = await mapLimited(listed, WIDTH, ([name, , , telecode]) => station(name, telecode));
  for (const [index, [name]] of listed.entries()) {
    if (!found[index]) {
      missing++;
      continue;
    }
    const {data, poi} = found[index];
    const connections = (data.connection ?? []).filter(line => line.eid);
    for (const line of connections) lineIds.set(line.eid, line.linename);
    stations[name] = {
      kid: found[index].kid,
      ...(data.tele_code && {telecode: data.tele_code}),
      ...(poi.location && {location: poi.location}),
      ...(data.first_op && {opened: data.first_op}),
      ...(data.layout && {layout: data.layout}),
      ...(data.operators?.length && {operators: data.operators.map(operator => operator.name)}),
      lines: connections.map(line => ({eid: line.eid, previous: neighbours(line.prev), next: neighbours(line.next)})),
      ...(data.conn_stations?.length && {connected: data.conn_stations.map(item => ({kid: item.kid, name: plain(item.name)}))}),
    };
  }
  console.log(`${Object.keys(stations).length} of ${listed.length} stations matched, ${missing} not on the map, ${lineIds.size} lines`);

  const lineData = {};
  const features = await mapLimited([...lineIds.keys()], WIDTH, eid => get(`feature/${eid}?locale=zhcn`));
  for (const [index, [eid, name]] of [...lineIds].entries()) {
    const data = features[index]?.data;
    lineData[eid] = {
      name: data?.name ?? name,
      ...(data?.railtype && {type: data.railtype}),
      ...(data?.design_speed && {designSpeed: data.design_speed}),
      ...(data?.lines && {tracks: data.lines}),
      ...(data?.electrification && {electrified: data.electrification}),
      ...(data?.last_update && {updated: data.last_update}),
      stations: (data?.stations ?? []).map(item => [item.name, item.mileage ?? null, item.kid ?? null]),
    };
  }

  // Connected stations are given by map id; only those that are timetable stations matter for transfers.
  const byKid = new Map(Object.entries(stations).map(([name, item]) => [item.kid, name]));
  for (const item of Object.values(stations)) {
    if (!item.connected) continue;
    const names = item.connected.map(other => byKid.get(other.kid)).filter(Boolean);
    if (names.length) item.transfers = names;
    item.connected = item.connected.map(other => other.name);
  }

  const output = {source: 'https://cnrail.geogv.org/zhcn/', crawled: new Date().toISOString().slice(0, 10),
    timetableVersion: t.version, lines: lineData, stations};
  await fs.mkdir(new URL('.', OUTPUT), {recursive: true});
  await fs.writeFile(OUTPUT, JSON.stringify(output));
  console.log(`Wrote ${OUTPUT.pathname}`);
}

await crawl();
