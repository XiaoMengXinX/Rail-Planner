import assert from 'node:assert/strict';
import test from 'node:test';
import {indexExtensions, indexFamilies} from '../mcp/geogv-topology.mjs';

const catalog = (name, stops, type) => ({name, stations: stops.map(s => [s]), type});

test('separating namesakes requires independent evidence from stations, geography and type', () => {
  const stations = {甲: {location: '河北省 唐山市'}, 乙: {location: '江苏省 南京市'}, 丙: {location: '河北省 保定市'}};
  const parent = catalog('东西线', ['甲'], '快速铁路');
  const family = (stops, type = '普速铁路') => {
    const section = catalog('东西线南段', stops, type);
    return indexFamilies([section, parent], stations).get(section.name);
  };
  assert.equal(family(['乙']), '东西线南段');
  assert.equal(family(['甲', '乙']), '东西线');
  assert.equal(family(['丙']), '东西线');
  assert.equal(family(['丁']), '东西线');
  assert.equal(family(['乙'], '快速铁路'), '东西线');
});

test('a shared approach needs a complete, unambiguous reverse itinerary', () => {
  const branch = {name: '甲线', stations: ['A', 'B', 'C', 'D']};
  const main = {name: '乙线', stations: ['A', 'B', 'C']};
  const parallel = {...main, name: '丙线'};
  const lines = [catalog('甲线', ['C', 'D']), catalog('乙线', main.stations), catalog('丙线', main.stations)];
  const route = (stations, labels) => stations.map((station, i) => ({station, line: i ? labels[i - 1] : null}));
  const forward = route(branch.stations, [branch, branch, branch]);
  const reverse = line => route(['D', 'C', 'B', 'A'], [branch, line, line]);
  const match = (...routes) => indexExtensions([forward, ...routes], lines)(branch, 'A', 'B');
  assert.equal(match(reverse(main)), '乙线');
  assert.equal(match(reverse(main), reverse(main)), '乙线');
  assert.equal(match(reverse(main), reverse(parallel)), undefined);
  assert.equal(match(reverse(main), reverse(branch)), undefined);
  assert.equal(match(route(['C', 'B', 'A'], [main, main])), undefined);
  assert.equal(match(route(['A', 'B', 'C', 'D'], [main, main, branch])), undefined);
  assert.equal(match(route(['D', 'C', 'B', 'A'], [branch, branch, main])), undefined);
  assert.equal(indexExtensions([forward, reverse(main)], [lines[0], catalog('乙线', ['A', 'C', 'B'])])(branch, 'A', 'B'), undefined);
});
