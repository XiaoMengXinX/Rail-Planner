import {typeMask} from '../web/router.mjs';
import {lineKeys, similarLines, wantedKeys} from './fare-lines.mjs';

const stretchCache = new WeakMap();
// Every line name the trains run on, by lineKeys, with the stop ranges each train rides on it. Adjacent stops can
// span several parts.
function lineStretches(timetable) {
  if (stretchCache.has(timetable)) return stretchCache.get(timetable);
  const byLine = new Map(), keys = new Map();
  for (const index of timetable.network.trains.keys()) {
    timetable.stopLines(index).forEach((parts, stop) => {
      for (const {from, to, lines} of parts) {
        for (const name of lines) {
          if (name === '未收录线路') continue;
          if (!keys.has(name)) keys.set(name, lineKeys(name));
          for (const key of keys.get(name)) if (!byLine.has(key)) byLine.set(key, {name, trains: new Map()});
        }
        // Only a stretch on one known line confirms riding it.
        if (from === to || lines.length !== 1 || lines[0] === '未收录线路') continue;
        for (const key of keys.get(lines[0])) {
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

// Whether trains run on a line by this name, as the sections of plan_trip and train_schedule show it.
export const runsOn = (timetable, name) => wantedKeys(name).some(key => lineStretches(timetable).has(key));

// Words for train classes, which trainTypes filters by code. lines takes 城际 for lines named …城际 before this.
const TRAIN_CLASSES = new Set(['高铁', '高速', '高速铁路', '动车', '动车组', '城际', '城际列车', '普速', '普速列车', '绿皮车']);

// Throws for a line name no train runs on, offering the ones it resembles (similarLines), so that via and lines
// tell a wrong name apart from a line with no fitting train.
export function requireLines(timetable, wanted) {
  const lines = lineStretches(timetable);
  for (const name of wanted) {
    if (TRAIN_CLASSES.has(name.trim())) {
      throw new Error(`“${name}”是车型，不是线路名。按车型筛选用 trainTypes：高铁、动车 "GTKDCS"，城际 "CS"，普速 "ZNV"；`
        + '要求走名为“…城际”的线路时用 lines: ["城际"]');
    }
    if (runsOn(timetable, name)) continue;
    const similar = similarLines(name, [...lines.values()].map(line => line.name));
    throw new Error(`时刻表中没有线路“${name}”${similar.length ? `，相近线路：${similar.join('、')}` : '，可用 line_info 查线路名'}`);
  }
}

function viaTrains(timetable, via, types) {
  requireLines(timetable, [via]);
  const allowed = typeMask(types);
  const lines = lineStretches(timetable);
  const trains = wantedKeys(via).flatMap(key => [...lines.get(key)?.trains ?? []])
    .filter(([index]) => timetable.network.trains[index].type & allowed);
  if (!trains.length) throw new Error(`时刻表中无法确认有所选类型的车次经过“${via}”，请检查车型`);
  return trains;
}

// What a journey must cover, one bit per required line and then per required station, and where it covers it: `byTrain`
// gives each train's adjacent stop pairs the bits they cover, `at` each station the bits covered by changing trains
// there. A train passing a station covers it on the stop pair that reaches it, stopping there or not; a transfer
// station is covered only by changing trains at it, including leaving it for another station or arriving from one.
export function viaCoverage(timetable, lines, stations, types) {
  const byTrain = new Map(), at = new Map();
  const mark = (index, stop, bit) => {
    if (!byTrain.has(index)) byTrain.set(index, Array(timetable.network.trains[index].s.length - 1).fill(0n));
    byTrain.get(index)[stop] |= bit;
  };
  lines.forEach((line, i) => {
    const bit = 1n << BigInt(i);
    for (const [index, ranges] of viaTrains(timetable, line, types)) {
      for (const [first, last] of ranges) {
        for (let stop = first; stop < last; stop++) mark(index, stop, bit);
      }
    }
  });
  stations.forEach(({id, transfer}, i) => {
    const bit = 1n << BigInt(lines.length + i);
    at.set(id, (at.get(id) ?? 0n) | bit);
    if (transfer) return;
    const name = timetable.name(id);
    timetable.network.trains.forEach((train, index) => {
      if (!train.s.some(stop => stop[0] === id) && !timetable.route(train.id)?.some(node => node.station === name)) return;
      timetable.stopPasses(index).forEach((passed, stop) => { if (passed.includes(name)) mark(index, stop, bit); });
    });
  });
  return {all: (1n << BigInt(lines.length + stations.length)) - 1n, byTrain, at};
}
