import test from 'node:test';
import assert from 'node:assert/strict';
import {addDays,formatTime,isDate,today} from '../web/dates.mjs';
import {createNetwork,searchWindow} from '../web/router.mjs';
import {planTrip} from '../mcp/planner.mjs';
import {fetchCalendar,leftTickets} from '../mcp/rail12306.mjs';
import {withTicketStops} from '../mcp/timetable.mjs';
import {htmlParts} from '../mcp/format.mjs';

// A row of the web query: [1] booking button, [3] code, [6]/[7] telecodes, [8]-[10] times, [11] on sale, [37] waitlist, [39] seats.
const row=(code,button,onSale,seats,from='AAA',to='BBB',depart=504,arrive=609)=>{
  const fields=Array(40).fill('');
  Object.assign(fields,{1:button,3:code,6:from,7:to,8:formatTime(depart%1440),9:formatTime(arrive%1440),10:formatTime(arrive-depart),11:onSale,37:'1',39:seats});
  return fields.join('|');
};

test('left tickets fall back to the web query, serve every station pair of the two cities and keep trains not on sale yet off the waitlist',async t=>{
  const asked=[],logged=[];
  t.mock.method(globalThis,'fetch',async url=>{
    url=String(url);asked.push(url);
    if(url.includes('leftTicket/init'))return new Response('',{headers:{'Set-Cookie':'JSESSIONID=1; Path=/'}});
    if(url.includes('leftTicket/query'))return Response.json({status:true,data:{result:[
      row('G7507','8点15分起售','IS_TIME_NOT_BUY','O013600000M022800000'),
      row('G7101','预订','Y','O010800000M017200015'),
      row('G7103','预订','Y','O010800021','AAC','BBB'),
    ]}});
    return new Response('',{status:503});
  });
  t.mock.method(console,'error',message=>logged.push(message));
  const date=addDays(today(),14);
  const trains=(await leftTickets('AAA','BBB',date,['A','B']))['AAA-BBB'];
  assert.ok(asked[0].startsWith('https://')&&!asked[0].includes('kyfw'),'tickets.wasm is asked first');
  assert.match(logged[0],/fall back to the web query/);
  assert.deepEqual(trains.G7507,{departure:'08:24',arrival:'10:09',duration:'01:45',status:'8点15分起售',bookable:false,saleOpens:'8点15分起售',
    seats:[{seat:'二等座',price:136,left:0},{seat:'一等座',price:228,left:0}]});
  assert.equal(trains.G7101.saleOpens,undefined);
  assert.deepEqual(trains.G7101.seats,[{seat:'二等座',price:108,left:0,waitlist:true},{seat:'一等座',price:172,left:15}]);
  const queries=asked.length;
  assert.deepEqual(Object.keys((await leftTickets('AAC','BBB',date,['A','B']))['AAC-BBB']),['G7103']);
  assert.equal(asked.length,queries,'another station pair of the same cities is answered from the first query');
  await leftTickets('AAA','AAB',date,['A','A']);
  const sameCity=asked.length;
  await leftTickets('AAC','AAB',date,['A','A']);
  assert.ok(asked.length>sameCity,'a pair within one city is asked on its own');
});

test('left tickets and fares refresh after ten minutes',async t=>{
  const date=today(), queried=[];
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  t.mock.method(console,'error',()=>{});
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname.endsWith('leftTicket/init'))return new Response('',{headers:{'Set-Cookie':'JSESSIONID=1; Path=/'}});
    if(url.pathname.includes('leftTicket/query')){
      queried.push(url.href);
      const seats=queried.length===1?'O010800021':'O012300002';
      return Response.json({status:true,data:{result:[row('G42','预订','Y',seats,'BBA','BBC')]}});
    }
    return new Response('',{status:503});
  });
  const read=async()=> (await leftTickets('BBA','BBC',date,['BBA','BBC']))['BBA-BBC'].G42.seats[0];
  const original=await read();
  now+=599999;
  assert.deepEqual(await read(),original);
  assert.equal(queried.length,1);
  now++;
  assert.deepEqual(await read(),{seat:'二等座',price:123,left:2});
  assert.equal(queried.length,2);
});

