import assert from 'node:assert/strict';
import test from 'node:test';
import {linesByStop, mergeSections, routeMatcher} from '../mcp/geogv.mjs';
import {planTrip} from '../mcp/planner.mjs';
import {createNetwork, searchWindow} from '../web/router.mjs';

const date = '2026-12-13';
const stop = (id, time, km = id * 10) => [id, time, time, km, '', 0];
const service = (number, stops, lines = []) => ({
  id: number, n: `G${number}`, c: [`G${number}`], f: 20261213, t: 20261213, r: 0, s: stops, lines,
});

function plan(stationCount, trains, changes = {}, groups = []) {
  const network = createNetwork({stations: Array.from({length: stationCount}, (_, i) => [`站${i}`]), rules: [[1, 1]], trains, groups});
  const name = i => network.stations[i][0];
  const stopLines = i => trains[i].s.slice(1).map(([to], j) => (trains[i].lines[j] ?? [])
    .map(part => ({from: name(trains[i].s[j][0]), to: name(to), ...part})));
  const timetable = {network, name, stopLines, sections: (i, board = 0, alight) => mergeSections(stopLines(i).slice(board, alight).flat()),
    search: (query, options) => searchWindow(network, query, options), searchFor: other => (query, options) => searchWindow(other, query, options), exclusive: fn => fn(), rollingStock: () => null};
  return planTrip(timetable, {date, origins: [{id: 0, minutes: 0}], destinations: [{id: stationCount - 1, minutes: 0}],
    leaveAfter: 0, leaveBefore: 1439, arriveBefore: 1440, maxTransfers: 2, minTransfer: 15,
    rank: 'duration', limit: 1, types: 'G', via: ['甲线', '乙线'], verify: false, tickets: false, ...changes});
}

test('a multi-line plan keeps the journey through both lines despite faster partial routes', async () => {
  const {options} = await plan(3, [
    service(1, [stop(0, 480), stop(1, 510)]),
    service(2, [stop(0, 470), stop(1, 510)], [[{lines: ['乙线']}]]),
    service(3, [stop(1, 530), stop(2, 560)], [[{lines: ['甲线']}]]),
    service(4, [stop(0, 490), stop(2, 535)], [[{lines: ['甲线', '乙线']}]]),
  ]);
  assert.deepEqual(options.map(o => o.legs.map(leg => leg.train)), [['G2', 'G3']]);
  assert.equal(options[0].rideMinutes, 90);
});

test('only the ridden stops of a train count, and one ride can cover both lines', async () => {
  const trains = [service(1, [stop(0, 480), stop(1, 510), stop(2, 545)], [[{lines: ['甲线']}], [{lines: ['乙线']}]])];
  const whole = await plan(3, trains, {maxTransfers: 0});
  const partial = await plan(3, trains, {origins: [{id: 1, minutes: 0}], maxTransfers: 0});
  assert.deepEqual(whole.options.map(o => o.legs.map(leg => leg.train)), [['G1']]);
  assert.deepEqual(partial.options, []);
});

test('unlimited transfers can use more than eight changes in one complete plan', async () => {
  const trains = Array.from({length: 10}, (_, i) => service(i + 1,
    [stop(i, 400 + i * 30), stop(i + 1, 415 + i * 30)], [[{lines: [i % 2 ? '甲线' : '乙线']}]]));
  const unlimited = await plan(11, trains, {maxTransfers: null});
  const capped = await plan(11, trains, {maxTransfers: 8});
  assert.equal(unlimited.options[0].transfers, 9);
  assert.equal(unlimited.options[0].legs.length, 10);
  assert.deepEqual(capped.options, []);
});

