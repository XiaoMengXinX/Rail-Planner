import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {fareMatcher, similarLines} from '../mcp/fare-lines.mjs';
import {findLine, lineType, linesByStop, routeByStop} from '../mcp/geogv.mjs';

const tables = JSON.parse(fs.readFileSync(new URL('../mcp/data/fare-lines.json', import.meta.url), 'utf8'));
const kmOn = (table, station) => tables[table].find(([name]) => name === station)[1];
// An lltskb route line with the kilometres of `table`, or explicit ones.
const routeLine = (name, stations, km = stations.map(station => kmOn(name, station))) => ({name, stations, km});
function sections(line) {
  const route = line.stations.map((station, i) => ({station, line: i ? line : null}));
  return linesByStop([line.stations[0], line.stations.at(-1)], undefined, 'G1', route, fareMatcher())[0]
    .map(({from, to, lines}) => [from, to, ...lines]);
}

test('route lines take the fare-table line they are, named in full or cut short', () => {
  assert.deepEqual(sections(routeLine('杭甬线', ['杭州', '杭州南', '绍兴'])), [['杭州', '绍兴', '杭甬线']]);
  const hefei = ['合肥西', '肥西', '舒城东'];
  assert.deepEqual(sections(routeLine('京港合安段', hefei, hefei.map(s => kmOn('京港高速线合安段', s)))),
    [['合肥西', '舒城东', '京港高速线合安段']]);
});

test('distances tell apart tables a name fits and find the table a made-up name follows', () => {
  // lltskb's 海南西环线 is the high-speed line at the old line's kilometres, which only 海南西环货线 has; lltskb
  // names freight lines as such (西环货线), so the stations decide.
  const west = routeLine('海南西环线', ['海口', '东方', '乐东', '南山北', '三亚', '三亚'], [0, 206, 297, 331, 363, 363]);
  assert.deepEqual(sections(west), [['海口', '三亚', '海南环岛高速线西段']]);
  const freight = routeLine('西环货线', ['南山北', '天涯海角'], [0, 15]);
  assert.deepEqual(sections(freight), [['南山北', '天涯海角', '海南西环货线']]);
  const north = ['北安', '五大连池', '龙镇'];
  assert.deepEqual(sections(routeLine('北龙线', north, north.map(s => kmOn('北黑线', s)))), [['北安', '龙镇', '北黑线']]);
  assert.deepEqual(sections(routeLine('甲乙线', ['甲站', '乙站'], [0, 10])), [['甲站', '乙站', '甲乙线']]);
});

test('a stretch beyond the line takes the one table holding both ends', () => {
  const at = {兰州: 0}, step = (table, a, b) => kmOn(table, b) - kmOn(table, a);
  at.河口南 = at.兰州 + step('兰新线', '兰州', '河口南');
  at.西宁 = at.河口南 + step('兰青线', '河口南', '西宁');
  at.西宁西 = at.西宁 + step('兰青线', '西宁', '西宁西');
  at.格尔木 = at.西宁西 + step('青藏线', '西宁西', '格尔木');
  const stations = Object.keys(at);
  assert.deepEqual(sections(routeLine('青藏线', stations, stations.map(s => at[s]))),
    [['兰州', '河口南', '兰新线'], ['河口南', '西宁西', '兰青线'], ['西宁西', '格尔木', '青藏线']]);
  // Each end on another branch of 滠武线: lltskb's 4 km between them are derived from the branches, not track.
  assert.deepEqual(sections(routeLine('滠武线', ['丹水池', '滠口', '武汉'], [0, 4, 21])),
    [['丹水池', '滠口', '京广线'], ['滠口', '武汉', '滠武线(滠口)']]);
});

test('stops without a route take the table holding both at the timetable distance', () => {
  const lines = km => linesByStop(['杭州', '杭州南'], [0, km], 'D1', undefined, fareMatcher())[0][0].lines;
  assert.deepEqual(lines(27), ['杭甬线']);
  assert.deepEqual(lines(200), ['未收录线路']);
  const parallel = code => linesByStop(['南京', '常州'], [0, 136], code, undefined, fareMatcher())[0][0].lines;
  assert.deepEqual(parallel('V3471'), ['京沪线']);
  assert.deepEqual(parallel('D1'), ['沪宁高速线']);
});