test('calendar refresh only renews the dates 12306 returned, and unlisted status expires',async t=>{
  let now=Date.now(), listed=false, calls=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.match(String(url),/\/queryTrainDiagram$/);
    const query=new URLSearchParams(init.body), date=query.get('queryDate');
    calls++;
    if(query.get('trainCode')==='G44'&&!listed)return Response.json({status:false,errorMsg:'M0025'});
    return Response.json({status:true,data:{running_list:[{date,flag:listed?'1':'0'}]}});
  });
  assert.equal((await fetchCalendar('G43','20261213')).days['20261213'],'0');
  assert.equal((await fetchCalendar('G44','20261213')).unlisted,true);
  now+=1800000;
  assert.equal((await fetchCalendar('G43','20261214')).days['20261214'],'0');
  listed=true;
  now+=1799999;
  assert.equal((await fetchCalendar('G43','20261213')).days['20261213'],'0');
  assert.equal((await fetchCalendar('G44','20261213')).unlisted,true);
  assert.equal(calls,3);
  now++;
  assert.deepEqual((await fetchCalendar('G43','20261213')).days,{'20261213':'1','20261214':'0'});
  assert.equal((await fetchCalendar('G44','20261213')).days['20261213'],'1');
  assert.equal(calls,5);
});

test('ticket cards mark the station visits that match the ticket times on a loop',async()=>{
  const stations=[['合肥'],['蚌埠南'],['淮南南']];
  const network=createNetwork({stations,rules:[[1,1]],trains:[{
    id:1,n:'C3171/C3174',c:['C3171','C3174'],f:20261212,t:20261212,r:0,
    s:[[0,1300,1300,0,'',0],[1,1360,1362,80,'',0],[0,1420,1422,160,'',0],
      [1,1470,1472,240,'',1],[2,1490,1492,280,'',1],[0,1520,-1,320,'',1]],
  }]});
  const timetable={byName:new Map(stations.map(([name],i)=>[name,i])),name:i=>stations[i][0],exclusive:fn=>fn(network)};
  const result=await withTicketStops(timetable,{date:'2026-12-13',from:'蚌埠南',to:'合肥',trains:[
    {train:'C3174',departure:'00:32',arrival:'01:20',duration:'00:48',seats:[]},
  ]});
  assert.deepEqual([result.trains[0].boardIndex,result.trains[0].alightIndex],[3,5]);
  const conflict=await withTicketStops(timetable,{...result,trains:[{train:'C3174',departure:'00:32',arrival:'01:28',duration:'00:56'}]});
  assert.equal(conflict.trains[0].stops,undefined);
  const {body}=htmlParts('tickets',result);
  assert.match(body,/class="stop off"><span class="mark"><\/span><b>合肥<\/b>/);
  assert.match(body,/class="stop end down"><span class="mark"><\/span><b>蚌埠南<\/b>/);
  assert.match(body,/class="stop ride up down"><span class="mark"><\/span><b>淮南南<\/b>/);
  assert.match(body,/class="stop end up"><span class="mark"><\/span><b>合肥<\/b>/);
});