test('arrival ranking finds the earliest journey beyond the duration search budget', async () => {
  const trains = Array.from({length: 25}, (_, i) => service(i + 1,
    [stop(0, 480 + i * 3), stop(1, 495 + i * 3), stop(2, 600 + i * 2)],
    [[{lines: ['甲线']}], [{lines: ['乙线']}]]));
  for (const via of [undefined, ['甲线', '乙线']]) {
    for (const limit of [1, 5]) {
      const {options} = await plan(3, trains, {via, rank: 'arrival', limit, maxTransfers: 0});
      assert.deepEqual(options.map(o => o.legs[0].train), trains.slice(0, limit).map(t => t.n));
    }
  }
  const {options} = await plan(3, trains, {maxTransfers: 0});
  assert.equal(options[0].legs[0].train, 'G25');
});

test('arrival ranking prefers the shorter route when departure, arrival and transfers tie', async () => {
  const trains = [
    service(1, [stop(0, 480, 0), stop(1, 540, 120)]),
    service(2, [stop(0, 480, 0), stop(1, 540, 80)]),
  ];
  const {options} = await plan(2, trains, {via: undefined, rank: 'arrival', maxTransfers: 0});
  assert.equal(options[0].legs[0].train, 'G2');
});

test('duration ranking considers later departures before settling the next shortest journey', async () => {
  const lines = [[{lines: ['甲线']}], [{lines: ['乙线']}]];
  const direct = (number, depart, arrive) => service(number,
    [stop(0, depart), stop(1, Math.floor((depart + arrive) / 2)), stop(2, arrive)], lines);
  const trains = Array.from({length: 22}, (_, i) => direct(i + 1, 300 + i * 5, 510 + i));
  trains.push(direct(23, 540, 600), direct(24, 600, 665));
  const {options} = await plan(3, trains, {limit: 2, maxTransfers: 0});
  assert.deepEqual(options.map(o => [o.legs[0].train, o.rideMinutes]), [['G23', 60], ['G24', 65]]);
});

test('arrival ranking fills the requested list after dropping dominated choices across origins', async () => {
  const lines = [[{lines: ['甲线']}, {lines: ['乙线']}]];
  const direct = (number, origin, depart, arrive) => service(number, [stop(origin, depart), stop(2, arrive)], lines);
  const trains = [
    direct(1, 0, 480, 600), direct(2, 0, 540, 630), direct(3, 0, 580, 680),
    direct(4, 1, 500, 590), direct(5, 1, 560, 620), direct(6, 1, 600, 690),
  ];
  const {options} = await plan(3, trains, {rank: 'arrival', limit: 3, maxTransfers: 0,
    origins: [{id: 0, minutes: 0}, {id: 1, minutes: 10}]});
  assert.deepEqual(options.map(o => o.legs[0].train), ['G4', 'G5', 'G3']);
});

test('alternatives retain intermediate transfer counts as well as direct trains', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(1, 500)], [[{lines: ['甲线']}]]),
    service(2, [stop(1, 515), stop(2, 525)]),
    service(3, [stop(2, 540), stop(4, 560)], [[{lines: ['乙线']}]]),
    service(4, [stop(0, 480), stop(3, 515)], [[{lines: ['甲线']}]]),
    service(5, [stop(3, 530), stop(4, 580)], [[{lines: ['乙线']}]]),
    service(6, [stop(0, 480), stop(4, 615)], [[{lines: ['甲线']}, {lines: ['乙线']}]]),
  ];
  for (const rank of ['arrival', 'duration']) {
    for (const via of [['甲线', '乙线'], undefined]) {
      const {options} = await plan(5, trains, {rank, via, limit: 3, maxTransfers: 2});
      assert.deepEqual(options.map(o => o.legs.map(leg => leg.train)), [['G1', 'G2', 'G3'], ['G4', 'G5'], ['G6']]);
    }
  }
});

