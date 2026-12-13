import assert from 'node:assert/strict';
import test from 'node:test';
import {fareMatcher} from '../mcp/fare-lines.mjs';
import {linesByStop, mergeSections, routeByStop} from '../mcp/geogv.mjs';
import {planTrip} from '../mcp/planner.mjs';
import {createNetwork, searchWindow} from '../web/router.mjs';

const date = '2026-12-13';
const stop = (id, time, km = id * 10) => [id, time, time, km, '', 0];
// `passes` lists, for each pair of adjacent stops, the stations the train passes between them without stopping.
const service = (number, stops, lines = [], passes = []) => ({
  id: number, n: `G${number}`, c: [`G${number}`], f: 20261213, t: 20261213, r: 0, s: stops, lines, passes,
});

function plan(stationCount, trains, changes = {}, groups = []) {
  const network = createNetwork({stations: Array.from({length: stationCount}, (_, i) => [`站${i}`]), rules: [[1, 1]], trains, groups});
  const name = i => network.stations[i][0];
  const stopLines = i => trains[i].s.slice(1).map(([to], j) => (trains[i].lines[j] ?? [])
    .map(part => ({from: name(trains[i].s[j][0]), to: name(to), ...part})));
  const route = id => {
    const train = trains.find(other => other.id === id);
    return train.s.flatMap(([station], j) => [...j ? train.passes[j - 1] ?? [] : [], name(station)]).map(station => ({station}));
  };
  const stopPasses = i => routeByStop(trains[i].s.map(([station]) => name(station)), route(trains[i].id))
    .map(nodes => nodes.slice(1).map(node => node.station));
  const timetable = {network, name, stopLines, route, stopPasses, sections: (i, board = 0, alight) => mergeSections(stopLines(i).slice(board, alight).flat()),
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
  const first = {name: '甲线', stations: ['站0', '折返点']};
  const second = {name: '乙线', stations: ['站0', '站2']};
  const start = {station: '站0', line: null};
  const end = {station: '站2', line: second};
  const trains = [
    service(1, [stop(0, 480), stop(2, 510)], linesByStop(['站0', '站2'], null, 'G1', [
      start, {station: '站0', line: first}, end,
    ], fareMatcher())),
    service(2, [stop(0, 480), stop(2, 530)], linesByStop(['站0', '站2'], null, 'G1', [
      start, {station: '折返点', line: first}, {station: '站0', line: first}, end,
    ], fareMatcher())),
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
  const east = '海南环岛高速线东段', west = '海南环岛高速线西段';
  const trains = [
    service(1, [stop(0, 480), stop(1, 510)], [[{lines: [west]}]]),
    service(2, [stop(0, 480), stop(1, 530)], [[{lines: [east]}]]),
  ];
  for (const [line, expected] of [['海南环岛高铁', 'G1'], [east, 'G2'], [west, 'G1']]) {
    const {options} = await plan(2, trains, {scope: [line], alternatives: 0, via: undefined});
    assert.equal(options[0].legs[0].train, expected);
    assert.equal((await plan(2, trains, {via: line})).options[0].legs[0].train, expected);
  }
  assert.deepEqual((await plan(2, trains, {via: [west, east]})).options, []);
  for (const request of [{scope: ['海南环线'], via: undefined}, {via: '海南环线'}]) {
    await assert.rejects(plan(2, trains, request), /没有线路“海南环线”，相近线路：海南环岛高速线西段、海南环岛高速线东段/);
  }
});

test('a route line no table is known for takes the table at its distance, else keeps its own name', async () => {
  const sections = km => {
    const line = {name: '龙烟泉双段', stations: ['泉眼', '双阳'], km: [0, km]};
    return linesByStop(line.stations, null, 'V3571', line.stations.map((station, i) => ({station, line: i ? line : null})), fareMatcher())[0];
  };
  assert.deepEqual(sections(41)[0].lines, ['长双烟线']);
  const jilin = sections(30);
  assert.deepEqual(jilin[0].lines, ['龙烟泉双段']);
  const train = service(1, [stop(0, 480), stop(1, 520)], [jilin]);
  await assert.rejects(plan(2, [train], {via: '龙烟线'}), /没有线路“龙烟线”/);
});

test('a name the map uses for a fare-table line serves via and lines', async () => {
  const trains = [service(1, [stop(0, 480), stop(1, 540)], [[{lines: ['沪宁高速线']}]])];
  assert.equal((await plan(2, trains, {via: '沪宁城际'})).options[0].legs[0].train, 'G1');
  assert.equal((await plan(2, trains, {scope: ['沪宁城际'], alternatives: 0, via: undefined})).options[0].legs[0].train, 'G1');
});

test('sections of no known line pass a line scope, and pass 城际 for C and S trains only', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(1, 500)], [[{lines: ['未收录线路']}]]),
    {...service(2, [stop(0, 480), stop(1, 530)], [[{lines: ['未收录线路']}]]), n: 'C2', c: ['C2']},
    service(3, [stop(0, 480), stop(1, 560)], [[{lines: ['甲线']}]]),
  ];
  const first = async scope => (await plan(2, trains, {scope, types: 'GC', alternatives: 0, via: undefined})).options[0].legs[0].train;
  assert.equal(await first(['甲线']), 'G1');
  assert.equal(await first(['城际']), 'C2');
});