test('planning with verification enabled and tickets disabled only requests the calendar',async t=>{
  const date=today(), originDate=date.replaceAll('-','');
  const asked=[];
  t.mock.method(globalThis,'fetch',async url=>{
    const path=new URL(url).pathname;
    asked.push(path);
    return path.endsWith('/queryTrainDiagram')
      ? Response.json({status:true,data:{running_list:[{date:originDate,flag:'1'}]}})
      : new Response('',{status:503});
  });

  const stations=[['A','','','AAA','A'],['B','','','BBB','B']];
  const network=createNetwork({stations,rules:[[1,1]],trains:[{
    id:1,n:'G1',c:['G1'],f:+originDate,t:+originDate,r:0,s:[[0,420,420,0,'',0],[1,480,-1,100,'',0]],
  }]});
  const timetable={network,search:(query,options)=>searchWindow(network,query,options),searchFor:other=>(query,options)=>searchWindow(other,query,options),exclusive:fn=>fn(),
    name:id=>stations[id][0],telecode:id=>stations[id][3],city:id=>stations[id][4],sections:()=>[],rollingStock:()=>null};
  const {options}=await planTrip(timetable,{date,origins:[{id:0,minutes:0}],destinations:[{id:1,minutes:0}],
    leaveAfter:0,leaveBefore:1439,arriveBefore:1440,rank:'arrival',limit:1,maxTransfers:0,minTransfer:15,verify:true,tickets:false});

  assert.deepEqual(asked,['/wxxcx/wechat/bigScreen/queryTrainDiagram']);
  assert.equal(options[0].legs[0].train,'G1');
  assert.equal(options[0].legs[0].seats,undefined);
});

test('a sold-out intermediate-transfer option is replaced on the next search',async t=>{
  const date=today(), day=+date.replaceAll('-','');
  const stations=['AAA','AAB','AAC','AAD','AAE','AAF'].map((code,i)=>[`站${i}`,'','',code,code]);
  const rides=[
    [0,1,480,500,['甲线']],[1,2,515,525,[]],[2,5,540,560,['乙线']],
    [0,3,480,515,['甲线']],[3,5,530,580,['乙线']],
    [0,4,480,520,['甲线']],[4,5,535,595,['乙线']],[0,5,480,615,['甲线','乙线']],
  ];
  const codes=rides.map((_,i)=>`G${101+i}`);
  const inspected=new Set();
  t.mock.method(console,'error',()=>{});
  t.mock.method(globalThis,'fetch',async input=>{
    const url=new URL(input);
    if(url.pathname.endsWith('leftTicket/init'))return new Response('',{headers:{'Set-Cookie':'JSESSIONID=1; Path=/'}});
    if(url.pathname.includes('leftTicket/query')){
      const results=rides.flatMap(([a,b,depart,arrive],i)=>{
        const from=stations[a][3], to=stations[b][3];
        if(url.searchParams.get('leftTicketDTO.from_station')!==from||url.searchParams.get('leftTicketDTO.to_station')!==to)return [];
        inspected.add(codes[i]);
        return [row(codes[i],'预订','Y',i===4?'O010800000':'O010800021',from,to,depart,arrive)];
      });
      return Response.json({status:true,data:{result:results}});
    }
    return new Response('',{status:503});
  });
  const network=createNetwork({stations,rules:[[1,1]],trains:rides.map(([from,to,depart,arrive],i)=>({
    id:i+1,n:codes[i],c:[codes[i]],f:day,t:day,r:0,s:[[from,depart,depart,0,'',0],[to,arrive,-1,100,'',0]],
  }))});
  const stopLines=i=>{
    const [from,to,,,lines]=rides[i];
    return [lines.map(line=>({from:stations[from][0],to:stations[to][0],lines:[line]}))];
  };
  const timetable={network,stopLines,sections:i=>stopLines(i).flat(),search:(query,options)=>searchWindow(network,query,options),searchFor:other=>(query,options)=>searchWindow(other,query,options),exclusive:fn=>fn(),
    name:id=>stations[id][0],telecode:id=>stations[id][3],city:id=>stations[id][4],rollingStock:()=>null};
  const {options}=await planTrip(timetable,{date,origins:[{id:0,minutes:0}],destinations:[{id:5,minutes:0}],
    leaveAfter:0,leaveBefore:1439,arriveBefore:1440,rank:'arrival',limit:3,maxTransfers:null,minTransfer:15,
    verify:false,tickets:true,requireTickets:true,types:'G',via:['甲线','乙线']});
  assert.ok(inspected.has('G105'));
  assert.deepEqual(options.map(option=>option.legs.map(leg=>leg.train)),
    [['G101','G102','G103'],['G106','G107'],['G108']]);
});

