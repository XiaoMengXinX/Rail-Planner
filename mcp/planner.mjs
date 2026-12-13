// Door-to-door trip planning over the rail-planner router: several candidate stations at each end, a set of
// non-dominated options in a departure window, then fares, left tickets and line names for the best ones.
import {expandResult} from '../web/router.mjs';
import {installCalendar, runsByTickets, ticketRow} from '../web/verified-search.mjs';
import {addDays, dayClock, formatTime} from '../web/dates.mjs';
import {onNamedLine, outsideSections} from './geogv.mjs';
import {lineKey} from './fare-lines.mjs';
import {cachedTickets, fetchCalendar, leftTickets, mergeCalendars} from './rail12306.mjs';
import {ORDER, dominates, journeyKey, noWorse, nonDominated} from './options.mjs';
import {applyTicketTimes, stopsUnknown} from './ticket-times.mjs';
import {requireLines, viaCoverage} from './via.mjs';

const DAY = 1440;
// Searches per requested option (at least three options' worth), shared by all station pairs. The earliest
// arrival can sit several frontier steps away from the first, shortest journey, so every pair gets a floor.
const SEARCHES_PER_OPTION = 6;
const MIN_PAIR_SEARCHES = 8;
const MAX_EXCLUDED = 50;
// Intermediate stops tried for a seat change on board, two 12306 queries each.
export const SEAT_CHANGE_STOPS = 6;

const hasTime = ({start, last, deadline}) => start <= last && start < deadline;

// A shortest-duration result splits the window into earlier arrivals and later departures. After an
// earliest-arrival result, only later departures can still improve on either of its two times.
function remainingWindows(window, result, rank) {
  const windows = [{...window, start: result.departure + 1}];
  if (rank !== 'arrival') windows.push({...window, deadline: result.arrival});
  return windows.filter(hasTime);
}

async function searchInWindow(query, {start, last, deadline}, search, notes, bound) {
  try {
    return await search({
      ...query, bound, startMinute: start, lastMinute: last,
      arrivalDate: addDays(query.date, Math.floor((deadline - 1) / DAY)), endMinute: (deadline - 1) % DAY,
    });
  } catch (error) {
    notes.add(`${error.message}，这一时段的方案未能列出，结果可能不全，可稍后重试`);
  }
}

async function frontier(query, window, budget, search, notes, emptyWindows = []) {
  if (!hasTime(window)) return [];
  const found = [];
  const windows = [window];
  while (windows.length && budget > 0) {
    const current = windows.pop();
    budget--;
    // A smaller window or lower transfer limit cannot restore a route. Count the skipped search
    // against the budget so later windows still get the same share.
    if (emptyWindows.some(empty => empty.maxTransfers >= query.maxTransfers
      && empty.start <= current.start && empty.last >= current.last && empty.deadline >= current.deadline)) continue;
    const result = await searchInWindow(query, current, search, notes);
    if (!result) continue;
    if (!result.found) {
      emptyWindows.push({...current, maxTransfers: query.maxTransfers});
      continue;
    }
    found.push(result);
    windows.push(...remainingWindows(current, result, query.rank));
  }
  return found;
}

const sectionsOf = (timetable, leg) => timetable.sections(leg.trainIndex, leg.board, leg.alight);
const outsideOf = (timetable, leg, scope) => {
  const train = timetable.network.trains[leg.trainIndex];
  return outsideSections(train.c[train.s[leg.board][5]], sectionsOf(timetable, leg), scope);
};
const pairKey = ({from, to, maxTransfers, transferLimit}) => `${from}-${to}-${maxTransfers === 0 ? 0 : transferLimit}`;

// What the tickets of a leg allow: 'presale' when the train is not on sale yet, 'seats' when a class has seats
// left, 'waitlist' when none has but one takes the waitlist (候补), 'none' otherwise; null when 12306 gives no
// answer or no seat classes for the train.
const availability = tickets => tickets.error || !tickets.seats.length ? null
  : tickets.saleOpens ? 'presale'
  : tickets.seats.some(seat => seat.left !== 0) ? 'seats'
    : tickets.seats.some(seat => seat.waitlist) ? 'waitlist' : 'none';

