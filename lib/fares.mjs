import {reach} from './http.mjs';

const BASE = 'https://kyfw.12306.cn/otn/';
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const SEATS = {
  9: '商务座', P: '特等座', D: '优选一等座', M: '一等座', O: '二等座', A: '高级动卧', F: '动卧',
  I: '一等卧', J: '二等卧', 6: '高级软卧', 4: '软卧', 3: '硬卧', 2: '软座', 1: '硬座', Q: '观光座',
};

// yp_info_new holds 10-character groups: seat code, fare in 0.1 yuan, seats left; 3000 or more marks standing
// tickets sold at that seat's fare, with the standing count above 3000. Like 12306's own pages, counts above
// 20 read 有 (seated classes report them as 21). A sold-out class takes the waitlist (候补) when the train does
// and the class is not one of `noWaitlist`; standing tickets never do.
function parseSeats(info, waitlist, noWaitlist) {
  return (info?.match(/.{10}/g) ?? []).map(group => {
    const count = Number(group.slice(6));
    const standing = count >= 3000, left = standing ? count - 3000 : count;
    return {seat: standing ? '无座' : SEATS[group[0]] ?? '其他席位', price: Number(group.slice(1, 6)) / 10, left: left > 20 ? '有' : left,
      ...(left === 0 && waitlist && !standing && !noWaitlist.includes(group[0]) && {waitlist: true})};
  }).filter(seat => seat.price > 0);
}

// Each left-ticket row is '|'-separated: [1] booking button text, [3] train code, [6]/[7] boarding/alighting
// telecodes, [8]/[9] departure/arrival, [10] duration, [11] whether it can be booked online, [37] whether the
// train takes the waitlist, [38] seat codes it does not take on the waitlist, [39] yp_info_new.
export function parseLeftTickets(payload, from, to) {
  const rows = payload?.data?.result;
  if (payload?.status === false || !Array.isArray(rows)) throw new Error('12306 未返回余票信息');
  const trains = {};
  for (const row of rows) {
    const fields = row.split('|');
    if (fields[6] !== from || fields[7] !== to) continue;
    trains[fields[3]] = {departure: fields[8], arrival: fields[9], duration: fields[10], status: fields[1],
      bookable: fields[11] === 'Y', seats: parseSeats(fields[39], fields[37] === '1', fields[38])};
  }
  return trains;
}

export function parseFares(payload, from, to) {
  const fares = {};
  for (const [code, {seats}] of Object.entries(parseLeftTickets(payload, from, to))) {
    let cheapest = null;
    for (const {seat, price} of seats) if (!cheapest || price < cheapest.price) cheapest = {seat, price};
    if (cheapest) fares[code] = cheapest;
  }
  return fares;
}

// The query endpoint only answers with the cookies the init page sets, and occasionally moves (c_url). Concurrent
// queries share one session, opened once; a query that finds it stale drops it only if no other has replaced it.
const SESSION_TTL = 30 * 60 * 1000;
let session = null;

async function openSession() {
  const response = await reach('12306', `${BASE}leftTicket/init`, {headers: {'User-Agent': USER_AGENT}, signal: AbortSignal.timeout(10000)});
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  if (!cookie) throw new Error('12306 会话建立失败');
  return {cookie, endpoint: 'leftTicket/queryG'};
}

// `from` and `to` must be telecodes and `date` an ISO date inside the presale period.
async function queryLeftTickets(from, to, date) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!session || Date.now() > session.expires) session = {opened: openSession(), expires: Date.now() + SESSION_TTL};
    const shared = session;
    const drop = () => {
      if (session === shared) session = null;
    };
    const current = await shared.opened.catch(error => {
      drop();
      throw error;
    });
    const query = new URLSearchParams({
      'leftTicketDTO.train_date': date, 'leftTicketDTO.from_station': from, 'leftTicketDTO.to_station': to, purpose_codes: 'ADULT',
    });
    const response = await reach('12306', `${BASE}${current.endpoint}?${query}`, {
      headers: {'User-Agent': USER_AGENT, Cookie: current.cookie, Referer: `${BASE}leftTicket/init`},
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) throw new Error(`12306 余票请求失败（${response.status}）`);
    const payload = await response.json().catch(() => null);
    if (!payload) drop();
    else if (payload.c_url) current.endpoint = payload.c_url;
    else return payload;
  }
  throw new Error('12306 余票查询失败');
}

export const fetchLeftTickets = async (from, to, date) => parseLeftTickets(await queryLeftTickets(from, to, date), from, to);
export const fetchFares = async (from, to, date) => parseFares(await queryLeftTickets(from, to, date), from, to);
