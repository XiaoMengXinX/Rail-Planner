import {addDays,formatTime} from './dates.mjs';
import {searchWindow,expandResult,planResult} from './router.mjs';

const DAY=1440;

// An unlisted train has no calendar: strict verification treats it as never running, otherwise the
// offline rules decide.
export function installCalendar(network,calendar,strict=false) {
  const value=calendar.unlisted?{...calendar,excluded:strict}:calendar;
  network.serviceCalendars.set(calendar.code,value);
  return value;
}

// What a left-ticket row says about whether its train runs that day: true when it is on sale or about to be, false
// when 12306 marks it stopped, null otherwise and without a row, for the calendar to decide.
export const runsByTickets = train => !train ? null : train.status.includes('停运') ? false
  : train.status === '预订' || train.status.endsWith('起售') ? true : null;

// The station pairs one left-ticket query is likely to cover, which joins requests in flight: 12306 widens a query to
// every station of the two stations' cities (`cities`, their city codes), except when both are in one city, where it
// answers for the pair asked alone (沈阳→沈阳北 lists only SYT-SBT). An answer still holds only the pairs it lists.
export const ticketScope=(from,to,cities)=>(cities[0]===cities[1]?[from,to]:cities).join('-');

// The left-ticket row of a ride from telecode `from` to `to` under one of `codes`, leaving and arriving at the
// timetable's "HH:MM" clocks, in an answer by "FROM-TO" pair and code. 12306 can list a train under a telecode
// station_name.js lacks (the western Hainan ring trains reach 三亚 as JUQ, not SEQ); as the answer covers every station
// of both cities, a train missing from the pair asked is found by code and clocks under the other pairs.
export function ticketRow(pairs,from,to,codes,departure,arrival) {
  const asked=pairs?.[`${from}-${to}`],row=asked&&codes.map(code=>asked[code]).find(Boolean);
  if(row||!pairs)return row??null;
  for(const trains of Object.values(pairs))for(const code of codes) {
    if(trains[code]?.departure===departure&&trains[code].arrival===arrival)return trains[code];
  }
  return null;
}

// Whether the train of each leg runs on its day: by the leg's left tickets when `fetchTickets` (from, to, date and
// the two stations' 12306 cities, giving the answer by pair and code, or null when it cannot tell) shows the train on
// sale or stopped, else by the 12306 calendar, which goes by code alone and can name another train. A day stopped by
// tickets is kept on the network like a calendar's, for the next search.
async function checkRunning(network,query,legs,{fetchCalendar,fetchTickets}) {
  const flags=await Promise.all(legs.map(async leg=>{
    const train=network.trains[leg.trainIndex],code=train.c[0],date=addDays(query.date,leg.originDay).replaceAll('-','');
    const [board,alight]=[train.s[leg.board],train.s[leg.alight]],[from,to]=[board[0],alight[0]].map(id=>network.stations[id]);
    const pairs=fetchTickets&&from[3]&&to[3]
      ?await fetchTickets(from[3],to[3],addDays(query.date,leg.originDay+Math.floor(board[2]/DAY)),[from[4]||from[3],to[4]||to[3]]).catch(()=>null)
      :null;
    const runs=runsByTickets(ticketRow(pairs,from[3],to[3],[train.c[board[5]],...train.c],formatTime(board[2]%DAY),formatTime(alight[1]%DAY)));
    if(runs===false) {
      const known=network.serviceCalendars.get(code);
      network.serviceCalendars.set(code,{...known,code,days:{...known?.days,[date]:'0'}});
    }
    if(runs!=null)return {code,flag:runs?'1':'0'};
    let calendar=network.serviceCalendars.get(code);
    if(!calendar||(!calendar.unlisted&&calendar.days[date]==null)) {
      try {
        const fetched=await fetchCalendar(code,date);
        // A calendar fetched for another date can overlap a stop already confirmed by tickets.
        const known=network.serviceCalendars.get(code);
        calendar=installCalendar(network,{...fetched,days:{...fetched.days,...known?.days}},query.strict);
      } catch(error) {throw new Error(`无法核验 ${code} 的开行状态（${error.message}）`);}
    }
    if(calendar.unlisted)return {code,flag:'unlisted'};
    if(calendar.days[date]==null)throw new Error(`${code} 的始发日期不在官方开行日历范围内`);
    return {code,flag:calendar.days[date]};
  }));
  return {stopped:flags.filter(s=>s.flag==='0').map(s=>s.code),unlisted:new Set(flags.filter(s=>s.flag==='unlisted').map(s=>s.code))};
}

function finish(network,candidate,unlisted,verification) {
  const result=expandResult(network,candidate);
  result.legs=result.legs.map(leg=>({...leg,unlisted:unlisted.has(leg.codes[0])}));
  return {...result,verification};
}

// `search` defaults to the JS router; the app passes the WebAssembly one, which returns the same results.
export async function searchVerified(network,query,{fetchCalendar,fetchTickets,onProgress,search=q=>searchWindow(network,q)}) {
  const started=performance.now();
  let rejected=0,unlistedRejected=0;
  // Calendars persist in the page's daily cache behind fetchCalendar; a search only keeps its working set.
  network.serviceCalendars=new Map();
  for(let attempt=0;attempt<40;attempt++) {
    if(performance.now()-started>120000)throw new Error('开行核验超时，请缩小日期范围后重试');
    const candidate=search(query);
    if(!candidate.found)return {...candidate,verification:{rejected,unlistedRejected}};
    onProgress?.({stage:'verifying'});
    const {stopped,unlisted}=await checkRunning(network,query,candidate.legs,{fetchCalendar,fetchTickets});
    if(stopped.length||(query.strict&&unlisted.size)) {
      rejected+=stopped.length;if(query.strict)unlistedRejected+=unlisted.size;
      onProgress?.({stage:'rerouting',rejected:rejected+unlistedRejected});continue;
    }
    return finish(network,candidate,unlisted,{rejected,unlistedRejected});
  }
  throw new Error('停运班次过多，请缩小日期范围后重试');
}

export async function verifyPlan(network,query,plan,{fetchCalendar,fetchTickets,onProgress}) {
  network.serviceCalendars=new Map();
  const candidate=planResult(network,query,plan);
  onProgress?.({stage:'verifying'});
  const {stopped,unlisted}=await checkRunning(network,query,candidate.legs,{fetchCalendar,fetchTickets});
  if(stopped.length)throw new Error(`${stopped.join('、')} 当日停运`);
  if(query.strict&&unlisted.size)throw new Error(`${[...unlisted].join('、')} 未经 12306 核验`);
  return finish(network,candidate,unlisted,{rejected:0,unlistedRejected:0});
}
