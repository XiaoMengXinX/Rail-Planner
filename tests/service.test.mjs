import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createNetwork,searchWindow,operates,dateDay} from '../web/router.mjs';
import {searchVerified,installCalendar,ticketRow} from '../web/verified-search.mjs';
import {normalizeCalendar,fetchServiceCalendar,isKnownCode} from '../lib/service-calendar.mjs';
const stop=(id,arrival,departure,km)=>[id,arrival,departure,km,'',0];
const train=(id,codes,stops,more={})=>({id,n:codes.join('/'),c:codes,f:20260101,t:20261231,r:0,s:stops,...more});
const net=trains=>createNetwork({stations:['A','B','C'].map(n=>[n,'','']),rules:[[1,1]],trains});
const query={from:0,to:2,date:'2026-10-28',arrivalDate:'2026-10-28',maxTransfers:2,minTransfer:10,mode:'fastest'};

test('G2083 real calendar fixture says not running, despite daily offline rules',()=>{
  const raw=JSON.parse(fs.readFileSync(new URL('./fixtures/g2083-diagram.json',import.meta.url)));
  const calendar=normalizeCalendar(raw,'G2082');
  assert.equal(calendar.days['20261028'],'0');
  const n=net([train(6640,['G2082','G2083'],[stop(0,420,420,0),stop(2,480,-1,100)])]);
  assert.equal(searchWindow(n,query).found,true);
  installCalendar(n,calendar);
  assert.equal(searchWindow(n,query).found,false);
});

test('cancelled fastest service is rejected and a confirmed alternative is returned',async()=>{
  const n=net([train(6640,['G2082','G2083'],[stop(0,420,420,0),stop(2,480,-1,100)]),train(1,['G25'],[stop(0,600,600,0),stop(2,720,-1,100)])]);
  const calls=[];
  const result=await searchVerified(n,query,{fetchCalendar:async(code,date)=>{
    calls.push([code,date]);return {code,days:{[date]:code==='G2082'?'0':'1'}};
  }});
  assert.equal(result.legs[0].name,'G25');assert.equal(result.verification.rejected,1);
  assert.equal(result.journeyMinutes,120);
  assert.deepEqual(calls,[['G2082','20261028'],['G25','20261028']]);
});

test('each transfer is validated and an origin on the previous day uses its own date',async()=>{
  const n=net([train(1,['K1'],[stop(0,1390,1390,0),stop(1,1450,-1,100)]),
    train(2,['K2'],[stop(0,1380,1380,0),stop(1,1500,1510,100),stop(2,1560,-1,200)],{f:20261027,t:20261027})]);
  const calls=[];
  const result=await searchVerified(n,{...query,from:1},{fetchCalendar:async(code,date)=>{
    calls.push([code,date]);return {code,days:{[date]:'1'}};
  }});
  assert.equal(result.departure,70);assert.deepEqual(calls,[['K2','20261027']]);
});

test('failed API and dates outside the calendar fail closed',async()=>{
  const source=()=>net([train(1,['G1'],[stop(0,500,500,0),stop(2,600,-1,100)])]);
  await assert.rejects(()=>searchVerified(source(),query,{fetchCalendar:async()=>{throw new Error('offline');}}),/无法核验/);
  await assert.rejects(()=>searchVerified(source(),query,{fetchCalendar:async code=>({code,days:{20261029:'1'}})}),/不在官方开行日历范围内/);
});

test('a cancelled origin date leaves no route even when the train runs the next day',async()=>{
  const n=net([train(1,['G1'],[stop(0,500,500,0),stop(2,600,-1,100)])]);
  const r=await searchVerified(n,{...query,arrivalDate:'2026-10-29'},
    {fetchCalendar:async code=>({code,days:{20261028:'0',20261029:'1'}})});
  assert.equal(r.found,false);assert.equal(r.verification.rejected,1);
});

