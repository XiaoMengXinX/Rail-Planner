import {addDays} from './dates.mjs';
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

// Whether the train of each leg runs on its day: by the leg's left tickets when `fetchTickets` (from, to, date and
// the two stations' 12306 cities, giving that pair's trains by code, or null when it cannot tell) shows the train on
// sale or stopped, else by the 12306 calendar, which goes by code alone and can name another train. A day stopped by
// tickets is kept on the network like a calendar's, for the next search.
async function checkRunning(network,query,legs,{fetchCalendar,fetchTickets}) {
  const flags=await Promise.all(legs.map(async leg=>{
    const train=network.trains[leg.trainIndex],code=train.c[0],date=addDays(query.date,leg.originDay).replaceAll('-','');
    const [board,alight]=[train.s[leg.board],train.s[leg.alight]],[from,to]=[board[0],alight[0]].map(id=>network.stations[id]);
    const trains=fetchTickets&&from[3]&&to[3]
      ?await fetchTickets(from[3],to[3],addDays(query.date,leg.originDay+Math.floor(board[2]/DAY)),[from[4]||from[3],to[4]||to[3]]).catch(()=>null)
      :null;
    const runs=runsByTickets(trains?.[train.c[board[5]]]??train.c.map(other=>trains?.[other]).find(Boolean));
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
