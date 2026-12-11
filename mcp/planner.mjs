// Door-to-door trip planning over the rail-planner router: several candidate stations at each end, a set of
// non-dominated options in a departure window, then fares, left tickets and line names for the best ones.
import {expandResult} from '../web/router.mjs';
import {searchVerified} from '../web/verified-search.mjs';
import {addDays, formatTime} from '../web/dates.mjs';
import {mapLimited} from './cache.mjs';
import {linesAlong, onNamedLine, outsideSections} from './geogv.mjs';
import {fetchCalendar, leftTickets} from './rail12306.mjs';

const DAY = 1440;
// Searches per requested option (at least three options' worth), shared by all station pairs. The earliest
// arrival can sit several frontier steps away from the first, shortest journey, so every pair gets a floor.
const SEARCHES_PER_OPTION = 6;
const MIN_PAIR_SEARCHES = 8;
const MAX_EXCLUDED = 50;
// Intermediate stops tried for a seat change on board, two 12306 queries each.
export const SEAT_CHANGE_STOPS = 6;

// Minutes relative to midnight of the travel date as "HH:MM", with "(+1)" for the following days.
export const clock = minute => `${formatTime(((minute % DAY) + DAY) % DAY)}${minute >= DAY ? `(+${Math.floor(minute / DAY)})` : ''}`;

// The frontier of journeys between two stations: boarding in [start, last] and arriving before `deadline`,
// none leaving earlier and arriving later than another. The router returns the shortest journey in a window;
// every other frontier journey either arrives before it (so departs before it too) or departs after it (so
// arrives after it too), so the two sides are searched as separate windows. Earlier arrivals go first.
async function frontier(query, {start, last, deadline}, budget, search, notes) {
  const found = [];
  const windows = [[start, deadline]];
  while (windows.length && budget > 0) {
    const [from, until] = windows.pop();
    if (from > last || until <= from) continue;
    budget--;
    let result;
    try {
      result = await search({
        ...query, startMinute: from, lastMinute: last, arrivalDate: addDays(query.date, Math.floor((until - 1) / DAY)), endMinute: (until - 1) % DAY,
      });
    } catch (error) {
      notes.add(`${error.message}，这一时段的方案未能列出，结果可能不全，可稍后重试`);
      continue;
    }
    if (result.verification.rejected) notes.add('部分离线时刻表中的车次经 12306 核验当日停运，已排除');
    if (!result.found) continue;
    found.push(result);
    windows.push([result.departure + 1, until], [from, result.arrival]);
  }
  return found;
}

const sectionsOf = leg => linesAlong(leg.stops.map(stop => stop.station), leg.stops.map(stop => stop.km), leg.stops[0].code);
const outsideOf = (leg, scope) => outsideSections(leg.stops[0].code, sectionsOf(leg), scope);

// What the tickets of a leg allow: 'seats' when a class has seats left, 'waitlist' when none has but one takes
// the waitlist (候补), 'none' otherwise; null when 12306 gives no answer or no seat classes for the train.
const availability = tickets => tickets.error || !tickets.seats.length ? null
  : tickets.seats.some(seat => seat.left !== 0) ? 'seats'
    : tickets.seats.some(seat => seat.waitlist) ? 'waitlist' : 'none';

// A seat change on board for a leg without seats: an intermediate stop, nearest the middle first, where the train
// has seats left both up to it and on from it. Null when none of the stops tried has.
async function seatChange(timetable, date, leg) {
  const last = leg.stops.length - 1, middle = last / 2;
  const stops = leg.stops.map((stop, index) => index).slice(1, -1)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle)).slice(0, SEAT_CHANGE_STOPS);
  for (const index of stops) {
    const parts = await Promise.all([sectionTickets(timetable, date, leg, 0, index), sectionTickets(timetable, date, leg, index, last)]);
    if (parts.every(part => availability(part) === 'seats')) {
      return {at: leg.stops[index].station, parts: parts.map((part, i) => {
        const board = leg.stops[i ? index : 0], alight = leg.stops[i ? last : index];
        return {train: board.code, from: board.station, to: alight.station, depart: clock(board.departure), arrive: clock(alight.arrival),
          minutes: alight.arrival - board.departure, seats: part.seats};
      })};
    }
  }
  return null;
}

