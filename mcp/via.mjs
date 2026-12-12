import {typeMask} from '../web/router.mjs';
import {lineKey, lineKeys} from './geogv.mjs';

const stretchCache = new WeakMap();
// Adjacent stops can span several parts. Coverage requires a ridden section on a confirmed line.
function lineStretches(timetable) {
  if (stretchCache.has(timetable)) return stretchCache.get(timetable);
  const byLine = new Map(), keys = new Map();
  for (const index of timetable.network.trains.keys()) {
    timetable.stopLines(index).forEach((parts, stop) => {
      for (const {from, to, lines} of parts) {
        if (from === to || lines.length !== 1) continue;
        const [name] = lines;
        if (name === '未收录线路') continue;
        if (!keys.has(name)) keys.set(name, lineKeys(name));
        for (const key of keys.get(name)) {
          if (!byLine.has(key)) byLine.set(key, {name, trains: new Map()});
          const {trains} = byLine.get(key);
          if (!trains.has(index)) trains.set(index, []);
          const ranges = trains.get(index), last = ranges.at(-1);
          if (last?.[1] === stop) last[1] = stop + 1;
          else if (last?.[1] !== stop + 1) ranges.push([stop, stop + 1]);
        }
      }
    });
  }
  stretchCache.set(timetable, byLine);
  return byLine;
}

function viaTrains(timetable, via, types) {
  const lines = lineStretches(timetable), key = lineKey(via);
  const allowed = typeMask(types);
  const trains = [...lines.get(key)?.trains ?? []].filter(([index]) => timetable.network.trains[index].type & allowed);
  if (trains.length) return trains;
  const similar = [...lines].filter(([other]) => other !== key && other.includes(key))
    .slice(0, 8).map(([, {name}]) => name);
  throw new Error(`时刻表中无法确认有所选类型的车次经过“${via}”${similar.length
    ? `，相近线路：${similar.join('、')}` : '，请检查线路名和车型'}`);
}

// Line membership for each adjacent pair of stops, before any departure dates are considered.
export function viaCoverage(timetable, lines, types) {
  const byTrain = new Map();
  lines.forEach((line, i) => {
    const bit = 1n << BigInt(i);
    for (const [index, ranges] of viaTrains(timetable, line, types)) {
      if (!byTrain.has(index)) byTrain.set(index, Array(timetable.network.trains[index].s.length - 1).fill(0n));
      const sections = byTrain.get(index);
      for (const [first, last] of ranges) {
        for (let stop = first; stop < last; stop++) sections[stop] |= bit;
      }
    }
  });
  return {all: (1n << BigInt(lines.length)) - 1n, byTrain};
}
