import assert from 'node:assert/strict';
import test from 'node:test';
import {applyTicketTimes} from '../mcp/ticket-times.mjs';
import {createNetwork, dateDay, operates} from '../web/router.mjs';

const date = '2026-12-14', f = 20261214;
const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const ticket = (departure, arrival) => ({status: '预订', departure: clock(departure), arrival: clock(arrival),
  duration: `${Math.floor((arrival - departure) / 60)}:${String((arrival - departure) % 60).padStart(2, '0')}`});
function offlineOf(stops) {
  const network = createNetwork({stations: stops.map((_, i) => [`站${i}`]), rules: [[1, 1]],
    trains: [{id: 0, n: 'G1', c: ['G1'], f, t: f, r: 0, s: stops.map(([arrival, departure, km], i) => [i, arrival, departure, km, '', 0])}]});
  return {network, name: i => network.stations[i][0], sections: () => [], searchFor: async () => () => ({found: false})};
}
const runs = network => network.trains.map(train => [Boolean(train.ticketOnly), train.s.length, operates(network, train, dateDay(date))]);

test('ticket times match the offline run whatever the searches installed on the shared network', async () => {
  const offline = offlineOf([[480, 480, 0], [540, 542, 50], [600, -1, 100]]);
  const answers = [{from: 0, to: 2, date, rows: {G1: ticket(481, 600)}}];
  const before = runs((await applyTicketTimes(offline, answers)).network);
  offline.network.serviceCalendars.set('G1', {code: 'G1', excluded: true, days: {}});
  assert.deepEqual(runs((await applyTicketTimes(offline, answers)).network), before);
  assert.deepEqual(before, [[false, 3, false], [false, 3, true]]);
});

test('another section confirmed on a split run rebuilds the network', async () => {
  const offline = offlineOf([[480, 480, 0], [540, 542, 30], [600, 602, 60], [660, -1, 90]]);
  const first = [{from: 0, to: 3, date, rows: {G1: ticket(480, 595)}}];
  // 站0→站1 keeps the offline clocks; it adds a section all the same.
  const second = [...first, {from: 0, to: 1, date, rows: {G1: ticket(480, 540)}}];
  const [a, b] = await Promise.all([applyTicketTimes(offline, first), applyTicketTimes(offline, second)]);
  assert.deepEqual(b.network.trains.filter(train => train.kept).map(train => train.kept), [[0, 3], [0, 1]]);
  assert.notEqual(a.changes, b.changes);
  assert.equal(await applyTicketTimes(offline, second.slice(1)), null);
  assert.equal(await applyTicketTimes(offline, second, undefined, b.changes), null);
});

test('runs corrected on several dates all leave the offline record on those dates', async () => {
  const next = '2026-12-15';
  const network = createNetwork({stations: [['站0'], ['站1']], rules: [[1, 1]],
    trains: [{id: 0, n: 'G1', c: ['G1'], f, t: 20261215, r: 0, s: [[0, 480, 480, 0, '', 0], [1, 540, -1, 50, '', 0]]}]});
  const offline = {network, name: i => network.stations[i][0], sections: () => [], searchFor: async () => () => ({found: false})};
  const answers = [date, next].map(day => ({from: 0, to: 1, date: day, rows: {G1: ticket(480, 550)}}));
  const updated = (await applyTicketTimes(offline, answers)).network;
  assert.deepEqual([date, next].map(day => operates(updated, updated.trains[0], dateDay(day))), [false, false]);
  assert.equal(updated.trains.filter(train => train.source === 0).length, 2);
});