// A seat change on board for a leg without seats: an intermediate stop, nearest the middle first, where the train
// has seats left both up to it and on from it. Null when none of the stops tried has.
async function seatChange(timetable, request, leg) {
  const last = leg.stops.length - 1, middle = last / 2;
  const stops = leg.stops.map((stop, index) => index).slice(1, -1)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle)).slice(0, SEAT_CHANGE_STOPS);
  for (const index of stops) {
    const parts = await Promise.all([sectionTickets(timetable, request, leg, 0, index), sectionTickets(timetable, request, leg, index, last)]);
    if (parts.every(part => availability(part) === 'seats')) {
      return {at: leg.stops[index].station, parts: parts.map((part, i) => {
        const board = leg.stops[i ? index : 0], alight = leg.stops[i ? last : index];
        return {train: board.code, from: board.station, to: alight.station, depart: dayClock(board.departure), arrive: dayClock(alight.arrival),
          minutes: alight.arrival - board.departure, seats: part.seats};
      })};
    }
  }
  return null;
}

// An offline search for `collect` that keeps to the lines in `scope` and leaves out what `checks` has learnt from
// 12306. Trains with no section in scope are left out from the start; a code with several timetable records only
// when none of them has. A train found with a leg leaving the scope is left out the same way and the search runs
// again. That exclusion holds only between the same two stations with the same transfer limit: from another
// candidate station, or ridden through without a change, the train may stay in scope.
function planSearch(timetable, scope, outsideByPair, checks, via) {
  const {network} = timetable;
  const inScope = new Set(), outsideAll = new Set();
  if (scope) {
    for (const [index, train] of network.trains.entries()) {
      const sections = timetable.sections(index);
      (outsideSections(train.c[0], sections, scope).length === sections.length ? outsideAll : inScope).add(train.c[0]);
    }
    for (const code of inScope) outsideAll.delete(code);
  }
  return async query => {
    const pair = pairKey(query);
    const outside = scope ? setOf(outsideByPair, pair) : null;
    while (!outside || outside.size <= MAX_EXCLUDED) {
      checks.install(network, pair, outside ? [...outsideAll, ...outside] : []);
      const found = timetable.search(query, {via, rank: query.rank, bound: query.bound});
      if (!found.found || !outside) return found;
      const leaving = found.legs.filter(leg => outsideOf(timetable, leg, scope).length);
      if (!leaving.length) return found;
      for (const leg of leaving) outside.add(network.trains[leg.trainIndex].c[0]);
    }
    throw new Error('线路范围外的车次过多，请放宽条件后重试');
  };
}

// What 12306 says about options found offline, asked only of the options about to be shown. With `verify` every
// train must run on its day: by its tickets when 12306 sells the leg or marks the train stopped, else by the 12306
// calendar (a train 12306 does not list runs by the offline rules unless `strict`). With tickets every leg must be
// bookable. What it learns is installed on the network for the next offline searches: calendars leave out the days a
// train does not run, a day stopped by its tickets or that 12306 cannot confirm counts as one it does not run, and a sold-out train is left out of the searches named by the option's `pairs` (station pair and
// transfer limit), where it was found.
function checker(timetable, request, notes) {
  const calendars = new Map(), ruledOut = new Map(), pending = new Map(), soldOut = new Map();
  let stopped = 0, unlisted = 0;
  const calendarOf = (code, date) => {
    const key = `${code}_${date}`;
    if (!pending.has(key)) pending.set(key, fetchCalendar(code, date));
    return pending.get(key);
  };
  const learn = calendar => calendars.set(calendar.code, mergeCalendars(calendars.get(calendar.code), calendar));
  // Days 12306 could not confirm, kept apart so no calendar learnt later restores them.
  const ruleOut = (code, date) => ruledOut.set(code, {...ruledOut.get(code), [date]: '0'});
  return {
    install(network, pair, excluded = []) {
      network.serviceCalendars = new Map();
      for (const calendar of calendars.values()) installCalendar(network, calendar, request.strict);
      for (const [code, days] of ruledOut) {
        const installed = network.serviceCalendars.get(code);
        if (!installed?.excluded) network.serviceCalendars.set(code, {code, days: {...installed?.days, ...days}});
      }
      for (const code of [...soldOut.get(pair) ?? [], ...excluded]) network.serviceCalendars.set(code, {code, excluded: true, days: {}});
    },
    // The option with each leg marked `unlisted` when 12306 does not list its train, or null when it fails.
    async check(option) {
      if (request.verify) {
        for (const leg of option.result.legs) {
          const code = leg.codes[0], date = addDays(request.date, leg.originDay).replaceAll('-', '');
          if (request.tickets) {
            // The calendar goes by code alone (G98 also names an MTR train that never runs).
            const tickets = await sectionTickets(timetable, request, leg);
            leg.tickets = tickets;
            const runs = runsByTickets(tickets.error ? null : tickets);
            if (runs === false) {
              stopped++;
              ruleOut(code, date);
              return null;
            }
            if (runs) continue;
          }
          let calendar;
          try {
            calendar = await calendarOf(code, date);
          } catch (error) {
            notes.add(`无法核验 ${code} 的开行状态（${error.message}），已改用其他方案`);
            ruleOut(code, date);
            return null;
          }
          learn(calendar);
          if (calendar.unlisted) {
            // The calendar learnt leaves the train out of the next searches under `strict` (installCalendar).
            if (request.strict) {
              unlisted++;
              return null;
            }
            leg.unlisted = true;
          } else if (calendar.days[date] == null) {
            notes.add(`${code} 的始发日期不在 12306 开行日历范围内，已改用其他方案`);
            ruleOut(code, date);
            return null;
          } else if (calendar.days[date] === '0') {
            stopped++;
            return null;
          }
        }
      }
      if (request.tickets) {
        const sold = await unbookableLegs(timetable, request, option.result);
        for (const leg of sold) for (const pair of option.pairs) setOf(soldOut, pair).add(leg.codes[0]);
        if (sold.length) return null;
      }
      return option;
    },
    report() {
      if (stopped) notes.add('部分离线时刻表中的车次经 12306 核验当日停运，已排除');
      if (unlisted) notes.add('已按 strict 排除 12306 未收录的车次');
      const sold = codesIn(soldOut).size;
      if (sold) notes.add(`已排除 ${sold} 趟所乘区间${request.requireTickets ? '无票' : '无票且不能候补'}的车次`);
    },
  };
}