test('ordinary planning keeps multiple alternatives with fewer transfers', async () => {
  const trains = [
    service(1, [stop(0, 540), stop(1, 550)]),
    service(2, [stop(1, 565), stop(2, 575)]),
    service(3, [stop(2, 590), stop(5, 600)]),
    service(4, [stop(0, 480), stop(3, 510)]),
    service(5, [stop(3, 525), stop(5, 610)]),
    service(6, [stop(0, 500), stop(4, 530)]),
    service(7, [stop(4, 545), stop(5, 620)]),
  ];
  const {options} = await plan(6, trains, {via: undefined, rank: 'arrival', limit: 5});
  assert.deepEqual(options.map(o => o.legs.map(leg => leg.train)), [['G1', 'G2', 'G3'], ['G4', 'G5'], ['G6', 'G7']]);
});

test('skipping dominated departures preserves earlier arrivals and later departures from the other origin', async () => {
  const part = [[{lines: ['甲线']}, {lines: ['乙线']}]];
  const trains = [
    service(1, [stop(0, 650), stop(2, 670)], part),
    service(2, [stop(1, 600), stop(2, 675)], part),
    service(3, [stop(1, 500), stop(2, 660)], part),
    service(4, [stop(1, 680), stop(2, 730)], part),
  ];
  const origins = [{id: 0, minutes: 0}, {id: 1, minutes: 0}];
  for (const [rank, expected] of [['arrival', ['G3', 'G1', 'G4']], ['duration', ['G1', 'G4', 'G3']]]) {
    const {options} = await plan(3, trains, {rank, limit: 4, maxTransfers: 0, origins});
    assert.deepEqual(options.map(o => o.legs[0].train), expected);
  }
});

test('line names match consistently with and without a transfer limit', async () => {
  const ambiguous = [service(1, [stop(0, 480), stop(1, 510)], [[{lines: ['京沪高速线', '乙线']}]])];
  const confirmed = [service(2, [stop(0, 480), stop(1, 510)], [[{lines: ['京沪高速线']}]])];
  for (const maxTransfers of [0, null]) {
    await assert.rejects(plan(2, ambiguous, {via: '京沪高铁', maxTransfers}), /无法确认.*“京沪高铁”/);
    const {options, via} = await plan(2, confirmed, {via: ['京沪高铁', '京沪高速线'], maxTransfers});
    assert.deepEqual(via, ['京沪高铁']);
    assert.equal(options[0].legs[0].train, 'G2');
  }
});

test('via requires movement on the line and keeps a documented return trip', async () => {
  const first = {name: '甲线', stations: ['站0', '折返点'], classes: new Set(['G'])};
  const second = {name: '乙线', stations: ['站0', '站2'], classes: new Set(['G'])};
  const start = {station: '站0', line: null};
  const end = {station: '站2', line: second};
  const trains = [
    service(1, [stop(0, 480), stop(2, 510)], linesByStop(['站0', '站2'], null, 'G1', [
      start, {station: '站0', line: first}, end,
    ])),
    service(2, [stop(0, 480), stop(2, 530)], linesByStop(['站0', '站2'], null, 'G2', [
      start, {station: '折返点', line: first}, {station: '站0', line: first}, end,
    ])),
  ];
  for (const via of ['甲线', ['甲线', '乙线']]) {
    const {options} = await plan(3, trains, {via, maxTransfers: 0});
    assert.equal(options[0].legs[0].train, 'G2');
    assert.deepEqual(options[0].legs[0].lines.filter(part => part.line === '甲线').map(part => [part.from, part.to]),
      [['站0', '折返点'], ['折返点', '站0']]);
  }
});

test('a mandatory line cannot be collected by returning to the origin or by riding past the destination', async () => {
  const viaOrigin = [
    service(1, [stop(0, 480), stop(1, 500)], [[{lines: ['甲线']}]]),
    service(2, [stop(1, 515, 0), stop(0, 535, 10)]),
    service(3, [stop(0, 550), stop(2, 600)], [[{lines: ['乙线']}]]),
  ];
  const viaDestination = [
    service(4, [stop(0, 480), stop(2, 500, 10), stop(1, 520, 20)], [[{lines: ['甲线']}], [{lines: ['乙线']}]]),
    service(5, [stop(1, 535), stop(2, 555)]),
  ];
  for (const trains of [viaOrigin, viaDestination]) {
    for (const maxTransfers of [2, null]) {
      const {options} = await plan(3, trains, {maxTransfers});
      assert.deepEqual(options, []);
    }
  }
  const {options} = await plan(3, viaDestination, {via: '乙线'});
  assert.deepEqual(options, []);
});

