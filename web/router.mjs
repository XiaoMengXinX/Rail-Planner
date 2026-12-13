// Timetable-aware, resource-constrained label-setting search. No dependencies.
const DAY = 1440;
const MILLIS_DAY = 86400000;

// Days since the epoch for 20261028 or '2026-10-28'.
export function dateDay(value) {
  const s = String(value).replaceAll('-', '');
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6)-1, +s.slice(6, 8))/MILLIS_DAY;
}

// Train types by code prefix; O covers unprefixed and other codes. Queries list the allowed ones. Since
// 2026-11-25 conventional passenger trains are Z, N and V (Y runs tourist trains); from 2026-12-28 T and K are
// EMU classes.
export const TRAIN_TYPES = 'GTKDCSZNVYO';
export const PLAIN_TYPES = 'ZNV';
function typeBit(code) {
  const index = TRAIN_TYPES.indexOf(code[0]);
  return 1 << (index < 0 ? TRAIN_TYPES.indexOf('O') : index);
}
export const typeMask = types => [...types].reduce((mask, type) => mask | 1 << TRAIN_TYPES.indexOf(type), 0);

class Heap {
  constructor(compare) { this.items = []; this.compare = compare; }
  push(item) {
    const a = this.items; a.push(item);
    let i = a.length-1;
    while (i) { const p = (i-1)>>1; if (this.compare(a[p], item) <= 0) break; a[i] = a[p]; i = p; }
    a[i] = item;
  }
  pop() {
    const a = this.items, top = a[0], last = a.pop();
    if (a.length) {
      let i = 0;
      while (i*2+1 < a.length) {
        let j = i*2+1;
        if (j+1 < a.length && this.compare(a[j+1], a[j]) < 0) j++;
        if (this.compare(last, a[j]) <= 0) break;
        a[i] = a[j]; i = j;
      }
      a[i] = last;
    }
    return top;
  }
  get length() { return this.items.length; }
}

export function createNetwork(data) {
  const departures = Array.from({length:data.stations.length}, () => []);
  const trains = data.trains.map((train, index) => {
    train.s.forEach((s, i) => {
      if (s[2] >= 0 && i < train.s.length-1) departures[s[0]].push([index, i]);
    });
    return {...train, type:typeBit(train.c[0]), fromDay:dateDay(train.f), toDay:dateDay(train.t),
      cancellations:(train.x??[]).map(([kind,from,to])=>({kind,from:dateDay(from),to:dateDay(to)}))};
  });
  // Stations sharing an lltskb group with this one, for transfers that change station.
  const sameCity = data.stations.map(() => new Set());
  for (const group of data.groups ?? []) for (const a of group) for (const b of group) if (a !== b) sameCity[a].add(b);
  return {...data, trains, departures, sameCity:sameCity.map(set => [...set]), serviceCalendars:new Map()};
}

export function operates(network, train, originDay) {
  if (originDay < train.fromDay || originDay > train.toDay) return false;
  let state=-1;
  for(const record of train.cancellations) {
    if(originDay<record.from||originDay>record.to)continue;
    if(state===-1&&record.kind!==2)state=record.kind;
    else if(state===0&&record.kind===1)state=1;
    else if(state===1&&record.kind===2)state=2;
    else if(state===2&&record.kind===0)state=0;
  }
  if(state===1)return false;
  const calendar=network.serviceCalendars.get(train.c[0]);
  if(calendar&&(calendar.excluded||calendar.days[new Date(originDay*MILLIS_DAY).toISOString().slice(0,10).replaceAll('-','')]==='0'))return false;
  const [rawPeriod, mask] = network.rules[train.r];
  const period = rawPeriod || 1;
  // Arithmetic rather than JS bitwise operators: masks can exceed 32 bits.
  return period === 1 || Math.floor(mask / 2**((originDay-train.fromDay)%period))%2 === 1;
}

function nextDeparture(network, train, stop, ready, deadline, queryDay) {
  const minute = train.s[stop][2];
  let day = Math.max(Math.ceil((ready-minute)/DAY), train.fromDay-queryDay);
  const end = Math.min(Math.floor((deadline-minute)/DAY), train.toDay-queryDay);
  for (; day <= end; day++) {
    if (operates(network, train, queryDay+day)) return [minute+day*DAY, day];
  }
  return null;
}