test('a single-line trip uses the boarding date and keeps a verified on-board seat change', async t => {
  const date = today(), next = addDays(date, 1), day = Number(next.replaceAll('-', ''));
  const stations = ['XXA', 'XXB', 'XXC'].map(code => [code, '', '', code, code]);
  const network = createNetwork({stations, rules: [[1, 1]], trains: [{
    id: 1, n: 'G61', c: ['G61'], f: day, t: day, r: 0,
    s: [[0, 15, 15, 0, '', 0], [1, 45, 47, 50, '', 0], [2, 75, -1, 100, '', 0]],
  }]});
  const parts = [[{from: 'XXA', to: 'XXB', lines: ['甲线']}], [{from: 'XXB', to: 'XXC', lines: ['乙线']}]];
  const name = id => stations[id][0];
  const timetable = {network, name, telecode: name, city: name, stopLines: () => parts, sections: () => parts.flat(),
    exclusive: fn => fn(), rollingStock: () => null, search: (query, options) => searchWindow(network, query, options)};
  const queries = [];
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('leftTicket/init')) return new Response('', {headers: {'Set-Cookie': 'JSESSIONID=1; Path=/'}});
    if (!url.pathname.includes('leftTicket/query')) return new Response('', {status: 503});
    const [from, to, travel] = ['from_station', 'to_station', 'train_date'].map(key => url.searchParams.get('leftTicketDTO.' + key));
    queries.push([from, to, travel]);
    const seats = from === 'XXA' && to === 'XXC' ? 'O010800000' : 'O005400002';
    return Response.json({status: true, data: {result: [row('G61', '预订', 'Y', seats, from, to, from === 'XXA' ? 15 : 47, to === 'XXC' ? 75 : 45)]}});
  });
  const {options: [trip]} = await planTrip(timetable, {date, origins: [{id: 0, minutes: 30}], destinations: [{id: 2, minutes: 0}],
    leaveAfter: 1410, leaveBefore: 1439, arriveBefore: 1600, rank: 'arrival', limit: 1, maxTransfers: 1, minTransfer: 15,
    verify: true, tickets: true, requireTickets: true, seatChange: true, types: 'G', via: '甲线'});
  assert.deepEqual(queries.sort(), [['XXA', 'XXB', next], ['XXA', 'XXC', next], ['XXB', 'XXC', next]]);
  assert.equal(trip.legs[0].seatChange.at, 'XXB');
  assert.equal(trip.fare, 108);
});

function mockTickets(t, rows) {
  const queries = [];
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input);
    if (url.pathname.endsWith('leftTicket/init')) return new Response('', {headers: {'Set-Cookie': 'JSESSIONID=1; Path=/'}});
    if (!url.pathname.includes('leftTicket/query')) return new Response('', {status: 503});
    const [from, to, date] = ['from_station', 'to_station', 'train_date'].map(key => url.searchParams.get('leftTicketDTO.' + key));
    queries.push([from, to, date]);
    return Response.json({status: true, data: {result: rows(from, to, date)}});
  });
  return queries;
}

test('concurrent queries reuse only the endpoints actually returned by 12306', async t => {
  const date = today(), cities = ['S', 'T'];
  const queries = mockTickets(t, (a, b) => b === 'TTD' ? [] :
    [row('G9', '预订', 'Y', 'O010800021', a, b), row('G2', '预订', 'Y', 'O010800021', a, 'TTC')]);
  const read = b => leftTickets('SSA', b, date, cities);
  const results = await Promise.all(['TTA', 'TTB', 'TTC', 'TTB'].map(read));
  assert.ok(results[0]['SSA-TTA'].G9);
  assert.ok(results[1]['SSA-TTB'].G9);
  assert.ok(results[2]['SSA-TTC'].G2);
  assert.equal(results[1], results[3]);
  await read('TTD');
  await read('TTD');
  assert.deepEqual(queries.map(q => q[1]), ['TTA', 'TTB', 'TTD']);
});