test('whole-train sch cancellation and later restoration are applied before routing',()=>{
  const n=net([train(1,['G1'],[stop(0,500,500,0),stop(2,600,-1,100)],
    {x:[[1,20261028,20261030],[2,20261029,20261030]]})]);
  assert.equal(operates(n,n.trains[0],dateDay('2026-10-28')),false);
  assert.equal(operates(n,n.trains[0],dateDay('2026-10-29')),true);
});

test('public API adapter validates response, flags and request destination',async()=>{
  const result=await fetchServiceCalendar('G25','20261028',async(url,init)=>{
    assert.equal(url,'https://mobile.12306.cn/wxxcx/wechat/bigScreen/queryTrainDiagram');
    assert.equal(new URLSearchParams(init.body).get('trainCode'),'G25');
    assert.equal(new URLSearchParams(init.body).get('queryDate'),'20261028');
    return new Response(JSON.stringify({status:true,data:{running_list:[{date:'20261028',flag:'1'}]}}));
  });
  assert.equal(result.days['20261028'],'1');
  assert.throws(()=>normalizeCalendar({status:false},'G25'),/未返回/);
  assert.throws(()=>normalizeCalendar({status:true,data:{running_list:[{date:'20261028',flag:'2'}]}},'G25'),/无法识别/);
});

test('calendar proxy only forwards known codes',()=>{
  const known=new Set(['G25']);
  assert.equal(isKnownCode('G25',known),true);
  assert.equal(isKnownCode('G9999',known),false);
  assert.equal(isKnownCode(['G25'],known),false);
  assert.equal(isKnownCode(null,known),false);
  // Before any timetable is cached, only the code shape is checked.
  assert.equal(isKnownCode('G807',null),true);
  assert.equal(isKnownCode('V1049',null),true);
  assert.equal(isKnownCode('N101',null),true);
  assert.equal(isKnownCode('Y101',null),true);
  assert.equal(isKnownCode('V1049',known),false);
  assert.equal(isKnownCode('DH101',null),false);
  assert.equal(isKnownCode('B101',null),false);
  assert.equal(isKnownCode('G25;DROP',null),false);
});

test('lltskb announcement is parsed despite being invalid JSON',async()=>{
  const {parseAnnouncement}=await import('../scripts/sync-lltskb.mjs');
  const text=fs.readFileSync(new URL('./fixtures/android.ver',import.meta.url),'utf8');
  assert.throws(()=>JSON.parse(text));
  assert.deepEqual(parseAnnouncement(text),{version:'20261105',urls:['http://223.107.87.50:8011/an.db','http://down.lltskb.com/an.db']});
  assert.throws(()=>parseAnnouncement('{}'),/Cannot parse/);
});

test('a train 12306 does not list follows offline rules unless verification is strict',async()=>{
  const unlisted=normalizeCalendar({status:false,errorMsg:'未查询到数据(M0025)'},'S8668');
  assert.equal(unlisted.unlisted,true);
  assert.throws(()=>normalizeCalendar({status:false,errorMsg:'系统繁忙'},'G25'),/未返回/);
  const source=()=>net([train(1,['S8668'],[stop(0,420,420,0),stop(2,480,-1,100)]),train(2,['G25'],[stop(0,600,600,0),stop(2,720,-1,100)])]);
  const fetchCalendar=async(code,date)=>code==='S8668'?unlisted:{code,days:{[date]:'1'}};
  const loose=await searchVerified(source(),query,{fetchCalendar});
  assert.equal(loose.legs[0].name,'S8668');assert.equal(loose.legs[0].unlisted,true);
  const strict=await searchVerified(source(),{...query,strict:true},{fetchCalendar});
  assert.equal(strict.legs[0].name,'G25');assert.equal(strict.legs[0].unlisted,false);
  assert.equal(strict.verification.unlistedRejected,1);assert.equal(strict.verification.rejected,0);
});

