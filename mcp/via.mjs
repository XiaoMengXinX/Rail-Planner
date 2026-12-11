// Confirmed timetable stretches for required lines, and the bounded single-line search built around those stretches.
import {addDays} from '../web/dates.mjs';
import {dateDay, operates, remainingBound, typeMask} from '../web/router.mjs';
import {lineKey} from './geogv.mjs';
import {ORDER, dominates, journeyKey} from './options.mjs';

const DAY = 1440;
// Candidate runs composed at most, a few searches each.
export const VIA_CANDIDATES = 120;
// Boarding and alighting stops a run tries, each try a few searches.
const STOP_CHOICES = 3;
// The searches composing via options count as one search for what checks leaves out.
export const VIA_PAIR = 'via';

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
        if (!keys.has(name)) keys.set(name, lineKey(name));
        const key = keys.get(name);
        if (!byLine.has(key)) byLine.set(key, {name, trains: new Map()});
        const {trains} = byLine.get(key);
        if (!trains.has(index)) trains.set(index, []);
        const ranges = trains.get(index), last = ranges.at(-1);
        if (last?.[1] === stop) last[1] = stop + 1;
        else if (last?.[1] !== stop + 1) ranges.push([stop, stop + 1]);
      }
    });
  }
  stretchCache.set(timetable, byLine);
  return byLine;
}

// A router result moved by `days` relative to the query date.
const shifted = (result, days) => !days ? result : {...result,
  departure: result.departure + days * DAY, arrival: result.arrival + days * DAY,
  legs: result.legs.map(leg => ({...leg, originDay: leg.originDay + days,
    departure: leg.departure + days * DAY, arrival: leg.arrival + days * DAY}))};

// Router searches in minutes from midnight of the query date. The router's window of first boardings lies within
// one day, so a window running into the next day is searched day by day.
function searches(timetable, base) {
  // The shortest journey from `from` to `to` boarding in [start, last] and arriving before `deadline`.
  const shortest = (from, to, start, last, deadline, maxTransfers) => {
    let best = null;
    if (start > last || maxTransfers < 0) return best;
    for (let day = Math.floor(start / DAY); day * DAY <= last; day++) {
      const offset = day * DAY, begin = Math.max(start, offset) - offset, until = Math.min(last - offset, DAY - 1);
      if (deadline <= offset + begin) break;
      const result = timetable.search({...base, from, to, maxTransfers, date: addDays(base.date, day), startMinute: begin,
        lastMinute: until, arrivalDate: addDays(base.date, Math.floor((deadline - 1) / DAY)), endMinute: (deadline - 1) % DAY});
      if (result.found && (!best || result.arrival + offset < best.arrival)) best = shifted(result, day);
    }
    return best;
  };
  return {
    // The latest-leaving journey that arrives before `deadline`. Each step leaves strictly later, so it ends.
    latest(from, to, start, last, deadline, maxTransfers) {
      let best = shortest(from, to, start, last, deadline, maxTransfers);
      for (let later = best; later; later = shortest(from, to, best.departure + 1, last, deadline, maxTransfers)) best = later;
      return best;
    },
    // The earliest-arriving journey boarding within a day of `start`. Each step arrives strictly earlier.
    earliest(from, to, start, deadline, maxTransfers) {
      let best = shortest(from, to, start, start + DAY - 1, deadline, maxTransfers);
      for (let earlier = best; earlier; earlier = shortest(from, to, start, start + DAY - 1, best.arrival, maxTransfers)) best = earlier;
      return best;
    },
  };
}