// A search for `collect` that keeps to the lines in `scope` and, when tickets are looked up, to legs that can be
// booked: with seats left or, unless `requireTickets`, on the waitlist. With `seatChange`, a direct train
// without seats also passes when a seat change on board finds seats. Trains with no section in scope are left
// out from the start; a code with several timetable records only when none of them has. A train found with a leg
// leaving the scope (outside) or sold out on its leg (soldOut) is excluded, the same way verified-search.mjs
// excludes stopped trains, and the search runs again. The exclusion holds only between the same two stations with
// the same transfer limit: from another candidate station, or ridden through without a change, the train may stay
// in scope or have seats. Without `verify` the offline timetable rules alone decide whether a train runs.
function planSearch(timetable, request, scope, state) {
  const {network} = timetable;
  const inScope = new Set(), outsideAll = new Set();
  if (scope) {
    for (const train of network.trains) {
      const sections = linesAlong(train.s.map(stop => network.stations[stop[0]][0]),
        train.d === false ? undefined : train.s.map(stop => stop[3]), train.c[0]);
      (outsideSections(train.c[0], sections, scope).length === sections.length ? outsideAll : inScope).add(train.c[0]);
    }
    for (const code of inScope) outsideAll.delete(code);
  }
  const route = (query, {outside, soldOut}) => {
    for (const code of [...outsideAll, ...outside, ...soldOut]) network.serviceCalendars.set(code, {code, excluded: true, days: {}});
    return timetable.search(query);
  };
  const run = (query, excluded) => {
    const search = next => route(next, excluded);
    if (request.verify) return searchVerified(network, query, {fetchCalendar, search});
    network.serviceCalendars = new Map();
    const result = search(query);
    return {...(result.found ? expandResult(network, result) : result), verification: {rejected: 0}};
  };
  return async query => {
    const pair = `${query.from}-${query.to}-${query.maxTransfers}`;
    const excluded = {outside: setOf(state.outside, pair), soldOut: setOf(state.soldOut, pair)};
    while (excluded.outside.size + excluded.soldOut.size <= MAX_EXCLUDED) {
      const result = await run(query, excluded);
      if (!result.found) return result;
      const outside = scope ? result.legs.filter(leg => outsideOf(leg, scope).length) : [];
      for (const leg of outside) excluded.outside.add(leg.codes[0]);
      if (outside.length) continue;
      if (request.tickets) {
        const accepted = request.requireTickets ? ['seats'] : ['seats', 'waitlist'];
        const bookable = await Promise.all(result.legs.map(async leg => {
          const state = availability(await sectionTickets(timetable, request.date, leg));
          return state === null || accepted.includes(state)
            || Boolean(request.seatChange && result.legs.length === 1 && await seatChange(timetable, request.date, leg));
        }));
        const soldOut = result.legs.filter((leg, i) => !bookable[i]);
        for (const leg of soldOut) excluded.soldOut.add(leg.codes[0]);
        if (soldOut.length) continue;
      }
      return result;
    }
    throw new Error('被排除的车次过多（线路范围外或无票），请放宽条件后重试');
  };
}

// Excluded train codes by station pair and transfer limit.
function setOf(map, pair) {
  if (!map.has(pair)) map.set(pair, new Set());
  return map.get(pair);
}
const codesIn = map => new Set([...map.values()].flatMap(codes => [...codes]));

const dominates = (a, b) => a.leave >= b.leave && a.reach <= b.reach && a.result.transfers <= b.result.transfers
  && (a.leave > b.leave || a.reach < b.reach || a.result.transfers < b.result.transfers);
// What an option outside the lines offers over the options within them: it arrives earlier than all of those
// leaving no earlier (or none leaves that late), leaves later than all of those arriving no later (or none arrives
// that early), or changes less than those as quick.
function gainsOver(within, option) {
  const later = within.filter(other => other.leave >= option.leave), earlier = within.filter(other => other.reach <= option.reach);
  const arrival = Math.min(...later.map(other => other.reach)), departure = Math.max(...earlier.map(other => other.leave));
  return {
    ...(!later.length ? {lastDeparture: true} : arrival > option.reach && {arrivesEarlierMinutes: arrival - option.reach}),
    ...(!earlier.length ? {firstArrival: true} : departure < option.leave && {leavesLaterMinutes: option.leave - departure}),
    ...(later.some(other => other.reach <= option.reach) && {fewerTransfers: true}),
  };
}
const journeyKey = option => option.result.legs.map(leg => `${leg.trainIndex}:${leg.board}:${leg.alight}:${leg.originDay}`).join();

const nonDominated = options => options.filter(option => !options.some(other => dominates(other, option)));

const ORDER = {
  arrival: (a, b) => a.reach - b.reach || b.leave - a.leave || a.result.transfers - b.result.transfers,
  duration: (a, b) => (a.reach - a.leave) - (b.reach - b.leave) || a.reach - b.reach || a.result.transfers - b.result.transfers,
};

