import test from 'node:test';
import assert from 'node:assert/strict';
import {addDays,today} from '../web/dates.mjs';
import {leftTickets} from '../mcp/rail12306.mjs';

// A row of the web query: [1] booking button, [3] code, [6]/[7] telecodes, [8]-[10] times, [11] on sale, [37] waitlist, [39] seats.
const row=(code,button,onSale,seats)=>{
  const fields=Array(40).fill('');
  Object.assign(fields,{1:button,3:code,6:'AAA',7:'BBB',8:'08:24',9:'10:09',10:'01:45',11:onSale,37:'1',39:seats});
  return fields.join('|');
};

test('left tickets fall back to the web query and keep trains not on sale yet off the waitlist',async t=>{
  const asked=[],logged=[];
  t.mock.method(globalThis,'fetch',async url=>{
    url=String(url);asked.push(url);
    if(url.includes('leftTicket/init'))return new Response('',{headers:{'Set-Cookie':'JSESSIONID=1; Path=/'}});
    if(url.includes('leftTicket/query'))return Response.json({status:true,data:{result:[
      row('G7507','8点15分起售','IS_TIME_NOT_BUY','O013600000M022800000'),
      row('G7101','预订','Y','O010800000M017200015'),
    ]}});
    return new Response('',{status:503});
  });
  t.mock.method(console,'error',message=>logged.push(message));
  const trains=await leftTickets('AAA','BBB',addDays(today(),14));
  assert.ok(asked[0].startsWith('https://')&&!asked[0].includes('kyfw'),'tickets.wasm is asked first');
  assert.match(logged[0],/fall back to the web query/);
  assert.deepEqual(trains.G7507,{departure:'08:24',arrival:'10:09',duration:'01:45',status:'8点15分起售',bookable:false,saleOpens:'8点15分起售',
    seats:[{seat:'二等座',price:136,left:0},{seat:'一等座',price:228,left:0}]});
  assert.equal(trains.G7101.saleOpens,undefined);
  assert.deepEqual(trains.G7101.seats,[{seat:'二等座',price:108,left:0,waitlist:true},{seat:'一等座',price:172,left:15}]);
});
