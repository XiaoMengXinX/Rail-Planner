// Left tickets between two telecodes from 12306. tickets.wasm builds each request and reads each answer; this
// module only carries bytes in and out of it and does the network call.
import {randomBytes} from 'node:crypto';
import fs from 'node:fs/promises';
import {reach} from '../lib/http.mjs';

let gateway = null;
// Cookies 12306 sets on earlier answers go back with later requests, as the app does.
const cookies = new Map();

async function instantiate() {
  const {instance} = await WebAssembly.instantiate(await fs.readFile(new URL('./tickets.wasm', import.meta.url)));
  const wasm = instance.exports;
  const write = bytes => {
    const pointer = wasm.alloc(bytes.length);
    new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes);
    return pointer;
  };
  const call = (fn, input, ...args) => {
    const bytes = Buffer.from(input), pointer = write(bytes);
    try {
      const out = fn(pointer, bytes.length, ...args);
      return JSON.parse(Buffer.from(wasm.memory.buffer, out, wasm.out_len()).toString());
    } finally {
      wasm.dealloc(pointer, bytes.length);
    }
  };
  const seed = randomBytes(32), pointer = write(seed);
  wasm.init(pointer, seed.length, Date.now());
  wasm.dealloc(pointer, seed.length);
  return {
    prepare: (from, to, date) => call(wasm.prepare, `${from}|${to}|${date}`, Date.now()),
    parse: (url, response, body) => call(wasm.parse, `${JSON.stringify({url, headers: [...response.headers]})}\n${body}`),
  };
}

// Trains by "FROM-TO" telecodes and then train code, for every pair of stations of the two ends' cities, as
// parseLeftTickets in lib/fares.mjs gives them: departure, arrival, duration, status, bookable and seats ({seat, price,
// left, waitlist?}); `left` is 有 above 20. `from` and `to` must be telecodes and `date` an ISO date inside the
// presale period.
export async function fetchLeftTickets(from, to, date) {
  gateway ??= instantiate().catch(error => {
    gateway = null;
    throw error;
  });
  const {prepare, parse} = await gateway;
  // tickets.wasm asks for a second attempt when the answer tells it how to repeat the query.
  for (let attempt = 0; attempt < 2; attempt++) {
    const {url, headers, error} = prepare(from, to, date);
    if (error) throw new Error(error);
    const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await reach('12306', url, {headers: cookie ? {...headers, Cookie: cookie} : headers, signal: AbortSignal.timeout(12000)});
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(';'), split = pair.indexOf('=');
      if (split > 0) cookies.set(pair.slice(0, split).trim(), pair.slice(split + 1).trim());
    }
    if (!response.ok) throw new Error(`12306 余票请求失败（${response.status}）`);
    const answer = parse(url, response, await response.text());
    if (answer.error) throw new Error(answer.error);
    if (!answer.retry) return answer.pairs;
  }
  throw new Error('12306 余票查询失败');
}
