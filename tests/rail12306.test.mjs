import test from 'node:test';
import assert from 'node:assert/strict';
import {addDays,today} from '../web/dates.mjs';
import {createNetwork,searchWindow} from '../web/router.mjs';
import {planTrip} from '../mcp/planner.mjs';
import {fetchCalendar,leftTickets} from '../mcp/rail12306.mjs';
import {withTicketStops} from '../mcp/timetable.mjs';
import {htmlParts} from '../mcp/format.mjs';

// A row of the web query: [1] booking button, [3] code, [6]/[7] telecodes, [8]-[10] times, [11] on sale, [37] waitlist, [39] seats.
const row=(code,button,onSale,seats,from='AAA',to='BBB')=>{
  const fields=Array(40).fill('');
  Object.assign(fields,{1:button,3:code,6:from,7:to,8:'08:24',9:'10:09',10:'01:45',11:onSale,37:'1',39:seats});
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
  const timetable={network,search:query=>searchWindow(network,query),exclusive:fn=>fn(),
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
      const results=rides.flatMap(([a,b],i)=>{
        const from=stations[a][3], to=stations[b][3];
        if(url.searchParams.get('leftTicketDTO.from_station')!==from||url.searchParams.get('leftTicketDTO.to_station')!==to)return [];
        inspected.add(codes[i]);
        return [row(codes[i],'预订','Y',i===4?'O010800000':'O010800021',from,to)];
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
  const timetable={network,stopLines,sections:i=>stopLines(i).flat(),search:query=>searchWindow(network,query),exclusive:fn=>fn(),
    name:id=>stations[id][0],telecode:id=>stations[id][3],city:id=>stations[id][4],rollingStock:()=>null};
  const {options}=await planTrip(timetable,{date,origins:[{id:0,minutes:0}],destinations:[{id:5,minutes:0}],
    leaveAfter:0,leaveBefore:1439,arriveBefore:1440,rank:'arrival',limit:3,maxTransfers:null,minTransfer:15,
    verify:false,tickets:true,requireTickets:true,types:'G',via:['甲线','乙线']});
  assert.ok(inspected.has('G105'));
  assert.deepEqual(options.map(option=>option.legs.map(leg=>leg.train)),
    [['G101','G102','G103'],['G106','G107'],['G108']]);
});
