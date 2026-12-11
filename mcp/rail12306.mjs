// 12306 lookups shared by the tools: service calendars for verification and left tickets with fares.
import {fetchLeftTickets} from '../lib/fares.mjs';
import {fetchServiceCalendar} from '../lib/service-calendar.mjs';
import {addDays, today} from '../web/dates.mjs';

// 12306 publishes trains, calendars and tickets from today up to 14 days ahead (the 10th reaches the 24th).
const QUERY_DAYS = 14;
const TICKET_TTL = 5 * 60 * 1000;
// 12306 answers calendar requests with an occasional 502; a failed request is tried again after these pauses.
const CALENDAR_RETRIES = [500, 1500];
const calendars = new Map();
const tickets = new Map();

// What two calendars of one train fetched for different dates say together: each covers a range of days, and a
// train with days listed in either is listed.
export const mergeCalendars = (known, calendar) => !known ? calendar
  : {...calendar, unlisted: Boolean(known.unlisted && calendar.unlisted), days: {...known.days, ...calendar.days}};

// One calendar covers a range of days; a date outside it asks 12306 again (see verified-search.mjs).
export async function fetchCalendar(code, date) {
  const known = calendars.get(code);
  if (known && (known.unlisted || known.days[date] != null)) return known;
  for (let attempt = 0; ; attempt++) {
    try {
      const calendar = await fetchServiceCalendar(code, date);
      calendars.set(code, mergeCalendars(calendars.get(code), calendar));
      return calendars.get(code);
    } catch (error) {
      if (attempt === CALENDAR_RETRIES.length) throw error;
      await new Promise(resolve => setTimeout(resolve, CALENDAR_RETRIES[attempt]));
    }
  }
}

// Also rejects dates that do not exist, such as 2026-11-31, which date arithmetic would roll into December.
export function checkQueryDate(date) {
  if (!Number.isFinite(Date.parse(date)) || addDays(date, 0) !== date) throw new Error(`日期 ${date} 无效`);
  const last = addDays(today(), QUERY_DAYS);
  if (date < today() || date > last) throw new Error(`12306 只能查询今天（${today()}）起 ${QUERY_DAYS} 天内、到 ${last} 为止的车次，${date} 不在范围内`);
}

// Left tickets between two telecodes on an ISO date, shared for a few minutes between legs and tool calls.
export async function leftTickets(from, to, date) {
  checkQueryDate(date);
  const key = `${from}-${to}-${date}`;
  const cached = tickets.get(key);
  if (cached && Date.now() - cached.at < TICKET_TTL) return cached.result;
  const result = fetchLeftTickets(from, to, date);
  tickets.set(key, {at: Date.now(), result});
  result.catch(() => tickets.delete(key));
  return result;
}