// `cityPairs` overrides the same-city transfer time per station pair; false removes that transfer.
const moveCost = (cityTransfer, cityPairs, from, to) => cityPairs?.[`${from}-${to}`] ?? cityTransfer;

function stepCost(mode, a, b) {
  return Math.max(0, mode==='shortest'?b[3]-a[3]:b[1]-(a[2]>=0?a[2]:a[1]));
}

function extendBound(network, edges, bound, seeds, mode, types, cityTransfer, cityPairs) {
  const queue = new Heap((a, b) => a[0]-b[0]);
  for(const station of seeds)queue.push([bound[station],station]);
  while (queue.length) {
    const [cost, station] = queue.pop();
    if (cost > bound[station]) continue;
    const relax = (next, value) => { if (value < bound[next]) { bound[next] = value; queue.push([value, next]); } };
    const list = edges[station];
    for (let i = 0; i < list.length; i += 3) if (list[i+2] & types) relax(list[i], cost+list[i+1]);
    if (cityTransfer === null) continue;
    for (const other of network.sameCity[station]) {
      const move = moveCost(cityTransfer, cityPairs, other, station);
      if (move !== false) relax(other, cost+(mode === 'shortest' ? 0 : move));
    }
  }
  return bound;
}

// Lower bound of the remaining minutes (fastest) or kilometres (shortest) from every station to `to`: a
// backward Dijkstra over consecutive stops that ignores waiting, dwell and dates. Infinity means `to` cannot
// be reached at all. Cached because verified searches repeat the same query; by the cityPairs object, which
// callers replace rather than change, as a key built from its thousands of pairs would cost more than a lookup.
function remainingBound(network, to, mode, types, cityTransfer, cityPairs) {
  const key = `${mode}:${to}:${types}:${cityTransfer}`;
  network.bounds ??= new WeakMap();
  const pairsKey = cityPairs ?? network;
  if (!network.bounds.has(pairsKey)) network.bounds.set(pairsKey, new Map());
  const bounds = network.bounds.get(pairsKey);
  if (bounds.has(key)) return bounds.get(key);
  network.reverse ??= {};
  network.reverse[mode] ??= (() => {
    const edges = Array.from({length:network.stations.length}, () => []);
    for (const train of network.trains) {
      if (mode === 'shortest' && train.d === false) continue;
      for (let i = 1; i < train.s.length; i++) {
        const [a, b] = [train.s[i-1], train.s[i]];
        edges[b[0]].push(a[0], stepCost(mode,a,b), train.type);
      }
    }
    return edges;
  })();
  const edges = network.reverse[mode];
  const bound = new Float64Array(network.stations.length).fill(Infinity);
  bound[to] = 0;
  bounds.set(key, extendBound(network, edges, bound, [to], mode, types, cityTransfer, cityPairs));
  return bound;
}

const viaBoundCache=new WeakMap();
// Lower bound to the destination through each required line or station in isolation. The maximum of the uncovered
// ones' bounds stays admissible even if several can be covered by the same train.
function viaBounds(network, via, bound, mode, types, cityTransfer, cityPairs) {
  if(!viaBoundCache.has(via))viaBoundCache.set(via,new WeakMap());
  const cache=viaBoundCache.get(via);
  if(cache.has(bound))return cache.get(bound);
  const result=[];
  for(let bit=1n;bit<=via.all;bit<<=1n){
    const distances=new Float64Array(network.stations.length).fill(Infinity),seeds=new Set();
    for(const [index,sections] of via.byTrain){
      const train=network.trains[index];
      if(!(train.type&types)||(mode==='shortest'&&train.d===false))continue;
      for(let i=0;i<sections.length;i++)if(sections[i]&bit){
        const [from,to]=[train.s[i],train.s[i+1]],cost=stepCost(mode,from,to)+bound[to[0]];
        if(cost<distances[from[0]]){distances[from[0]]=cost;seeds.add(from[0]);}
      }
    }
    for(const [station,bits] of via.at)if((bits&bit)&&bound[station]<distances[station]){distances[station]=bound[station];seeds.add(station);}
    extendBound(network,network.reverse[mode],distances,seeds,mode,types,cityTransfer,cityPairs);
    result.push({bit,distances});
  }
  cache.set(bound,result);
  return result;
}