test('a train class written as a line points to trainTypes', async () => {
  const trains = [service(1, [stop(0, 480), stop(1, 540)], [[{lines: ['甲线']}]])];
  for (const request of [{scope: ['高铁'], via: undefined}, {via: '普速'}, {via: '城际'}]) {
    await assert.rejects(plan(2, trains, request), /是车型，不是线路名。按车型筛选用 trainTypes/);
  }
});

test('options outside the lines alone carry no gains over options that do not exist', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(3, 540)], [[{lines: ['丙线']}]]),
    service(2, [stop(1, 480), stop(2, 540)], [[{lines: ['乙线']}]]),
  ];
  const {options} = await plan(4, trains, {scope: ['乙线'], alternatives: 1, via: undefined});
  assert.deepEqual(options.map(option => [option.legs[0].train, option.inScope, option.gains]), [['G1', false, undefined]]);
});

test('a required station counts when a ridden train passes it, stopping there or not', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(2, 520)], [], [['站1']]),
    service(2, [stop(0, 480), stop(1, 500), stop(2, 530)]),
    service(3, [stop(0, 490), stop(2, 510)]),
  ];
  const passing = await plan(3, trains.slice(0, 3), {via: undefined, viaStations: [{id: 1}], maxTransfers: 0});
  assert.deepEqual(passing.options.map(o => o.legs[0].train), ['G1']);
  assert.deepEqual(passing.viaStations, [{station: '站1', transfer: false}]);
  const stopping = await plan(3, trains.slice(1, 3), {via: undefined, viaStations: [{id: 1}], maxTransfers: 0});
  assert.deepEqual(stopping.options.map(o => o.legs[0].train), ['G2']);
  const beyond = await plan(3, [trains[2], service(4, [stop(0, 470), stop(2, 500), stop(1, 520)])],
    {via: undefined, viaStations: [{id: 1}], maxTransfers: 0});
  assert.deepEqual(beyond.options, []);
});

test('a transfer station needs a change of trains there, also across a station change', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(1, 510), stop(3, 530)]),
    service(2, [stop(0, 480), stop(1, 500)]),
    service(3, [stop(1, 520), stop(3, 560)]),
  ];
  const {options} = await plan(4, trains, {via: undefined, viaStations: [{id: 1, transfer: true}], limit: 3});
  assert.deepEqual(options.map(o => o.legs.map(leg => leg.train)), [['G2', 'G3']]);
  const walking = [
    service(4, [stop(0, 480), stop(1, 500), stop(3, 560)]),
    service(5, [stop(2, 520), stop(3, 540)]),
  ];
  for (const viaStations of [[{id: 1, transfer: true}], [{id: 2, transfer: true}]]) {
    const changed = await plan(4, walking, {via: undefined, viaStations, cityTransfer: 10}, [[1, 2]]);
    assert.deepEqual(changed.options.map(o => o.legs.map(leg => leg.train)), [['G4', 'G5']]);
  }
  const fixed = await plan(4, walking, {via: undefined, viaStations: [{id: 1, transfer: true}]}, [[1, 2]]);
  assert.deepEqual(fixed.options, []);
});

test('required stations combine with required lines and cannot be an end of the journey', async () => {
  const trains = [
    service(1, [stop(0, 480), stop(1, 500), stop(2, 520)], [[{lines: ['甲线']}], [{lines: ['乙线']}]]),
    service(2, [stop(0, 485), stop(2, 515)], [[{lines: ['甲线']}, {lines: ['乙线']}]]),
  ];
  const {options} = await plan(3, trains, {viaStations: [{id: 1}], maxTransfers: 0});
  assert.deepEqual(options.map(o => o.legs[0].train), ['G1']);
  await assert.rejects(plan(3, trains, {viaStations: [{id: 2}]}), /不能同时是出发站或到达站/);
});

test('getting off and back on the same train does not count as changing trains', async () => {
  const trains = [service(1, [stop(0, 480), [1, 500, 530, 10, '', 0], stop(2, 560)])];
  const {options} = await plan(3, trains, {via: undefined, viaStations: [{id: 1, transfer: true}]});
  assert.deepEqual(options, []);
  const moved = [service(2, [stop(0, 480), stop(1, 500), stop(2, 540), stop(3, 570)])];
  const changed = await plan(4, moved, {via: undefined, viaStations: [{id: 1, transfer: true}], cityTransfer: 10}, [[1, 2]]);
  assert.deepEqual(changed.options, []);
  // Leaving a train for a faster one and getting back on it further on only collects a change at the station where it
  // is caught up with. A required line ridden in between counts: a loop train caught up with across a cut-off line.
  const overtaken = [service(5, [stop(0, 480), stop(1, 500), stop(2, 600), stop(3, 640)]),
    service(6, [stop(1, 520), stop(2, 560)], [[{lines: ['甲线']}]])];
  assert.deepEqual((await plan(4, overtaken, {via: undefined, viaStations: [{id: 2, transfer: true}]})).options, []);
  const across = await plan(4, overtaken, {via: '甲线'});
  assert.deepEqual(across.options.map(o => o.legs.map(leg => leg.train)), [['G5', 'G6', 'G5']]);
  // Records split from one run by ticket times share train.run.
  const split = [{...service(3, [stop(0, 480), stop(1, 500)]), run: 7}, {...service(4, [stop(1, 520), stop(2, 540)]), run: 7}];
  assert.deepEqual((await plan(3, split, {via: undefined, viaStations: [{id: 1, transfer: true}]})).options, []);
  assert.equal((await plan(3, split, {via: undefined, viaStations: [{id: 1}]})).options.length, 1);
});
