// 12306 lookups shared by the tools: service calendars for verification and left tickets with fares.
import {fetchLeftTickets as fetchWebTickets} from '../lib/fares.mjs';
import {fetchLeftTickets as fetchAppTickets} from './tickets.mjs';
import {fetchServiceCalendar} from '../lib/service-calendar.mjs';
import {addDays, today} from '../web/dates.mjs';
import {ticketScope} from '../web/verified-search.mjs';

// 12306 publishes trains, calendars and tickets from today up to 14 days ahead (the 10th reaches the 24th).
const QUERY_DAYS = 14;
const TICKET_TTL = 10 * 60 * 1000;
const CALENDAR_TTL = 60 * 60 * 1000;
// 12306 answers calendar requests with an occasional 502; a failed request is tried again after these pauses.
const CALENDAR_RETRIES = [500, 1500];
const calendars = new Map();
const tickets = new Map();
const pending = new Map();

// What two calendars of one train fetched for different dates say together: each covers a range of days, and a
// train with days listed in either is listed.
export const mergeCalendars = (known, calendar) => !known ? calendar
  : {...calendar, unlisted: Boolean(known.unlisted && calendar.unlisted), days: {...known.days, ...calendar.days}};

function freshCalendar(code, now) {
  const cached = calendars.get(code);
  if (!cached) return;
  for (const [day, {expires}] of cached.days) {
    if (expires <= now) cached.days.delete(day);
  }
  if (cached.days.size) return {code, days: Object.fromEntries([...cached.days].map(([day, {flag}]) => [day, flag]))};
  if (cached.unlistedUntil > now) return {code, unlisted: true, days: {}};
  calendars.delete(code);
}

// A response refreshes only the days it actually lists.
export async function fetchCalendar(code, date) {
  const known = freshCalendar(code, Date.now());
  if (known && (known.unlisted || known.days[date] != null)) return known;
  for (let attempt = 0; ; attempt++) {
    try {
      const calendar = await fetchServiceCalendar(code, date);
      const now = Date.now(), expires = now + CALENDAR_TTL;
      const fresh = freshCalendar(code, now);
      if (calendar.unlisted) {
        if (fresh && !fresh.unlisted) return fresh;
        calendars.set(code, {days: new Map(), unlistedUntil: expires});
        return calendar;
      }
      const days = calendars.get(code)?.days ?? new Map();
      for (const [day, flag] of Object.entries(calendar.days)) days.set(day, {flag, expires});
      calendars.set(code, {days});
      return mergeCalendars(fresh, calendar);
    } catch (error) {
      if (attempt === CALENDAR_RETRIES.length) throw error;
      await new Promise(resolve => setTimeout(resolve, CALENDAR_RETRIES[attempt]));
    }
  }
}

// Also rejects dates that do not exist, such as 2026-11-31, which date arithmetic would roll into December.
export function checkQueryDate(date) {
  if (!Number.isFinite(Date.parse(date)) || addDays(date, 0) !== date) throw new Error(`日期 ${date} 无效`);
  const first = today(), last = addDays(first, QUERY_DAYS);
  if (date < first || date > last) throw new Error(`12306 只能查询今天（${first}）起 ${QUERY_DAYS} 天内、到 ${last} 为止的车次，${date} 不在范围内`);
}

export function cachedTickets(from, to, date) {
  const now = Date.now();
  for (const [id, entry] of tickets) {
    if (entry.expires > now) break;
    tickets.delete(id);
  }
  return tickets.get(`${from}-${to}-${date}`)?.pairs;
}

// A city code is only a hint for coalescing concurrent requests. Even in the same city,
// 12306 can return disjoint sets of stations (珠海 and 珠海北).
export async function leftTickets(from, to, date, cities) {
  checkQueryDate(date);
  const key = `${from}-${to}-${date}`, scope = `${ticketScope(from, to, cities)}-${date}`;
  const cached = cachedTickets(from, to, date);
  if (cached) return cached;

  const other = pending.get(scope);
  if (other) {
    if (other.key === key) return other.result;
    await other.result.catch(() => {});
    return leftTickets(from, to, date, cities);
  }
  const result = fetchTickets(from, to, date);
  pending.set(scope, {key, result});
  try {
    const pairs = await result;
    const entry = {pairs, expires: Date.now() + TICKET_TTL};
    // Cache the requested pair even when empty, plus only the pairs actually returned.
    for (const pair of new Set([`${from}-${to}`, ...Object.keys(pairs)])) {
      const id = `${pair}-${date}`;
      tickets.delete(id);
      tickets.set(id, entry);
    }
    return pairs;
  } finally {
    pending.delete(scope);
  }
}

// A train not on sale yet has the status "8点15分起售", which `saleOpens` repeats. 12306 lists its seats at 0, and the
// web query marks them as taking the waitlist, which they do not before the sale opens.
const presale = train => !train.bookable && train.status.endsWith('起售')
  ? {...train, saleOpens: train.status, seats: train.seats.map(({waitlist, ...seat}) => seat)}
  : train;

// tickets.mjs first; the web query, which retries on its own, when it fails. The failure goes to stderr, which MCP
// clients keep in their logs, so a tickets.wasm that stops working shows there.
async function fetchTickets(from, to, date) {
  let pairs;
  try {
    pairs = await fetchAppTickets(from, to, date);
  } catch (error) {
    console.error(`Left tickets ${from}-${to} ${date} fall back to the web query: ${error.message}`);
    pairs = await fetchWebTickets(from, to, date);
  }
  return Object.fromEntries(Object.entries(pairs).map(([pair, trains]) =>
    [pair, Object.fromEntries(Object.entries(trains).map(([code, train]) => [code, presale(train)]))]));
}