// Keep failed lookups for this plan as well. Each exact pair contributes its clocks only once.
function ticketLookup(timetable, request) {
  const asked = new Map(), answers = [];
  function lookup(fromId, toId, date, cachedOnly = false) {
    const from = timetable.telecode(fromId), to = timetable.telecode(toId);
    const pair = `${from}-${to}`, key = `${pair}-${date}`;
    if (asked.has(key)) return cachedOnly ? undefined : asked.get(key);
    const result = cachedOnly ? cachedTickets(from, to, date)
      : leftTickets(from, to, date, [timetable.city(fromId), timetable.city(toId)]);
    if (!result) return;
    const answer = Promise.resolve(result).then(pairs => {
      if (pairs[pair]) answers.push({from: fromId, to: toId, date, rows: pairs[pair]});
      return pairs;
    });
    asked.set(key, answer);
    return answer;
  }
  // A prior query_tickets or another candidate can cover a pair with no offline result.
  async function updates() {
    for (const origin of request.origins) {
      const start = Math.floor((request.leaveAfter + origin.minutes) / DAY);
      const last = Math.floor((request.leaveBefore + origin.minutes) / DAY);
      for (const destination of request.destinations) {
        for (let day = start; day <= last; day++) {
          await lookup(origin.id, destination.id, addDays(request.date, day), true);
        }
      }
    }
    return answers;
  }
  return {lookup, updates};
}

// The legs of an expanded result that cannot be booked: neither seats left nor, unless `requireTickets`, the
// waitlist, and for a direct train with `seatChange` no seat change on board. Legs of trains not on sale yet and
// legs 12306 gives no answer for pass.
async function unbookableLegs(timetable, request, result) {
  const accepted = request.requireTickets ? ['presale', 'seats'] : ['presale', 'seats', 'waitlist'];
  const bookable = await Promise.all(result.legs.map(async leg => {
    leg.tickets ??= await sectionTickets(timetable, request, leg);
    const state = availability(leg.tickets);
    if (request.seatChange && result.legs.length === 1 && (state === 'waitlist' || state === 'none')) {
      leg.seatChange = await seatChange(timetable, request, leg);
    }
    return state === null || accepted.includes(state) || Boolean(leg.seatChange);
  }));
  return result.legs.filter((leg, i) => !bookable[i]);
}

// Excluded train codes by station pair and transfer limit.
function setOf(map, pair) {
  if (!map.has(pair)) map.set(pair, new Set());
  return map.get(pair);
}
const codesIn = map => new Set([...map.values()].flatMap(codes => [...codes]));