// The frontier over every pair of candidate stations, with access and egress minutes added. The router weighs only
// departure and arrival, so a direct train that a faster change leaving no earlier beats would never surface; with
// transfers allowed and changes among the results, a second frontier of direct trains alone brings them in, and the
// dominance check keeps them unless another option leaves no earlier, arrives no later and changes no more.
async function collect(timetable, request, search, notes) {
  const {leaveAfter, leaveBefore, arriveBefore, origins, destinations, limit} = request;
  const query = {date: request.date, minTransfer: request.minTransfer, mode: 'fastest',
    types: request.types, cityTransfer: request.cityTransfer, cityPairs: request.cityPairs, strict: request.strict};
  const pairs = origins.flatMap(origin => destinations.filter(destination => destination.id !== origin.id)
    .map(destination => [origin, destination]));
  const budget = Math.max(MIN_PAIR_SEARCHES, Math.ceil(Math.max(limit, 3) * SEARCHES_PER_OPTION / pairs.length));
  const found = new Map();
  for (const [origin, destination] of pairs) {
    const window = {start: leaveAfter + origin.minutes, last: Math.min(leaveBefore + origin.minutes, DAY - 1),
      deadline: arriveBefore - destination.minutes};
    const add = results => {
      for (const result of results) {
        const option = {origin, destination, result, leave: result.departure - origin.minutes, reach: result.arrival + destination.minutes};
        found.set(journeyKey(option), option);
      }
    };
    const pair = {...query, from: origin.id, to: destination.id};
    const results = await frontier({...pair, maxTransfers: request.maxTransfers}, window, budget, search, notes);
    add(results);
    if (results.some(result => result.transfers)) add(await frontier({...pair, maxTransfers: 0}, window, budget, search, notes));
  }
  return nonDominated([...found.values()]);
}

// `request` is validated by the tool: station ids, minutes relative to midnight of `date`, router options.
// With `scope`, options within those lines come first, followed by up to `alternatives` options outside them
// that leave later, arrive earlier or change less than every option within.
export async function planTrip(timetable, request) {
  const {scope, rank, limit} = request;
  const notes = new Set();
  if (!request.verify) notes.add('未经 12306 开行日历核验，开行情况只按离线时刻表判断，停运车次可能混入');
  // Sold-out trains are shared by both searches; lines outside the scope only matter to the scoped one.
  const soldOut = new Map(), outside = new Map();
  const [within, everything] = await timetable.exclusive(async () => [
    scope ? await collect(timetable, request, planSearch(timetable, request, scope, {outside, soldOut}), notes) : [],
    !scope || request.alternatives ? await collect(timetable, request, planSearch(timetable, request, null, {outside: new Map(), soldOut}), notes) : [],
  ]);
  // Options riding a line the request names come first.
  const named = scope?.filter(item => item !== '城际' && item !== '高铁') ?? [];
  const usesNamed = option => named.length > 0 && option.result.legs.some(leg => sectionsOf(leg).some(section => onNamedLine(section, named)));
  const order = (a, b) => usesNamed(b) - usesNamed(a) || ORDER[rank](a, b);
  let chosen;
  if (scope) {
    const inScope = new Set(within.map(journeyKey));
    const better = everything.filter(option => !inScope.has(journeyKey(option)) && !within.some(other => dominates(other, option)));
    chosen = [...within.sort(order).slice(0, limit).map(option => ({...option, inScope: true})),
      ...better.sort(order).slice(0, request.alternatives).map(option => ({...option, inScope: false, gains: gainsOver(within, option)}))];
    const left = codesIn(outside).size;
    if (left) notes.add(`另有 ${left} 趟车次部分区段不在线路范围内，未计入范围内方案`);
  } else {
    chosen = everything.sort(order).slice(0, limit);
  }
  const sold = codesIn(soldOut).size;
  if (sold) notes.add(`已排除 ${sold} 趟所乘区间${request.requireTickets ? '无票' : '无票且不能候补'}的车次`);
  const options = await mapLimited(chosen, 2, option => describe(timetable, request, option));
  const lastArrival = request.arriveBefore - 1;
  const window = {
    leaveAfter: clock(request.leaveAfter),
    leaveBefore: clock(request.leaveBefore),
    arriveBy: `${addDays(request.date, Math.floor(lastArrival / DAY))} ${formatTime(lastArrival % DAY)}`,
  };
  if (!options.length) {
    notes.add(`当前条件下没有找到方案。出发窗口为 ${window.leaveAfter}–${window.leaveBefore}，最晚到达 ${window.arriveBy}，最多换乘 ${request.maxTransfers} 次。`);
  }
  return {
    date: request.date,
    window,
    timetableVersion: timetable.version,
    ...(scope && {scope}),
    options,
    ...(notes.size && {notes: [...notes]}),
  };
}

