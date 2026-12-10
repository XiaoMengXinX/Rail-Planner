import test from 'node:test';
import assert from 'node:assert/strict';
import {convert,readTrainCodes,rollingStockLookup} from '../lib/lltskb-db.mjs';
import {createNetwork,searchWindow,PLAIN_TYPES} from '../web/router.mjs';

const b255=n=>[Math.floor(n/255),n%255];
const date=n=>Array.from({length:4},(_,i)=>Math.floor(n/128**i)%128);
function index(names) {
  return Uint8Array.from([names.length>>8,names.length&255,...names.flatMap(name=>{
    const bytes=[...new TextEncoder().encode(name)];
    return [bytes.length>>8,bytes.length&255,...bytes];
  })]);
}

test('rolling stock follows dated circulation records and matches abbreviated train codes',()=>{
  const be32=value=>[value>>>24,(value>>>16)&255,(value>>>8)&255,value&255];
  const string8=value=>{
    const bytes=new TextEncoder().encode(value);
    return [bytes.length,...bytes];
  };
  const record=(from,to,description,entries)=>[
    ...be32(from),...be32(to),...new Uint8Array(10),...string8(description),...string8(entries),
  ];
  const table=Uint8Array.from([
    ...be32(2),
    ...record(20261201,20261215,'CRH6A','S4782/3#S4814'),
    ...record(20261216,20261231,'CRH6F-A型重联','S4782/3#S4814'),
    ...be32(0),
  ]);
  const lookup=rollingStockLookup(new Map([['jlb.dat',table]]));
  assert.equal(lookup(['S4783'],'2026-12-15'),'CRH6A');
  assert.equal(lookup(['S4814'],'2026-12-16'),'CRH6F-A型重联');
  assert.equal(lookup(['S4784','S4782'],'2026-12-01'),'CRH6A');
  assert.equal(lookup(['S4814'],'2027-01-01'),undefined);
  assert.equal(rollingStockLookup(new Map())(['S4814'],'2026-12-11'),undefined);
});

test('new codes survive timetable decoding and keep their own service dates',()=>{
  const names=['K101','V101','T102','N102','Y103B'];
  const files=new Map([
    ['ver.txt',new TextEncoder().encode('20261113')],['s.i',index(['A','B'])],['t.i',index(names)],
    ['t.rule',new TextEncoder().encode('1 1')],['plat.dat',new Uint8Array(4)],
    ['xw.dat',new Uint8Array(2)],['sch.dat',new Uint8Array()],['sn.dat',new Uint8Array(4)],
  ]);
  for(let shard=0;shard<20;shard++)files.set(`t${shard}.dat`,new Uint8Array());
  names.forEach((name,id)=>{
    const reformed=name.startsWith('V')||name.startsWith('N');
    files.set(`t${(id+1)%20}.dat`,Uint8Array.from([
      ...b255(id),0,...b255(0),...date(reformed?20261125:20261101),...date(reformed?20261231:20261124),
      ...b255(0),...b255(2),...b255(0),8,0,0,...b255(0),...b255(1),10,0,0,...b255(100),
    ]));
  });
  assert.deepEqual([...readTrainCodes(files)],['K101','V101','T102','N102','Y103']);
  const data=convert(files);
  assert.deepEqual(data.trains.map(train=>train.c[0]),['K101','V101','T102','N102','Y103']);
  const network=createNetwork(data);
  for(const [day,types,code] of [['2026-11-24','K','K101'],['2026-11-24','T','T102'],
    ['2026-11-25','V','V101'],['2026-11-25','N','N102']]) {
    const query={from:0,to:1,date:day,arrivalDate:day,maxTransfers:0,minTransfer:0,mode:'fastest',types};
    const result=searchWindow(network,query);
    assert.equal(result.found,true);
    assert.equal(network.trains[result.legs[0].trainIndex].c[0],code);
    assert.equal(searchWindow(network,{...query,types:PLAIN_TYPES}).found,PLAIN_TYPES.includes(types));
    const otherDay=day==='2026-11-24'?'2026-11-25':'2026-11-24';
    assert.equal(searchWindow(network,{...query,date:otherDay,arrivalDate:otherDay}).found,false);
  }
});