// What an option outside the lines offers over the options within them: it arrives earlier than all of those
// leaving no earlier (or none leaves that late), leaves later than all of those arriving no later (or none arrives
// that early), or changes less than those as quick.
function gainsOver(within, option) {
  const later = within.filter(other => other.leave >= option.leave), earlier = within.filter(other => other.reach <= option.reach);
  const arrival = Math.min(...later.map(other => other.reach)), departure = Math.max(...earlier.map(other => other.leave));
  return {
    ...(!later.length ? {lastDeparture: true} : arrival > option.reach && {arrivesEarlierMinutes: arrival - option.reach}),
    ...(!earlier.length ? {firstArrival: true} : departure < option.leave && {leavesLaterMinutes: option.leave - departure}),
    ...(later.some(other => other.reach <= option.reach && other.result.transfers > option.result.transfers) && {fewerTransfers: true}),
  };
}

function tripOption({origin, destination, query}, result) {
  const pairs = new Set([pairKey(query)]);
  if (!result.transfers) pairs.add(pairKey({...query, maxTransfers: 0}));
  return {origin, destination, result, pairs, leave: result.departure - origin.minutes, reach: result.arrival + destination.minutes};
}

// A settled direct trip can dominate an interval of departure times. In a duration search the
// parent's minimum duration bounds how early each departure in that interval could arrive.
function skipDominatedDepartures(window, source, option, direct, rank) {
  if (!direct) return [window];
  const {origin, destination} = source;
  let first = window.start, last = direct.leave + origin.minutes;
  if (rank === 'arrival') {
    if (direct.reach === option.reach) last--;
  } else {
    first = Math.max(first, direct.reach - destination.minutes - option.result.journeyMinutes + 1);
  }
  last = Math.min(last, window.last);
  if (last < first) return [window];
  return [{...window, last: first - 1}, {...window, start: last + 1}].filter(hasTime);
}

// Each open window offers its best result. A dominating option always ranks ahead of the option it
// dominates, so we can stop once enough distinct, non-dominated options have been taken in rank order.
async function rankedFrontier(sources, rank, limit, search, notes) {
  const order = ORDER[rank], pending = [];
  async function enqueue(source, window) {
    if (!hasTime(window)) return;
    const {origin, destination, query} = source;
    const best = limit === 1 ? pending[0]?.option : undefined;
    let bound;
    if (best) bound = rank === 'arrival' ? best.reach - destination.minutes
      : best.reach - best.leave - origin.minutes - destination.minutes;
    const result = await searchInWindow(query, window, search, notes, bound);
    if (!result?.found) return;
    const option = tripOption(source, result);
    if (!best) pending.push({source, window, option});
    else if (order(option, best) < 0) pending[0] = {source, window, option};
  }
  for (const source of sources) {
    await enqueue(source, source.window);
    // A direct train can be useful for its lower transfer count even if another option beats both times.
    if (limit > 1 && source.query.maxTransfers !== 0) {
      await enqueue({...source, query: {...source.query, maxTransfers: 0}}, source.window);
    }
  }
  const chosen = new Map();
  while (pending.length) {
    pending.sort((a, b) => order(a.option, b.option) || a.source.index - b.source.index);
    const {source, window, option} = pending.shift(), key = journeyKey(option);
    const covering = [...chosen.values()].filter(other => dominates(other, option));
    const direct = covering.find(other => !other.result.transfers);
    if (!chosen.has(key) && !covering.length) {
      chosen.set(key, option);
      if (chosen.size === limit) break;
    }
    const narrower = remainingWindows(window, option.result, rank);
    for (const next of narrower) {
      for (const remaining of skipDominatedDepartures(next, source, option, direct, rank)) await enqueue(source, remaining);
    }
    // Another trip with no better times can still matter if it changes fewer times. Direct trains
    // have their own stream, so this branch only needs to look for intermediate transfer counts.
    if (!direct && option.result.transfers > 1) {
      const fewer = {...source, query: {...source.query, maxTransfers: option.result.transfers - 1}};
      await enqueue(fewer, {...window, last: option.result.departure});
    }
  }
  return [...chosen.values()];
}