export function viaTrains(timetable, via, types) {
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

function betweenEndpoints(network, legs, from, to) {
  return legs.every(({trainIndex, board, alight}, i) => {
    const stops = network.trains[trainIndex].s;
    const first = board + (i === 0 ? 1 : 0), end = alight + (i === legs.length - 1 ? 0 : 1);
    for (let stop = first; stop < end; stop++) {
      if (stops[stop][0] === from || stops[stop][0] === to) return false;
    }
    return true;
  });
}

// Options {origin, destination, result, leave, reach} riding `request.via` on one of `trains` (viaTrains), each with
// a router result, best first by `request.rank`. `seeds` are options found otherwise that ride the line, such as
// plain searches find. The caller passes back, through next(), whether the option given out last passed its checks.
//
// Runs of candidate trains go by the best they could make: the router's lower bounds on the minutes from an origin
// to the boarding stop and from the alighting stop to a destination, walks included and waiting left out, rule out
// the runs that cannot be reached in time and order the rest by their earliest arrival or shortest duration. A
// composed option is given out once no run still to compose could match it. An option that fails its checks puts
// its run back, to be composed again around what the checks left out.
export function* viaOptions(timetable, request, trains, checks, notes, seeds) {
  const {network} = timetable;
  const {date, leaveAfter, leaveBefore, arriveBefore, destinations, minTransfer, maxTransfers, via, rank} = request;
  // The first train must leave on the query date, as the router's window of first boardings is that day.
  const origins = request.origins.filter(origin => leaveAfter + origin.minutes < DAY);
  const types = typeMask(request.types);
  if (!origins.length) return;
  const queryDay = dateDay(date);
  const search = searches(timetable, {date, minTransfer, mode: 'fastest', types: request.types, cityTransfer: request.cityTransfer,
    cityPairs: request.cityPairs});
  const boundTo = station => remainingBound(network, station, 'fastest', types, request.cityTransfer, request.cityPairs);
  const toEnd = destinations.map(destination => boundTo(destination.id));
  const atOrigin = new Map(origins.map(origin => [origin.id, origin]));
  const atDestination = new Map(destinations.map(destination => [destination.id, destination]));
  // Minutes a change takes walking from one station to another, as the router allows them; false when it may not.
  const walk = (from, to) => request.cityTransfer === null ? false : request.cityPairs?.[`${from}-${to}`] ?? request.cityTransfer;
  // Where a way to boarding at `station`, or on from leaving a train there, changes: at the station itself, taking
  // minTransfer, or at a neighbouring station a walk away. The router neither starts nor ends a journey with a walk,
  // so an end of the journey (`end`) is never that neighbour.
  const joins = (station, toward, end) => [[station, minTransfer], ...network.sameCity[station].filter(other => other !== end)
    .map(other => [other, toward ? walk(other, station) : walk(station, other)]).filter(([, gap]) => gap !== false)];
  // Least minutes from the origins to boarding at `station`, access included, and from leaving a train there to
  // reaching a destination, egress included.
  const fromOrigins = station => Math.min(...origins.flatMap(origin => joins(station, true, origin.id)
    .map(([other, gap]) => origin.minutes + boundTo(other)[origin.id] + gap)));
  const toDestinations = station => Math.min(...destinations.flatMap((destination, i) => joins(station, false, destination.id)
    .map(([other, gap]) => gap + toEnd[i][other] + destination.minutes)));

  // Whether a ride boarding at stop `board` and alighting at stop `alight` rides the line from `first` on and
  // goes somewhere: a train may call at a station twice.
  const rides = (stops, first, board, alight) => alight > Math.max(first, board) && stops[alight][0] !== stops[board][0];
  // Each run keeps a few boarding and alighting stops, best by the bounds first: bounds leave out waiting, so the
  // stop they favour may have no way there in time where the next one has.
  const runs = [];
  for (const [index, ranges] of trains) {
    const stops = network.trains[index].s;
    for (const [first, last] of ranges) {
      // Any boarding stop up to the line's last stop and alighting stop after its first still rides part of it. A
      // destination the train calls at after the line begins ends the ride, the one it reaches best, and boarding
      // comes before it; an origin it calls at is taken over any other boarding stop.
      const earliestReach = stop => stops[stop][1] + (atDestination.get(stops[stop][0])?.minutes ?? toDestinations(stops[stop][0]));
      const latestLeave = stop => stops[stop][2] - (atOrigin.get(stops[stop][0])?.minutes ?? fromOrigins(stops[stop][0]));
      const ranked = (candidates, key) => candidates.filter(stop => Number.isFinite(key(stop))).sort((a, b) => key(a) - key(b));
      const [ending] = ranked([...stops.keys()].filter(stop => stop > first && atDestination.has(stops[stop][0])), earliestReach);
      const boardable = [...Array(ending === undefined ? last : Math.min(last, ending)).keys()]
        .filter(stop => stops[stop][2] >= 0 && stops[stop][0] !== stops[ending]?.[0]);
      // Times count from midnight of the day the train starts, so a stop's clock time on the query date is the
      // remainder of a day.
      const atOrigins = boardable.filter(stop => {
        const origin = atOrigin.get(stops[stop][0]), leave = stops[stop][2] % DAY - origin?.minutes;
        return origin && leave >= leaveAfter && leave <= leaveBefore;
      });
      const boards = ranked(atOrigins.length ? atOrigins : boardable, stop => -latestLeave(stop)).slice(0, STOP_CHOICES);
      if (!boards.length) continue;
      const alights = ending !== undefined ? [ending]
        : ranked([...stops.keys()].filter(stop => stop > Math.max(first, Math.min(...boards))), earliestReach).slice(0, STOP_CHOICES);
      // The best each day's ride could make over the pairs of these stops it can take.
      const best = new Map();
      for (const board of boards) {
        for (const alight of alights.filter(alight => rides(stops, first, board, alight))) {
          const origin = atOrigin.get(stops[board][0]), destination = atDestination.get(stops[alight][0]);
          // A way to the boarding stop and a way on from the alighting stop each take a transfer.
          if ((origin ? 0 : 1) + (destination ? 0 : 1) > maxTransfers) continue;
          const reachBoard = stops[board][2] - latestLeave(board), leaveAlight = earliestReach(alight) - stops[alight][1];
          // Boarding at an origin leaves it within the window on the query date, as startTo requires: the train started
          // that day or, calling there on a later day of its run, that many days before.
          const originDay = -Math.floor(stops[board][2] / DAY);
          const [firstDay, lastDay] = origin ? [originDay, originDay]
            : [Math.ceil((leaveAfter + reachBoard - stops[board][2]) / DAY), Math.floor((arriveBefore - 1 - stops[board][2]) / DAY)];
          for (let day = firstDay; day <= lastDay; day++) {
            const departure = stops[board][2] + day * DAY, arrival = stops[alight][1] + day * DAY;
            if (origin && (departure - reachBoard < leaveAfter || departure - reachBoard > leaveBefore)) continue;
            const earliest = arrival + leaveAlight;
            if (earliest >= arriveBefore) continue;
            const leave = Math.min(departure - reachBoard, leaveBefore);
            const bound = rank === 'duration' ? earliest - leave : earliest;
            if (!(best.get(day) <= bound)) best.set(day, bound);
          }
        }
      }
      for (const [day, bound] of best) runs.push({index, first, boards, alights, day, best: bound});
    }
  }
  runs.sort((a, b) => a.best - b.best);

  // The way to the boarding stop that leaves latest, possibly ending with a walk to it, for a ride boarding at
  // `departure`; null when no origin has one. `transfers` are left for the way on.
  const startTo = (boardStation, departure, transfers) => {
    if (atOrigin.has(boardStation)) {
      const origin = atOrigin.get(boardStation), leave = departure - origin.minutes;
      return leave >= leaveAfter && leave <= leaveBefore && departure < DAY ? {origin, before: null} : null;
    }
    return origins.flatMap(origin => joins(boardStation, true, origin.id).map(([target, gap]) => ({origin,
      before: search.latest(origin.id, target, leaveAfter + origin.minutes, Math.min(leaveBefore + origin.minutes, DAY - 1),
        departure - gap + 1, maxTransfers - 1 - transfers)})))
      .filter(({before}) => before)
      .sort((a, b) => (b.before.departure - b.origin.minutes) - (a.before.departure - a.origin.minutes)
        || a.before.transfers - b.before.transfers)[0] ?? null;
  };
  // The way on from the alighting stop that arrives earliest, possibly starting with a walk from it.
  const finishFrom = (alightStation, arrival, transfers, origin) => atDestination.has(alightStation)
    ? {destination: atDestination.get(alightStation), after: null}
    : destinations.filter(destination => destination.id !== origin.id).flatMap(destination => joins(alightStation, false, destination.id)
      .map(([source, gap]) => ({destination, after: search.earliest(source, destination.id, arrival + gap,
        arriveBefore - destination.minutes, maxTransfers - transfers - 1)})))
      .filter(({after}) => after)
      .sort((a, b) => (a.after.arrival + a.destination.minutes) - (b.after.arrival + b.destination.minutes)
        || a.after.transfers - b.after.transfers)[0] ?? null;
  // The legs of a run, trying its boarding stops and then its alighting stops in order until both ways are found.
  const compose = ({index, first, boards, alights, day}) => {
    const stops = network.trains[index].s;
    for (const board of boards) {
      const usable = alights.filter(alight => rides(stops, first, board, alight));
      if (!usable.length) continue;
      const departure = stops[board][2] + day * DAY;
      const start = startTo(stops[board][0], departure, atDestination.has(stops[usable[0]][0]) ? 0 : 1);
      if (!start) continue;
      const used = start.before ? start.before.transfers + 1 : 0;
      for (const alight of usable) {
        const arrival = stops[alight][1] + day * DAY;
        const finish = finishFrom(stops[alight][0], arrival, used, start.origin);
        if (!finish || finish.destination.id === start.origin.id) continue;
        const ride = {trainIndex: index, board, alight, originDay: day, departure, arrival,
          km: network.trains[index].d === false ? null : stops[alight][3] - stops[board][3]};
        const legs = [...start.before?.legs ?? [], ride, ...finish.after?.legs ?? []];
        // Riding the train itself to or from the line in a separate leg would count it twice; another run covers it.
        if (legs.some((leg, i) => i && leg.trainIndex === legs[i - 1].trainIndex && leg.originDay === legs[i - 1].originDay)) continue;
        if (!betweenEndpoints(network, legs, start.origin.id, finish.destination.id)) continue;
        return {legs, start, finish};
      }
    }
    return null;
  };

  const rangesByTrain = new Map(trains);
  const pool = seeds.filter(({origin, destination, result: {legs}}) =>
    betweenEndpoints(network, legs, origin.id, destination.id) &&
    legs.some(({trainIndex, board, alight}) => rangesByTrain.get(trainIndex)?.some(([first, last]) => board < last && alight > first)))
    .map(option => ({...option, runs: []}));
  const accepted = [];
  const seen = new Map(pool.map(option => [journeyKey(option), option]));
  const queue = [...runs];
  const measure = option => rank === 'duration' ? option.reach - option.leave : option.reach;
  // Puts runs back in their place by `best`, to be composed again.
  const requeue = runs => {
    for (const run of runs) {
      const at = queue.findIndex(other => other.best > run.best);
      queue.splice(at < 0 ? queue.length : at, 0, {...run, retry: true});
    }
  };
  // Gives out the pool's options that no run still to compose could match, best first, skipping those an accepted
  // option dominates. A rejected option's runs go back to be composed again around what the checks learnt, and
  // giving out stops, as one of them may now compose a better option than the rest of the pool. An option some
  // train of which the checks have since left out goes back the same way, unasked.
  function* release() {
    pool.sort(ORDER[rank]);
    while (pool.length && measure(pool[0]) < (queue[0]?.best ?? Infinity)) {
      const option = pool.shift();
      if (accepted.some(other => dominates(other, option))) continue;
      checks.install(network, VIA_PAIR);
      if (!option.result.legs.every(leg => operates(network, network.trains[leg.trainIndex], queryDay + leg.originDay))) {
        requeue(option.runs);
        return;
      }
      if (yield option) {
        accepted.push(option);
      } else {
        requeue(option.runs);
        return;
      }
    }
  }
  let tried = 0;
  while (queue.length || pool.length) {
    yield* release();
    if (!queue.length) continue;
    const run = queue.shift();
    checks.install(network, VIA_PAIR);
    const train = network.trains[run.index];
    if (!operates(network, train, queryDay + run.day)) continue;
    // Runs composed again after a failed check do not count, so a rejection near the end still gets its retry.
    if (!run.retry && tried++ === VIA_CANDIDATES) {
      notes.add(`经过“${via}”的车次较多，只比较了最有希望的 ${VIA_CANDIDATES} 个车次区段`);
      queue.splice(0, queue.length, ...queue.filter(other => other.retry));
      continue;
    }
    const composed = compose(run);
    if (!composed) continue;
    const {legs, start, finish} = composed;
    const kms = legs.map(leg => leg.km);
    const result = {found: true, legs, departure: legs[0].departure, arrival: legs.at(-1).arrival,
      journeyMinutes: legs.at(-1).arrival - legs[0].departure, km: kms.includes(null) ? null : kms.reduce((a, b) => a + b, 0),
      transfers: legs.length - 1};
    const option = {origin: start.origin, destination: finish.destination, result, runs: [run],
      leave: result.departure - start.origin.minutes, reach: result.arrival + finish.destination.minutes};
    // Two runs on the line can compose the same option; should it fail, both are composed again.
    const known = seen.get(journeyKey(option));
    if (known) known.runs.push(run);
    else {
      seen.set(journeyKey(option), option);
      pool.push(option);
    }
  }
}