// Searches every first boarding on the departure date. A later first departure is a separate resource:
// reaching a station earlier does not erase a later departure, which can improve duration or break an arrival tie.
export function searchWindow(network, query, options={}) {
  const started=performance.now();
  const {from,to,date,arrivalDate,maxTransfers,minTransfer,mode,startMinute=0,lastMinute=DAY-1,endMinute=DAY-1,cityPairs}=query;
  const {via,rank}=options;
  const cityTransfer=maxTransfers===0?null:query.cityTransfer??null;
  const queryDay=dateDay(date),deadline=(dateDay(arrivalDate)-queryDay)*DAY+endMinute+1,types=typeMask(query.types??TRAIN_TYPES);
  const byDistance=mode==='shortest',maxLegs=maxTransfers+1;
  const skip=train=>(byDistance&&train.d===false)||!(train.type&types);
  // The unranked search uses a search without station changes to get an upper bound.
  if(cityTransfer!==null&&!rank&&!via&&options.bound==null) {
    const base=searchWindow(network,{...query,cityTransfer:null},options);
    if(base.found)return searchWindow(network,query,{...options,bound:mode==='shortest'?base.km:base.journeyMinutes});
  }
  const frontiers=Array.from({length:network.stations.length},()=>[]);
  const byArrival=!byDistance&&rank==='arrival';
  const usesKm=byDistance||(!rank&&!via);
  function covers(a,b) {
    if(via&&((a.via|a.pending)&(b.via|b.pending))!==(b.via|b.pending))return false;
    // For earliest arrival, departure and transfer count break a tie before mileage.
    const compareKm=usesKm||(byArrival&&a.start===b.start&&a.legs===b.legs);
    return !compareKm||a.km<=b.km;
  }
  const elapsed=l=>l.time-l.start;
  // Labels are ordered by primary cost plus the remaining bound (A*). The bound is admissible and the
  // secondary costs only grow along a path, so the first label popped at `to` is still the exact optimum.
  const bound=remainingBound(network,to,mode,types,cityTransfer,cityPairs);
  const requiredBounds=via?viaBounds(network,via,bound,mode,types,cityTransfer,cityPairs):[];
  const compare=mode==='shortest'
    ? (a,b)=>a.estimate-b.estimate||elapsed(a)-elapsed(b)||a.legs-b.legs||a.time-b.time
    : byArrival ? (a,b)=>a.estimate-b.estimate||b.start-a.start||a.legs-b.legs||a.km-b.km||0
      : usesKm ? (a,b)=>a.estimate-b.estimate||a.km-b.km||a.legs-b.legs||a.time-b.time
        : (a,b)=>a.estimate-b.estimate||a.time-b.time||a.legs-b.legs;
  const queue=new Heap(compare);
  let checks=0,bestPrimary=options.bound??Infinity;
  const primary=l=>byDistance?l.km:byArrival?l.time:elapsed(l);
  function checkTime() {
    if(++checks%1000===0&&performance.now()-started>60000) {
      const error=new Error('搜索超时，请缩小日期范围或减少换乘次数');
      error.code='TIMEOUT';throw error;
    }
  }
  function keep(c) {
    checkTime();
    if(c.station!==to&&c.legs===maxLegs)return;
    if(via&&(c.station===from||(c.station===to&&c.via!==via.all)))return;
    let remaining=bound[c.station];
    for(const {bit,distances} of requiredBounds)if(!((c.via|c.pending)&bit))remaining=Math.max(remaining,distances[c.station]);
    c.estimate=primary(c)+remaining;
    if(remaining===Infinity||c.estimate>bestPrimary||(!byDistance&&c.time+remaining>=deadline))return;
    const frontier=frontiers[c.station];
    // A label reached by changing station can board at once but cannot change station again.
    c.ready=c.moved?c.time:c.time+minTransfer;
    // The frontier is an antichain, so a covered candidate covers none of it and nothing is dropped early.
    let kept=0;
    for(let i=0;i<frontier.length;i++) {
      const l=frontier[i];
      if(l.ready<=c.ready&&l.start>=c.start&&l.legs<=c.legs&&(!l.moved||c.moved)&&covers(l,c))return;
      if(c.ready<=l.ready&&c.start>=l.start&&c.legs<=l.legs&&(!c.moved||l.moved)&&covers(c,l))l.dead=true;
      else frontier[kept++]=l;
    }
    frontier.length=kept;
    frontier.push(c);queue.push(c);
    if(c.station===to)bestPrimary=Math.min(bestPrimary,primary(c));
  }
  const ridden=(label,run)=>{
    for(;label;label=label.parent)if(label.run===run)return true;
    return false;
  };
  function ride(trainIndex,board,departure,originDay,parent) {
    const train=network.trains[trainIndex],start=parent?.start??departure;
    // A run is the train of one origin day; records split from one by ticket times (train.run) share it. Boarding
    // another run after a change covers what changing trains at the boarding station, and at the station left for
    // it (pending), covers. Getting back on a run ridden before does not: it only continues that run, whether just
    // left or caught up with on another train, though what the trains in between covered counts.
    const run=via&&`${train.run??trainIndex}:${originDay}`;
    const sections=via?.byTrain.get(trainIndex);
    let covered=parent?.via??0n;
    if(via&&parent&&!ridden(parent,run))covered|=parent.pending|(via.at.get(train.s[board][0])??0n);
    for(let alight=board+1;alight<train.s.length;alight++) {
      const stop=train.s[alight],arrival=stop[1]+originDay*DAY;
      if(arrival>=deadline)break;
      const km=stop[3]-train.s[board][3];
      if(sections)covered|=sections[alight-1];
      if(arrival>=departure&&(train.d===false||km>=0)) {
        keep({station:stop[0],time:arrival,start,via:covered,km:train.d===false?Infinity:(parent?.km??0)+km,
          legs:(parent?.legs??0)+1,parent,dead:false,run,pending:0n,
          leg:{trainIndex,board,alight,originDay,departure,arrival,km:train.d===false?null:km}});
      }
      if(via&&(stop[0]===from||stop[0]===to))break;
    }
  }
  // Boarding minutes are relative to the train's origin day, which may precede the departure date.
  for(const [trainIndex,board] of network.departures[from]) {
    const train=network.trains[trainIndex];
    if(skip(train))continue;
    const minute=train.s[board][2],day=Math.ceil((startMinute-minute)/DAY);
    if(minute+day*DAY<=lastMinute&&operates(network,train,queryDay+day))ride(trainIndex,board,minute+day*DAY,day,null);
  }
  while(queue.length) {
    const current=queue.pop();
    if(current.dead)continue;
    if(current.station===to) {
      const legs=[];
      for(let label=current;label;label=label.parent)if(label.leg)legs.push(label.leg);
      legs.reverse();
      return {found:true,legs,departure:current.start,arrival:current.time,journeyMinutes:elapsed(current),
        km:Number.isFinite(current.km)?current.km:null,transfers:current.legs-1};
    }
    checkTime();
    // Waiting to board spends time without reducing the remaining travel bound.
    const latest=byDistance?deadline-1
      : Math.min(deadline-1,byArrival?bestPrimary:current.start+bestPrimary)-(current.estimate-primary(current));
    if(current.ready<=latest) {
      for(const [trainIndex,board] of network.departures[current.station]) {
        const train=network.trains[trainIndex];
        if(skip(train))continue;
        const next=nextDeparture(network,train,board,current.ready,latest,queryDay);
        if(next)ride(trainIndex,board,next[0],next[1],current);
      }
    }
    if(cityTransfer===null||current.moved)continue;
    for(const station of network.sameCity[current.station]) {
      const move=moveCost(cityTransfer,cityPairs,current.station,station);
      if(move===false||current.time+move>=deadline||station===to||!network.departures[station].length)continue;
      keep({...current,station,time:current.time+move,parent:current,leg:null,moved:true,dead:false,
        pending:via?.at.get(current.station)??0n});
    }
  }
  return {found:false};
}