// Collect alternatives across station pairs with access and egress minutes added. A scoped search keeps
// its per-pair budget because the final ranking can prefer a named line ahead of a better time.
async function collect(request, search, notes, ranked = false) {
  const {leaveAfter, leaveBefore, arriveBefore, origins, destinations, limit} = request;
  const query = {date: request.date, minTransfer: request.minTransfer, mode: 'fastest',
    types: request.types, cityTransfer: request.cityTransfer, cityPairs: request.cityPairs,
    rank: ranked ? request.rank : undefined, transferLimit: request.maxTransfers};
  // Shifting both ends by access time keeps the window within 24 hours, even across midnight.
  const sources = origins.flatMap(origin => destinations.filter(destination => destination.id !== origin.id).map(destination => ({
    origin, destination, query: {...query, from: origin.id, to: destination.id, maxTransfers: request.maxTransfers},
    window: {start: leaveAfter + origin.minutes, last: leaveBefore + origin.minutes,
      deadline: arriveBefore - destination.minutes},
  })));
  if (ranked && !request.scope) return rankedFrontier(sources.map((source, index) => ({...source, index})), request.rank, limit, search, notes);
  const budget = Math.max(MIN_PAIR_SEARCHES, Math.ceil(Math.max(limit, 3) * SEARCHES_PER_OPTION / sources.length));
  const found = new Map();
  for (const source of sources) {
    const add = (results, searched) => {
      for (const result of results) {
        const option = tripOption(searched, result), key = journeyKey(option);
        for (const pair of found.get(key)?.pairs ?? []) option.pairs.add(pair);
        found.set(key, option);
      }
    };
    // All positive transfer limits share the same train exclusions for this station pair.
    const emptyWindows = [];
    const results = await frontier(source.query, source.window, budget, search, notes, emptyWindows);
    add(results, source);
    // A faster trip can hide several alternatives that each change fewer times.
    if (limit > 1) {
      let cap = Math.max(0, ...results.map(result => result.transfers)) - 1;
      while (cap > 0) {
        const fewer = {...source, query: {...source.query, maxTransfers: cap}};
        const alternatives = await frontier(fewer.query, fewer.window, budget, search, notes, emptyWindows);
        add(alternatives, fewer);
        cap = Math.max(0, ...alternatives.map(result => result.transfers)) - 1;
      }
    }
    if (results.some(result => result.transfers)) {
      const direct = {...source, query: {...source.query, maxTransfers: 0}};
      add(await frontier(direct.query, direct.window, budget, search, notes), direct);
    }
  }
  return nonDominated([...found.values()]);
}

// `input` is validated by the tool: station ids, minutes relative to midnight of `date`, router options.
// With `scope`, options within those lines come first, followed by up to `alternatives` options outside them
// that leave later, arrive earlier or change less than every option within. With `via`, every option rides all
// required lines on its legs; with `viaStations` ([{id, transfer}]), it passes or changes trains at every station.
export async function planTrip(timetable, input) {
  let {via} = input;
  if (Array.isArray(via)) {
    const lines = new Map();
    for (const line of via) {
      const key = lineKey(line);
      if (!lines.has(key)) lines.set(key, line);
    }
    via = [...lines.values()];
  }
  let viaStations;
  if (input.viaStations?.length) {
    const ends = new Set([...input.origins, ...input.destinations].map(({id}) => id));
    const byId = new Map();
    for (const {id, transfer} of input.viaStations) {
      if (ends.has(id)) throw new Error(`途经车站“${timetable.name(id)}”不能同时是出发站或到达站`);
      byId.set(id, Boolean(transfer || byId.get(id)));
    }
    viaStations = [...byId].map(([id, transfer]) => ({id, transfer}));
  }
  if (input.scope) requireLines(timetable, input.scope.filter(item => item !== '城际'));
  const request = {...input, via, viaStations, maxTransfers: input.maxTransfers === null ? Infinity : input.maxTransfers};
  if (request.tickets) request.ticketLookup = ticketLookup(timetable, input);
  const notes = new Set();
  if (!request.verify) notes.add('未经 12306 开行核验，停运车次可能混入');
  const options = await searchChoice(timetable, request, notes);
  const lastArrival = request.arriveBefore - 1;
  const window = {
    leaveAfter: dayClock(request.leaveAfter),
    leaveBefore: dayClock(request.leaveBefore),
    arriveBy: `${addDays(request.date, Math.floor(lastArrival / DAY))} ${formatTime(lastArrival % DAY)}`,
  };
  if (!options.length) {
    const transfers = request.maxTransfers === Infinity ? '不限换乘次数' : `最多换乘 ${request.maxTransfers} 次`;
    notes.add(`当前条件下没有找到方案。出发窗口为 ${window.leaveAfter}–${window.leaveBefore}，最晚到达 ${window.arriveBy}，${transfers}。`);
  }
  return {
    date: request.date,
    window,
    timetableVersion: timetable.version,
    ...(request.scope && {scope: request.scope}),
    ...(request.via && {via: request.via}),
    ...(viaStations && {viaStations: viaStations.map(({id, transfer}) => ({station: timetable.name(id), transfer}))}),
    options,
    ...(notes.size && {notes: [...notes]}),
  };
}