// Sum of the cheapest seat in every leg: on sale, else on the seat change's parts, else on the waitlist (then
// `waitlist` is set). Null when a leg has none of these or its tickets were not looked up.
function cheapestFare(legs) {
  let total = 0, waitlist = false;
  const cheapest = seats => Math.min(...seats.map(seat => seat.price));
  for (const leg of legs) {
    const seats = leg.seats ?? [];
    const onSale = seats.filter(seat => seat.left !== 0), waiting = seats.filter(seat => seat.waitlist);
    if (onSale.length) total += cheapest(onSale);
    else if (leg.seatChange) total += leg.seatChange.parts.reduce((sum, part) => sum + cheapest(part.seats.filter(seat => seat.left !== 0)), 0);
    else if (waiting.length) {
      total += cheapest(waiting);
      waitlist = true;
    } else return {fare: null};
  }
  return {fare: Math.round(total * 10) / 10, ...(waitlist && {waitlist})};
}

async function describe(timetable, request, {origin, destination, result, leave, reach, inScope, gains}) {
  const legs = await Promise.all(result.legs.map(async leg => {
    const first = leg.stops[0], last = leg.stops.at(-1);
    const originDate = addDays(request.date, leg.originDay);
    const rollingStock = timetable.rollingStock([first.code, ...leg.codes.filter(code => code !== first.code)], originDate);
    const tickets = request.tickets ? await sectionTickets(timetable, request.date, leg) : null;
    const change = request.seatChange && result.legs.length === 1 && tickets && ['waitlist', 'none'].includes(availability(tickets))
      ? await seatChange(timetable, request.date, leg) : null;
    return {
      train: first.code,
      ...(leg.codes.length > 1 && {allCodes: leg.codes}),
      ...(rollingStock && {rollingStock}),
      from: first.station, to: last.station,
      depart: clock(leg.departure), arrive: clock(leg.arrival),
      minutes: leg.arrival - leg.departure, km: leg.km,
      intermediateStops: leg.stops.length - 2,
      ...(first.platform && {platform: first.platform}),
      lines: sectionsOf(leg)
        .map(({lines, ...section}) => ({line: lines.join('/'), ...section})),
      ...(leg.unlisted && {unlisted: true}),
      ...(tickets?.error ? {ticketError: tickets.error} : tickets && {bookable: tickets.bookable, seats: tickets.seats}),
      ...(change && {seatChange: change}),
    };
  }));
  const changes = result.legs.slice(1).map((leg, i) => {
    const before = result.legs[i];
    const at = before.stops.at(-1).station, next = leg.stops[0].station;
    return {at, ...(at !== next && {walkTo: next}), waitMinutes: leg.departure - before.arrival};
  });
  const outside = inScope === false ? result.legs.flatMap(leg => outsideOf(leg, request.scope)
    .map(section => ({train: leg.stops[0].code, line: section.lines.join('/'), from: section.from, to: section.to}))) : [];
  return {
    ...(inScope !== undefined && {inScope}),
    ...(outside.length && {outside}),
    ...(gains && Object.keys(gains).length && {gains}),
    from: timetable.name(origin.id), to: timetable.name(destination.id),
    ...(origin.minutes && {leaveAt: clock(leave), accessMinutes: origin.minutes}),
    depart: clock(result.departure), arrive: clock(result.arrival),
    ...(destination.minutes && {reachAt: clock(reach), egressMinutes: destination.minutes}),
    rideMinutes: result.journeyMinutes,
    totalMinutes: reach - request.leaveAfter,
    transfers: result.transfers, km: result.km,
    ...(request.tickets && cheapestFare(legs)),
    legs,
    ...(changes.length && {changes}),
  };
}

// Tickets for the part of a leg from stop `start` to stop `end`, the whole leg by default.
async function sectionTickets(timetable, date, leg, start = 0, end = leg.stops.length - 1) {
  const board = leg.stops[start];
  const from = timetable.telecode(board.stationId), to = timetable.telecode(leg.stops[end].stationId);
  if (!from || !to) return {error: '车站缺少 12306 电报码，无法查询余票'};
  try {
    const departure = start ? board.departure : leg.departure;
    const trains = await leftTickets(from, to, addDays(date, Math.floor(departure / DAY)));
    const match = trains[board.code] ?? leg.codes.map(other => trains[other]).find(Boolean);
    return match ?? {error: '12306 在该区间未返回此车次（可能不售此区间或已停售）'};
  } catch (error) {
    return {error: error.message};
  }
}