test('fare-table names find the map type of their line or section', () => {
  assert.equal(lineType('海南环岛高速线东段'), '高速铁路');
  assert.equal(lineType('海南环岛高速线西段'), '快速铁路');
  assert.equal(lineType('沈佳高速线牡佳段'), '高速铁路');
  assert.equal(lineType('杭甬线'), undefined);
});

test('the map names some fare-table lines otherwise and lends them its type', () => {
  assert.equal(lineType('广九线'), '普速铁路');
});

test('line_info gives the fare-table sections a name stands for, under any of its names', () => {
  const whole = findLine('京港高铁').line;
  assert.equal(whole.name, '京港高速线');
  assert.equal(whole.sections.length, 5);
  assert.ok(whole.sections.every(section => section.stations.length > 1 && section.stations.every(({km}) => Number.isFinite(km))));
  const section = findLine('京港高速线合安段').line;
  assert.deepEqual(section.sections.map(({name}) => name), ['京港高速线合安段']);
  assert.equal(section.otherSections.length, 4);
  const shanghai = findLine('沪宁城际').line;
  assert.deepEqual([shanghai.name, shanghai.map.name, shanghai.type], ['沪宁高速线', '沪宁城际线', '高速铁路']);
  assert.equal(findLine('沪宁高速线').line.map.name, '沪宁城际线');
  const freight = findLine('浩吉线').line;
  assert.ok(!freight.sections && freight.stations.length > 50);
  assert.ok(findLine('海南环线').matches.includes('海南环岛高速线西段'));
  assert.deepEqual(findLine('昆河线').line.sections.map(({name}) => name).sort(), ['昆河线', '昆河线北段', '昆河线南段']);
  // A loop lists its first station again at the end.
  const loop = findLine('哈环线').line.sections[0].stations;
  assert.deepEqual([loop[0], loop.at(-1)], [{name: '哈尔滨', km: 0}, {name: '哈尔滨', km: 28}]);
  // Connecting lines both the catalog and the tiles know keep the catalog's details.
  assert.equal(findLine('九江联络线').line.map.name, '九江联络线');
});

test('a loop line measures between its stations the short way round', () => {
  const loop = ['哈尔滨东', '哈尔滨'];
  assert.deepEqual(sections(routeLine('哈环线', loop, [9, 0])), [['哈尔滨东', '哈尔滨', '哈环线']]);
  assert.deepEqual(linesByStop(loop, [0, 9], 'V1', undefined, fareMatcher())[0][0].lines, ['哈环线']);
});

test('a tie on distance goes to the closer table and then to the one named alike', () => {
  assert.deepEqual(sections(routeLine('南夏宋联络', ['曲阜东', '南夏宋所'], [0, 4])), [['曲阜东', '南夏宋所', '南夏宋联络线']]);
});

test('stops without a route find a loop line either way round', () => {
  for (const [stops, km] of [[['哈尔滨东', '哈尔滨'], 9], [['哈尔滨东', '哈尔滨'], 19], [['香坊', '滨江'], 18], [['香坊', '滨江'], 10]]) {
    assert.deepEqual(linesByStop(stops, [0, km], 'V1', undefined, fareMatcher())[0][0].lines, ['哈环线']);
  }
});

test('a whole line has a type only when its sections share it, and a bare word offers no lines', () => {
  assert.equal(findLine('海南环岛高铁').line.type, null);
  assert.equal(findLine('京港高铁').line.type, '高速铁路');
  assert.deepEqual(similarLines('线', ['京沪线', '沪宁高速线']), []);
});

test('a route leaving a stop twice is matched where the timetable distance fits', () => {
  const spur = {stations: ['甲', '乙'], km: [0, 5]}, main = {stations: ['甲', '丙', '丁'], km: [0, 7, 67]};
  const route = [{station: '甲', line: null}, {station: '乙', line: spur}, {station: '甲', line: spur},
    {station: '丙', line: main}, {station: '丁', line: main}];
  const stations = nodes => nodes.map(node => node.station);
  assert.deepEqual(stations(routeByStop(['甲', '丁'], route, [186, 253])[0]), ['甲', '丙', '丁']);
  assert.deepEqual(stations(routeByStop(['甲', '丁'], route)[0]), ['甲', '乙', '甲', '丙', '丁']);
});
