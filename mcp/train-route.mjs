import {reach} from '../lib/http.mjs';
import {analyseRoute} from './geogv.mjs';
import {checkQueryDate} from './rail12306.mjs';

const BASE = 'https://mobile.12306.cn';
const TTL = 5 * 60 * 1000;
const routes = new Map();

async function request(path, label, body) {
  const response = await reach('12306', `${BASE}${path}`, {
    ...(body && {method: 'POST', body}),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`12306 ${label}请求失败（${response.status}）`);
  return response.json();
}

async function fetchRoute(train, date) {
  const query = new URLSearchParams({ticket_no: train, depart_date: date.replaceAll('-', '')});
  const lookup = await request(`/weixin/wxcore/queryTrain?${query}`, '车次编号');
  const entries = typeof lookup.data === 'string' ? JSON.parse(lookup.data) : lookup.data;
  if (!Array.isArray(entries)) throw new Error('12306 未返回可用的车次列表');
  const ids = [...new Set(entries.filter(entry => entry.ticket_no === train && entry.train_code)
    .map(entry => entry.train_code))];
  if (!ids.length) throw new Error(`12306 未找到 ${date} 始发的 ${train}`);
  if (ids.length > 1) throw new Error(`12306 返回了多个 ${date} 始发的 ${train} 编号，无法唯一确定径路`);

  const map = await request('/wxxcx/wechat/main/getTrainMapLine', '列车径路',
    new URLSearchParams({version: 'v2', trainNo: ids[0]}));
  const segments = Object.entries(map.data ?? {}).map(([name, segment]) => {
    const [from, to, extra] = name.split('-');
    const {index, line} = segment ?? {};
    if (!from || !to || extra !== undefined || !Number.isInteger(index) || !Array.isArray(line) || line.length < 2) {
      throw new Error(`12306 返回了无法解析的径路区段 ${name}`);
    }
    return {from, to, index, coordinates: line};
  }).sort((a, b) => a.index - b.index);
  if (!segments.length) throw new Error(`12306 未返回 ${train} 的径路折线`);
  return segments;
}

function cachedRoute(train, date) {
  const now = Date.now();
  for (const [key, entry] of routes) if (entry.expires <= now) routes.delete(key);
  const key = `${date}/${train}`;
  const cached = routes.get(key);
  if (cached) return cached.result;
  const result = fetchRoute(train, date);
  routes.set(key, {expires: now + TTL, result});
  result.catch(() => {
    if (routes.get(key)?.result === result) routes.delete(key);
  });
  return result;
}

function selectSections(segments, from, to) {
  if (!from && !to) return segments;
  const matchesNode = (name, node) => name === node || name.replace(/站$/, '') === node;
  const starts = from ? segments.flatMap((section, index) => matchesNode(from, section.from) ? [index] : []) : [0];
  const ends = to ? segments.flatMap((section, index) => matchesNode(to, section.to) ? [index] : []) : [segments.length - 1];
  const ranges = starts.flatMap(start => ends.filter(end => end >= start).map(end => [start, end]));
  if (!ranges.length) throw new Error('12306 径路中未找到按行车顺序排列的指定区段端点，可省略 from 和 to 查询全程');
  if (ranges.length > 1) throw new Error('指定端点在 12306 径路中对应多个区段，可省略 from 和 to 查询全程');
  const [[start, end]] = ranges;
  return segments.slice(start, end + 1);
}

export async function trainRoute({train, date, from, to, includeGeometry}) {
  checkQueryDate(date);
  const code = train.toUpperCase();
  const {segments, lineChanges} = analyseRoute(selectSections(await cachedRoute(code, date), from, to));
  return {
    train: code, date, source: '12306', lineSource: 'cnrail',
    segments: segments.map(({from, to, index, coordinates, lineCandidates}) => ({
      from, to, index, lineCandidates,
      ...(includeGeometry && {coordinates}),
    })),
    lineChanges,
  };
}