function ticketPlan(names, rides) {
  const date = today(), day = Number(date.replaceAll('-', ''));
  const network = createNetwork({stations: names.map(name => [name]), rules: [[1, 1]],
    trains: rides.map(([code, a, b, departure, arrival, middle = []], id) => ({
      id, n: code, c: [code], f: day, t: day, r: 0,
      s: [[a, departure, departure, 0, '', 0], ...middle, [b, arrival, -1, 100, '', 0]],
    }))});
  const name = id => names[id];
  const timetable = {network, name, telecode: name, city: name, rollingStock: () => null,
    sections: () => [{lines: ['甲线']}], stopLines: i => network.trains[i].s.slice(1).map((stop, j) =>
      [{from: name(network.trains[i].s[j][0]), to: name(stop[0]), lines: [j ? '乙线' : '甲线']}]),
    exclusive: fn => fn(), search: (query, options) => searchWindow(network, query, options), searchFor: other => (query, options) => searchWindow(other, query, options)};
  return changes => planTrip(timetable, {date, origins: [{id: 0, minutes: 0}], destinations: [{id: names.length - 1, minutes: 0}],
    leaveAfter: 0, leaveBefore: 1439, arriveBefore: 1440, rank: 'arrival', limit: 1, maxTransfers: 1,
    minTransfer: 15, verify: true, tickets: true, types: 'G', ...changes});
}

test('a later arrival changes the connection and deadline without another ticket lookup', async t => {
  const plan = ticketPlan(['UUA', 'UUB', 'UUC'], [['G1', 0, 1, 480, 540], ['G2', 1, 2, 555, 585], ['G3', 1, 2, 565, 595]]);
  const queries = mockTickets(t, (a, b) => (a === 'UUA' ? [['G1', 480, 548]] : [['G2', 555, 585], ['G3', 565, 595]])
    .map(([code, departure, arrival]) => row(code, '预订', 'Y', 'O010800021', a, b, departure, arrival)));
  for (const rank of ['arrival', 'duration']) {
    const [online, offline] = await Promise.all([plan({rank}), plan({rank, tickets: false, verify: false})]);
    assert.deepEqual(online.options[0].legs.map(l => l.train), ['G1', 'G3']);
    assert.equal(online.options[0].changes[0].waitMinutes, 17);
    assert.deepEqual(offline.options[0].legs.map(l => l.train), ['G1', 'G2']);
    assert.deepEqual((await plan({rank, arriveBefore: 590})).options, []);
  }
  assert.equal((await plan({via: '甲线'})).options[0].arrive, '09:55');
  assert.deepEqual(queries.map(([a, b]) => [a, b]), [['UUA', 'UUB'], ['UUB', 'UUC']]);
});

test('additional trains from a ticket answer can win even when the offline departure is outside a later query', async t => {
  const plan = ticketPlan(['VVA', 'VVB'], [['G10', 0, 1, 480, 540]]);
  const queries = mockTickets(t, (a, b) => [
    row('G10', '预订', 'Y', 'O010800021', a, b, 480, 540),
    row('G11', '预订', 'Y', 'O010800021', a, b, 490, 530),
    row('G12', '停运', 'N', '', a, b, 495, 525),
  ]);
  const result = await plan({});
  const [leg] = result.options[0].legs;
  assert.equal(leg.train, 'G11');
  assert.equal(leg.intermediateStops, null);
  assert.equal(leg.km, null);
  assert.equal((await plan({leaveAfter: 485})).options[0].legs[0].train, 'G11');
  assert.equal((await plan({via: '甲线'})).options[0].legs[0].train, 'G10');
  assert.deepEqual((await plan({tickets: false, verify: false, leaveAfter: 485})).options, []);
  assert.equal(queries.length, 1);
});