test('arrival ranking can change stations after midnight to reach all mandatory lines', async () => {
  const trains = [
    service(1, [stop(0, 1410), stop(1, 1438)], [[{lines: ['甲线']}]]),
    {...service(2, [stop(2, 9), stop(3, 45)], [[{lines: ['乙线']}]]), f: 20261214, t: 20261214},
  ];
  const {options} = await plan(4, trains, {rank: 'arrival', arriveBefore: 1486, cityTransfer: 10}, [[1, 2]]);
  assert.equal(options[0].arrive, '00:45(+1)');
  assert.deepEqual(options[0].legs.map(leg => leg.train), ['G1', 'G2']);
  assert.equal(options[0].changes[0].walkTo, '站2');
});

test('arrival ranking replans all required lines when the first train is cancelled', async t => {
  const checked = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /\/queryTrainDiagram$/);
    const code = new URLSearchParams(init.body).get('trainCode');
    checked.push(code);
    return Response.json({status: true, data: {running_list: [{date: '20261213', flag: code === 'G11' ? '0' : '1'}]}});
  });
  const lines = [[{lines: ['甲线']}], [{lines: ['乙线']}]];
  const trains = [
    service(11, [stop(0, 480), stop(1, 500), stop(2, 530)], lines),
    service(12, [stop(0, 500), stop(1, 520), stop(2, 550)], lines),
  ];
  const {options} = await plan(3, trains, {rank: 'arrival', verify: true, maxTransfers: null});
  assert.deepEqual(checked, ['G11', 'G12']);
  assert.equal(options[0].legs[0].train, 'G12');
});

test('a single required line can be left early for a faster connection before the deadline', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(1, 540), stop(2, 720)], [[{lines: ['甲线']}], [{lines: ['乙线']}]]),
    service(2, [stop(1, 560), stop(2, 610)], [[{lines: ['乙线']}]]),
    service(3, [stop(0, 500), stop(2, 590)], [[{lines: ['乙线']}]]),
  ];
  for (const rank of ['arrival', 'duration']) {
    for (const via of ['甲线', ['甲线']]) {
      const {options} = await plan(3, trains, {via, rank, arriveBefore: 660, maxTransfers: 1});
      assert.deepEqual(options.map(o => o.legs.map(l => l.train)), [['G1', 'G2']]);
      assert.deepEqual((await plan(3, trains, {via, rank, arriveBefore: 660, maxTransfers: 0})).options, []);
    }
  }
});

test('the departure window applies before access even when boarding the next day', async () => {
  const trains = [{...service(1, [stop(0, 15), stop(1, 60)], [[{lines: ['甲线']}]]), f: 20261214, t: 20261214}];
  for (const rank of ['arrival', 'duration']) {
    for (const via of ['甲线', undefined]) {
      const query = {via, rank, origins: [{id: 0, minutes: 30}], leaveAfter: 1410, leaveBefore: 1425, arriveBefore: 1501};
      const {options: [trip]} = await plan(2, trains, query);
      assert.deepEqual([trip.leaveAt, trip.depart, trip.arrive, trip.totalMinutes], ['23:45', '00:15(+1)', '01:00(+1)', 90]);
      assert.deepEqual((await plan(2, trains, {...query, leaveBefore: 1424})).options, []);
      assert.deepEqual((await plan(2, trains, {...query, arriveBefore: 1500})).options, []);
      assert.deepEqual((await plan(2, trains, {...query, origins: [{id: 0, minutes: 0}]})).options, []);
    }
  }
});