// Options from offline searches, within `scope` first, then up to `alternatives` better ones outside it, checked
// against 12306 by `checks`. When some fail, what 12306 told is installed for the searches and they run again, so
// 12306 is asked about the trains of the options shown and of those they replaced, not of every one searched. An
// option that failed must not come back from the searches it failed for: if it does, what checks installed did not
// take hold, and searching again would never end.
async function searchChoice(timetable, request, notes) {
  const {scope, rank, limit} = request;
  const checks = checker(timetable, request, notes);
  const offline = timetable, required = (request.via || request.viaStations)
    && viaCoverage(timetable, [].concat(request.via ?? []), request.viaStations ?? [], request.types);
  let via = required, applied = 0;
  const ranked = rank === 'arrival' || Boolean(via) || request.maxTransfers === Infinity;
  // Lines outside the scope only matter to the scoped search.
  const outside = new Map();
  let scoped, unscoped;
  function prepare() {
    scoped = scope && planSearch(timetable, scope, outside, checks, via);
    unscoped = (!scope || request.alternatives) && planSearch(timetable, null, null, checks, via);
  }
  prepare();
  const named = scope?.filter(item => item !== '城际') ?? [];
  // Options riding a line the request names come first.
  const usesNamed = option => named.length > 0 && option.result.legs.some(leg => sectionsOf(timetable, leg).some(section => onNamedLine(section, named)));
  const order = (a, b) => usesNamed(b) - usesNamed(a) || ORDER[rank](a, b);
  const failed = new Map();
  for (;;) {
    const [within, everything] = await timetable.exclusive(async () => [
      scoped ? await collect(request, scoped, notes, ranked) : [],
      unscoped ? await collect(request, unscoped, notes, ranked) : [],
    ]);
    let chosen;
    if (scope) {
      const better = everything.filter(option => !within.some(other => noWorse(other, option)));
      chosen = [...within.sort(order).slice(0, limit).map(option => ({...option, inScope: true})),
        ...better.sort(order).slice(0, request.alternatives).map(option => ({...option, inScope: false,
          ...(within.length && {gains: gainsOver(within, option)})}))];
    } else {
      chosen = ranked ? everything : everything.sort(order).slice(0, limit);
    }
    if (chosen.some(option => [...option.pairs].every(pair => failed.get(journeyKey(option))?.has(pair)))) {
      throw new Error('12306 核验结果未能用于重新搜索，请稍后重试');
    }
    const checked = await Promise.all(chosen.map(option => checks.check(
      {...option, result: expandResult(timetable.network, option.result)})));
    chosen.forEach((option, i) => {
      if (!checked[i]) failed.set(journeyKey(option), new Set([...failed.get(journeyKey(option)) ?? [], ...option.pairs]));
    });
    const answers = request.tickets ? await request.ticketLookup.updates() : [];
    if (answers.length > applied) {
      applied = answers.length;
      const updated = await applyTicketTimes(offline, answers, required, timetable.changes);
      if (updated) {
        timetable = updated;
        via = updated.via ?? required;
        notes.add('已按 12306 余票返回的车次和发到时刻重新规划');
        // Rebuilt networks renumber the corrected runs, so earlier journeys keyed by train index no longer apply.
        failed.clear();
        outside.clear();
        prepare();
        continue;
      }
    }
    if (checked.every(Boolean)) {
      const left = codesIn(outside).size;
      if (left) notes.add(`另有 ${left} 趟车次部分区段不在线路范围内，未计入范围内方案`);
      checks.report();
      return checked.map(option => describe(timetable, request, option));
    }
  }
}