test('replanning a train that started yesterday uses the boarding date and the full ticket duration', async t => {
  const plan = ticketPlan(['WWA', 'WWB'], [['G30', 0, 1, 1450, 1500]]);
  const queries = mockTickets(t, (a, b) => [row('G30', '预订', 'Y', 'O010800021', a, b, 20, 1525)]);
  const next = addDays(today(), 1);
  const {options: [trip]} = await plan({date: next, arriveBefore: 1800});
  assert.equal(trip.depart, '00:20');
  assert.equal(trip.arrive, '01:25(+1)');
  assert.equal(trip.rideMinutes, 1505);
  assert.equal(trip.km, 100);
  assert.deepEqual(queries, [['WWA', 'WWB', next]]);
});

test('a confirmed arrival before an offline intermediate stop still meets the deadline', async t => {
  const plan = ticketPlan(['YYA', 'YYB', 'YYC'], [
    ['G1', 0, 2, 480, 549, [[1, 541, 543, 85, '', 0]]], ['G2', 0, 2, 490, 540],
  ]);
  const queries = mockTickets(t, (a, b) => [
    row('G1', '预订', 'Y', 'O010800021', a, b, 480, 539),
    row('G2', '预订', 'Y', 'O010800021', a, b, 490, 540),
  ]);
  const first = await plan({arriveBefore: 541});
  assert.equal(first.options[0].legs[0].train, 'G1');
  for (const query of [{rank: 'arrival'}, {rank: 'duration'}, {via: ['甲线', '乙线']}]) {
    const {options: [trip]} = await plan({...query, arriveBefore: 540});
    assert.equal(trip.arrive, '08:59');
    assert.equal(trip.legs[0].km, 100);
    assert.equal(trip.legs[0].intermediateStops, null);
  }
  assert.deepEqual((await plan({arriveBefore: 539})).options, []);
  assert.equal((await plan({tickets: false, verify: false})).options[0].legs[0].train, 'G2');
  assert.deepEqual(queries, [['YYA', 'YYC', today()]]);
});

test('sections matching the offline clocks stay rideable when another section of the run contradicts them', async t => {
  const plan = ticketPlan(['ZZA', 'ZZB', 'ZZC', 'ZZD'], [
    ['G1', 0, 3, 480, 660, [[1, 540, 542, 30, '', 0], [2, 600, 602, 60, '', 0]]], ['G2', 1, 3, 555, 580],
  ]);
  mockTickets(t, (a, b) => ({
    'ZZA-ZZD': [row('G1', '预订', 'Y', 'O010800021', a, b, 480, 595)],
    'ZZA-ZZB': [row('G1', '预订', 'Y', 'O010800021', a, b, 480, 540)],
    'ZZB-ZZD': [row('G2', '预订', 'Y', 'O010800021', a, b, 555, 580)],
  })[`${a}-${b}`] ?? []);
  const {options} = await plan({limit: 2});
  assert.deepEqual(options.map(option => option.legs.map(leg => leg.train)), [['G1', 'G2'], ['G1']]);
  assert.deepEqual(options.map(option => option.arrive), ['09:40', '09:55']);
  assert.equal(options[0].legs[0].km, 30);
});

test('only real days pass as dates', () => {
  assert.deepEqual(['2026-12-13', '2026-12-99', '2026-11-31', '2026-2-1', undefined].map(isDate), [true, false, false, false, false]);
});

test('a plan with options outside the lines alone lists them in the main table', () => {
  const option = {inScope: false, leaveAt: '08:00', reachAt: '09:00', depart: '08:00', arrive: '09:00', totalMinutes: 60, rideMinutes: 60,
    transfers: 0, legs: [], changes: []};
  const {body} = htmlParts('plan', {date: '2026-12-14', scope: ['甲线'], options: [option]});
  assert.match(body, /trip-columns/);
  assert.match(body, /甲线：范围内没有方案，以下为范围外方案/);
  assert.doesNotMatch(body, /outside-trips/);
});