test('line scopes and via distinguish the two sides of the Hainan ring', async () => {
  const east = '海南环岛高铁线东段', west = '海南环岛高铁线西段';
  const trains = [
    service(1, [stop(0, 480), stop(1, 510)], [[{lines: [west]}]]),
    service(2, [stop(0, 480), stop(1, 530)], [[{lines: [east]}]]),
  ];
  for (const [line, expected] of [['海南环岛高铁线', 'G1'], [east, 'G2'], [west, 'G1'], ['高铁', 'G2']]) {
    const {options} = await plan(2, trains, {scope: [line], alternatives: 0, via: undefined});
    assert.equal(options[0].legs[0].train, expected);
    if (line !== '高铁') assert.equal((await plan(2, trains, {via: line})).options[0].legs[0].train, expected);
  }
  assert.deepEqual((await plan(2, trains, {via: [west, east]})).options, []);
});

test('route matching preserves sections at junctions and separates unrelated lines', async () => {
  function parts(name, stations, code = 'C1') {
    const line = {name, stations, classes: new Set([code[0]])};
    return linesByStop([stations[0], stations.at(-1)], null, code, stations.map(station => ({station, line})))[0];
  }
  const hainan = parts('海南东环线', ['海口', '荣山村所', '长流', '秀英', '城西', '海口东', '美兰', '文昌', '琼海', '三亚']);
  assert.deepEqual(hainan.map(part => part.lines), [['海南环岛高铁线东段']]);
  const jilin = parts('龙烟泉双段', ['泉眼', '双阳'], 'V3571');
  assert.deepEqual(jilin[0].lines, ['龙烟线龙五段']);
  const train = service(1, [stop(0, 480), stop(1, 520)], [jilin]);
  await assert.rejects(plan(2, [train], {via: '龙烟线'}), /无法确认/);
  const mudanjiang = parts('沈佳牡佳段', ['牡丹江', '林口南', '鸡西西', '七台河西', '桦南东', '双鸭山西', '佳木斯'], 'D532');
  assert.deepEqual(mudanjiang.map(p => p.lines), [['沈佳高速线牡佳段']]);
});

test('opposite paths reconcile outlying sections at catalog junctions', () => {
  const line = (name, stations) => ({name, stations, classes: new Set(['V'])});
  function path(stations, lines) {
    return stations.map((station, i) => ({station, line: i ? lines[i - 1] : null}));
  }
  function sections(route, ...other) {
    const match = routeMatcher([route, ...other]);
    const legs = linesByStop([route[0].station, route.at(-1).station], null, 'V1', route, match);
    return legs[0].map(p => [p.from, p.to, ...p.lines]);
  }
  const stations = ['长汀镇', '敖头', '海林', '拉古', '牡丹江'];
  const branch = line('火龙沟线', stations), main = line('滨绥线', stations.slice(1));
  const outward = path(stations, [branch, branch, branch, branch]);
  const reverse = path(stations.slice().reverse(), [main, main, main, branch]);
  assert.deepEqual(sections(outward), [['长汀镇', '牡丹江', '火龙沟线']]);
  assert.deepEqual(sections(outward, reverse), [['长汀镇', '敖头', '火龙沟线'], ['敖头', '牡丹江', '滨绥线']]);
  assert.deepEqual(sections(reverse, outward), [['牡丹江', '敖头', '滨绥线'], ['敖头', '长汀镇', '火龙沟线']]);

  const west = ['兰州', '河口南', '西宁', '西宁西', '拉萨'];
  const highland = line('青藏线', west), lanzhou = line('兰新线', west.slice(0, 2)), qinghai = line('兰青线', west.slice(1, 4));
  assert.deepEqual(sections(path(west.slice().reverse(), Array(4).fill(highland)),
    path(west, [lanzhou, qinghai, qinghai, highland])),
  [['拉萨', '西宁', '青藏线'], ['西宁', '河口南', '兰青线'], ['河口南', '兰州', '兰新线']]);
});