test('a train on sale runs whatever its calendar says, and one 12306 marks stopped does not',async()=>{
  // G98 also names an MTR train that never runs, and the calendar goes by code alone.
  const source=()=>createNetwork({stations:[['A','','','AAA','1'],['B','','','BBB','2'],['C','','','CCC','3']],rules:[[1,1]],trains:[
    train(1,['G98'],[stop(0,420,420,0),stop(2,600,-1,100)]),train(2,['G2'],[stop(0,480,480,0),stop(2,700,-1,100)])]});
  const fetchCalendar=async(code,date)=>({code,days:{[date]:code==='G98'?'0':'1'}});
  const asked=[];
  const onSale=await searchVerified(source(),query,{fetchCalendar,fetchTickets:async(from,to,date,cities)=>{
    asked.push([from,to,date,cities]);return {'AAA-CCC':{G98:{status:'预订'},G2:{status:'预订'}}};
  }});
  assert.equal(onSale.legs[0].name,'G98');assert.equal(onSale.verification.rejected,0);
  assert.deepEqual(asked[0],['AAA','CCC','2026-10-28',['1','3']]);
  const stopped=await searchVerified(source(),query,{fetchCalendar,fetchTickets:async()=>({'AAA-CCC':{G98:{status:'列车停运'},G2:{status:'预订'}}})});
  assert.equal(stopped.legs[0].name,'G2');assert.equal(stopped.verification.rejected,1);
  const unknown=await searchVerified(source(),query,{fetchCalendar,fetchTickets:async()=>null});
  assert.equal(unknown.legs[0].name,'G2');
});

test('a train 12306 lists under another telecode of a station is matched by code and clocks',()=>{
  const pairs={'AAA-JJJ':{C7861:{departure:'17:40',arrival:'19:28',status:'预订'}},'AAA-CCC':{C7301:{departure:'17:40',arrival:'19:00'}}};
  assert.equal(ticketRow(pairs,'AAA','CCC',['C7861'],'17:40','19:28'),pairs['AAA-JJJ'].C7861);
  assert.equal(ticketRow(pairs,'AAA','CCC',['C7861'],'17:40','19:30'),null);
  assert.equal(ticketRow(pairs,'AAA','CCC',['C7301'],'00:00','00:00'),pairs['AAA-CCC'].C7301);
});

test('a calendar fetched for the next day preserves a stop confirmed by tickets',async()=>{
  const network=createNetwork({stations:[['A','','','AAA'],['B','','','BBB'],['C','','','CCC']],rules:[[1,1]],trains:[
    train(1,['G98'],[stop(0,1400,1400,0),stop(1,1430,-1,100)],{f:20261028,t:20261028}),
    train(2,['G98'],[stop(1,20,20,0),stop(2,50,-1,100)],{f:20261029,t:20261029}),
  ]});
  const overnight={...query,arrivalDate:'2026-10-29'};
  assert.equal(searchWindow(network,overnight).found,true);
  const result=await searchVerified(network,overnight,{
    fetchTickets:async from=>from==='AAA'?{'AAA-BBB':{G98:{status:'列车停运'}}}:null,
    fetchCalendar:async code=>({code,days:{20261028:'1',20261029:'1'}}),
  });
  assert.equal(result.found,false);
  assert.equal(result.verification.rejected,1);
});

test('left-ticket rows are kept by the station pairs 12306 widens a query to',async()=>{
  const {parseLeftTickets}=await import('../lib/fares.mjs');
  const pairs=parseLeftTickets(JSON.parse(fs.readFileSync(new URL('./fixtures/left-ticket.json',import.meta.url))));
  assert.deepEqual(Object.keys(pairs).sort(),['DBN-LFN','HSN-WCN']);
  assert.deepEqual(pairs['DBN-LFN'].D5852,{departure:'11:33',arrival:'12:23',duration:'00:50',status:'预订',bookable:true,
    seats:[{seat:'二等座',price:41,left:'有'},{seat:'一等座',price:65,left:15},{seat:'无座',price:41,left:'有'}]});
  const standing={status:true,data:{result:[['','','','K1','','','AAA','BBB',...Array(31).fill(''),'1005000300W005003000'].join('|')]}};
  assert.deepEqual(parseLeftTickets(standing)['AAA-BBB'].K1.seats,[{seat:'硬座',price:50,left:'有'},{seat:'无座',price:50,left:0}]);
  assert.throws(()=>parseLeftTickets({status:false}),/未返回/);
});