// Sum of the cheapest seat in every leg: on sale or, on a train not on sale yet, listed, else on the seat change's
// parts, else on the waitlist (then `waitlist` is set). Null when a leg has none of these or its tickets were not
// looked up.
function cheapestFare(legs) {
  let total = 0, waitlist = false;
  const cheapest = seats => Math.min(...seats.map(seat => seat.price));
  for (const leg of legs) {
    const seats = leg.seats ?? [];
    const onSale = seats.filter(seat => seat.left !== 0), waiting = seats.filter(seat => seat.waitlist);
    if (leg.saleOpens && seats.length) total += cheapest(seats);
    else if (onSale.length) total += cheapest(onSale);
    else if (leg.seatChange) total += leg.seatChange.parts.reduce((sum, part) => sum + cheapest(part.seats.filter(seat => seat.left !== 0)), 0);
    else if (waiting.length) {
      total += cheapest(waiting);
      waitlist = true;
    } else return {fare: null};
  }
  return {fare: Math.round(total * 10) / 10, ...(waitlist && {waitlist})};
}

function describe(timetable, request, {origin, destination, result, leave, reach, inScope, gains}) {
  const legs = result.legs.map(leg => {
    const first = leg.stops[0], last = leg.stops.at(-1);
    const originDate = addDays(request.date, leg.originDay);
    const rollingStock = timetable.rollingStock([first.code, ...leg.codes.filter(code => code !== first.code)], originDate);
    const {tickets, seatChange} = leg;
    return {
      train: first.code,
      ...(leg.codes.length > 1 && {allCodes: leg.codes}),
      ...(rollingStock && {rollingStock}),
      from: first.station, to: last.station,
      depart: dayClock(leg.departure), arrive: dayClock(leg.arrival),
      minutes: leg.arrival - leg.departure, km: leg.km,
      intermediateStops: stopsUnknown(timetable.network.trains[leg.trainIndex]) ? null : leg.stops.length - 2,
      ...(first.platform && {platform: first.platform}),
      lines: sectionsOf(timetable, leg)
        .map(({lines, ...section}) => ({line: lines.join('/'), ...section})),
      ...(leg.unlisted && {unlisted: true}),
      ...(tickets?.error ? {ticketError: tickets.error} : tickets && {bookable: tickets.bookable, ...(tickets.saleOpens && {saleOpens: tickets.saleOpens}), seats: tickets.seats}),
      ...(seatChange && {seatChange}),
    };
  });
  const changes = result.legs.slice(1).map((leg, i) => {
    const before = result.legs[i];
    const at = before.stops.at(-1).station, next = leg.stops[0].station;
    return {at, ...(at !== next && {walkTo: next}), waitMinutes: leg.departure - before.arrival};
  });
  const outside = inScope === false ? result.legs.flatMap(leg => outsideOf(timetable, leg, request.scope)
    .map(section => ({train: leg.stops[0].code, line: section.lines.join('/'), from: section.from, to: section.to}))) : [];
  return {
    ...(inScope !== undefined && {inScope}),
    ...(outside.length && {outside}),
    ...(gains && Object.keys(gains).length && {gains}),
    from: timetable.name(origin.id), to: timetable.name(destination.id),
    ...(origin.minutes && {leaveAt: dayClock(leave), accessMinutes: origin.minutes}),
    depart: dayClock(result.departure), arrive: dayClock(result.arrival),
    ...(destination.minutes && {reachAt: dayClock(reach), egressMinutes: destination.minutes}),
    rideMinutes: result.journeyMinutes,
    totalMinutes: reach - request.leaveAfter,
    transfers: result.transfers, km: result.km,
    ...(request.tickets && cheapestFare(legs)),
    legs,
    ...(changes.length && {changes}),
  };
}

// Tickets for the part of a leg from stop `start` to stop `end`, the whole leg by default.
async function sectionTickets(timetable, request, leg, start = 0, end = leg.stops.length - 1) {
  const board = leg.stops[start];
  const from = timetable.telecode(board.stationId), to = timetable.telecode(leg.stops[end].stationId);
  if (!from || !to) return {error: '车站缺少 12306 电报码，无法查询余票'};
  try {
    const departure = start ? board.departure : leg.departure, alight = leg.stops[end];
    const pairs = await request.ticketLookup.lookup(board.stationId, alight.stationId, addDays(request.date, Math.floor(departure / DAY)));
    const match = ticketRow(pairs, from, to, [board.code, ...leg.codes], formatTime(departure % DAY), formatTime(alight.arrival % DAY));
    return match ?? {error: '12306 在该区间未返回此车次（可能不售此区间或已停售）'};
  } catch (error) {
    return {error: error.message};
  }
}
