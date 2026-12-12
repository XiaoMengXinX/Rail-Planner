// Ticket dates refer to boarding, whereas the router activates a train on its origin date.
import {addDays, parseTime} from '../web/dates.mjs';
import {createNetwork, dateDay, operates, searchWindow} from '../web/router.mjs';
import {runsByTickets} from '../web/verified-search.mjs';

const DAY = 1440;

function ticketTimes(row) {
  const departure = parseTime(row.departure ?? ''), arrival = parseTime(row.arrival ?? '');
  const duration = /^(\d+):([0-5]\d)$/.exec(row.duration);
  if (departure == null || arrival == null || !duration) return;
  const minutes = Number(duration[1]) * 60 + Number(duration[2]);
  if (minutes > 0 && (departure + minutes) % DAY === arrival) return {departure, minutes};
}

// A loop can visit the same pair twice. Prefer the run closest to both ticket clocks.
function findRide(network, from, to, day, code, {departure, minutes}) {
  let best;
  for (const [index, board] of network.departures[from]) {
    const train = network.trains[index];
    if (!train.c.includes(code)) continue;
    const start = train.s[board][2], offset = Math.floor(start / DAY), origin = day - offset;
    if (!operates(network, train, origin)) continue;
    for (let i = board + 1; i < train.s.length; i++) {
      if (train.s[i][0] !== to) continue;
      const depart = offset * DAY + departure, arrive = depart + minutes;
      const error = Math.abs(start - depart) + Math.abs(train.s[i][1] - arrive);
      if (!best || error < best.error) best = {index, board, alight: i, origin, depart, arrive, error};
    }
  }
  return best;
}

// Runs known only from ticket answers, which give the two ends but not the stops between.
export const stopsUnknown = train => Boolean(train.ticketOnly || train.kept);

const inOrder = stops => stops.every(([, arrival, departure], i) =>
  (!i || stops[i - 1][2] <= arrival) && (departure < 0 || arrival <= departure));

// Copy only the runs whose clocks differ. The shared WASM index and reverse travel bounds
// describe the original timetable, so use JS with fresh bounds for this plan.
export function applyTicketTimes(timetable, answers, via) {
  const base = timetable.network, offline = timetable.offline ?? timetable;
  const network = {...base, serviceCalendars: new Map(), reverse: undefined, bounds: undefined};
  const updates = new Map(), additions = [];
  for (const {from, to, date, rows} of answers) {
    const day = dateDay(date);
    for (const [code, row] of Object.entries(rows)) {
      if (!runsByTickets(row)) continue;
      const times = ticketTimes(row);
      if (!times) continue;
      const ride = findRide(network, from, to, day, code, times);
      if (!ride) {
        // A ticket proves only this section. Its mileage and intermediate stops are unknown.
        const f = Number(date.replaceAll('-', ''));
        additions.push({n: code, c: [code], f, t: f, d: false, ticketOnly: true,
          s: [[from, times.departure, times.departure, 0, '', 0], [to, times.departure + times.minutes, -1, 0, '', 0]]});
      } else if (ride.error) {
        const {index, board, alight, origin, depart, arrive} = ride;
        const key = `${index}-${origin}`;
        if (!updates.has(key)) {
          const original = base.trains[index];
          const f = Number(addDays(date, origin - day).replaceAll('-', ''));
          const train = {...original, source: original.source ?? index, f, t: f, x: [], s: original.s.map(stop => stop.slice())};
          updates.set(key, {index, origin, train, rides: []});
        }
        const {train: {s}, rides} = updates.get(key);
        rides.push([board, alight]);
        s[board][2] = depart;
        s[board][1] = Math.min(s[board][1], depart);
        s[alight][1] = arrive;
        if (s[alight][2] >= 0) s[alight][2] = Math.max(s[alight][2], arrive);
      }
    }
  }
  if (!updates.size && !additions.length) return timetable;
  network.trains = base.trains.slice();
  network.departures = base.departures.slice();
  network.rules = [...base.rules, [1, 1]];
  for (const {index, origin, train, rides} of updates.values()) {
    const original = network.trains[index];
    // operates() can be in the reinstated state (2). Reset it before cancelling this date.
    const date = {from: origin, to: origin};
    network.trains[index] = {...original, cancellations: [...original.cancellations, {...date, kind: 0}, {...date, kind: 1}]};
    // The router stops riding at the first stop past the deadline, so offline clocks of the other stops must not
    // contradict the ticket clocks. When they do, keep only the confirmed sections; their stop times are unknown.
    if (inOrder(train.s)) additions.push(train);
    else for (const kept of rides) additions.push({...train, kept, s: kept.map(stop => train.s[stop])});
  }
  for (const train of additions) train.r = network.rules.length - 1;
  const extra = createNetwork({stations: base.stations, trains: additions});
  for (const train of extra.trains) {
    const index = network.trains.push(train) - 1;
    const sections = via?.byTrain.get(train.source);
    if (!sections) continue;
    const [board, alight] = train.kept ?? [];
    via.byTrain.set(index, train.kept ? [sections.slice(board, alight).reduce((a, b) => a | b)] : sections);
  }
  extra.departures.forEach((stops, station) => {
    if (stops.length) network.departures[station] = [...base.departures[station],
      ...stops.map(([index, board]) => [base.trains.length + index, board])];
  });
  return Object.assign(Object.create(offline), {
    offline, network, search: query => searchWindow(network, query),
    sections(index, board = 0, alight = network.trains[index].s.length - 1) {
      const train = network.trains[index];
      if (train.ticketOnly) {
        const [a, b] = train.s;
        return [{from: offline.name(a[0]), to: offline.name(b[0]), lines: ['未收录线路']}];
      }
      const {kept} = train;
      return offline.sections(train.source ?? index, kept ? kept[board] : board, kept ? kept[alight] : alight);
    },
  });
}