// Rebuilds a shared plan of [code, board station, alight station, boarding day] legs against the timetable
// and the query's constraints. Throws with the first reason the plan cannot be ridden.
export function planResult(network, query, plan) {
  const {from,to,date,arrivalDate,maxTransfers,minTransfer,startMinute=0,endMinute=DAY-1,cityTransfer=null,cityPairs}=query;
  const queryDay=dateDay(date),deadline=(dateDay(arrivalDate)-queryDay)*DAY+endMinute+1;
  const name=station=>network.stations[station][0],types=typeMask(query.types??TRAIN_TYPES);
  if(!plan.length||plan.length>maxTransfers+1)throw new Error('换乘次数不符');
  const legs=plan.map(([code,board,alight,day])=>{
    for(const [trainIndex,train] of network.trains.entries()) {
      if(!train.c.includes(code))continue;
      if(!(train.type&types))throw new Error(`${code} 不在所选车次类型内`);
      const i=train.s.findIndex((s,k)=>s[0]===board&&s[2]>=0&&k<train.s.length-1);
      if(i<0)continue;
      const j=train.s.findIndex((s,k)=>s[0]===alight&&k>i);
      if(j<0)continue;
      const originDay=day-Math.floor(train.s[i][2]/DAY),km=train.s[j][3]-train.s[i][3];
      const departure=train.s[i][2]+originDay*DAY,arrival=train.s[j][1]+originDay*DAY;
      if(arrival<departure||(train.d!==false&&km<0)||!operates(network,train,queryDay+originDay))continue;
      return {trainIndex,board:i,alight:j,originDay,departure,arrival,km:train.d===false?null:km};
    }
    throw new Error(`${code} 当日不在${name(board)}至${name(alight)}间运行`);
  });
  const station=(leg,stop)=>network.trains[leg.trainIndex].s[stop][0];
  if(station(legs[0],legs[0].board)!==from||station(legs.at(-1),legs.at(-1).alight)!==to)throw new Error('出发站或到达站不符');
  if(legs[0].departure<startMinute||legs[0].departure>=DAY)throw new Error('出发时间不符');
  if(legs.at(-1).arrival>=deadline)throw new Error('晚于最晚到达时间');
  for(let k=1;k<legs.length;k++) {
    const [a,b]=[station(legs[k-1],legs[k-1].alight),station(legs[k],legs[k].board)];
    const gap=a===b?minTransfer:cityTransfer!==null&&network.sameCity[a].includes(b)?moveCost(cityTransfer,cityPairs,a,b):false;
    if(gap===false)throw new Error(`不能从${name(a)}换乘至${name(b)}`);
    if(legs[k].departure<legs[k-1].arrival+gap)throw new Error(`${name(a)}换乘时间不足`);
  }
  const kms=legs.map(leg=>leg.km);
  return {found:true,legs,departure:legs[0].departure,arrival:legs.at(-1).arrival,
    journeyMinutes:legs.at(-1).arrival-legs[0].departure,km:kms.includes(null)?null:kms.reduce((a,b)=>a+b,0),transfers:legs.length-1};
}

export function expandResult(network, result) {
  return {...result, legs:result.legs.map(leg => {
    const train = network.trains[leg.trainIndex];
    return {...leg, trainId:train.id, name:train.n, codes:train.c,
      stops:train.s.slice(leg.board,leg.alight+1).map((stop,i) => ({
        station:network.stations[stop[0]][0], stationId:stop[0],
        arrival:leg.board+i === 0 ? null : stop[1]+leg.originDay*DAY,
        departure:stop[2] < 0 ? null : stop[2]+leg.originDay*DAY,
        km:train.d === false?null:stop[3]-train.s[leg.board][3], platform:stop[4], code:train.c[stop[5]]
      }))};
  })};
}
