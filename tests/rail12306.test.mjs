import test from 'node:test';
import assert from 'node:assert/strict';
import {addDays,today} from '../web/dates.mjs';
import {createNetwork,searchWindow} from '../web/router.mjs';
import {planTrip} from '../mcp/planner.mjs';
import {leftTickets} from '../mcp/rail12306.mjs';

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
