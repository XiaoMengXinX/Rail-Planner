import {convert, unzip} from '../lib/lltskb-db.mjs';
import {createNetwork} from './router.mjs';
import {searchVerified, verifyPlan} from './verified-search.mjs';
import {wasmRouter} from './router-wasm.mjs';

let network;
let search;
let requestId = 0;
const requests = new Map();

// Network requests run on the main thread, where BotID attaches its verification headers.
function ask(type, params) {
  return new Promise((resolve, reject) => {
    requests.set(++requestId, {resolve, reject});
    postMessage({type, id: requestId, ...params});
  });
}
const fetchCalendar = (code, date) => ask('calendar', {code, date});
const fetchTickets = (from, to, date, cities) => ask('tickets', {from, to, date, cities});

async function load(buffer) {
  const router = fetch(new URL('./router.wasm', import.meta.url)).then(response => response.arrayBuffer());
  const data = convert(await unzip(buffer));
  network = createNetwork(data);
  search = await wasmRouter(network, await router);
  const traffic = new Array(data.stations.length).fill(0);
  for (const train of data.trains) for (const stop of train.s) traffic[stop[0]]++;
  postMessage({type: 'ready', version: data.version, stations: data.stations, groups: data.groups, traffic});
}

onmessage = async ({data}) => {
  if (data.type === 'calendar' || data.type === 'tickets') {
    const request = requests.get(data.id);
    requests.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.result);
    return;
  }
  try {
    if (data.type === 'load') await load(data.buffer);
    else {
      const options = {fetchCalendar, fetchTickets, search, onProgress: progress => postMessage({type: 'progress', id: data.id, ...progress})};
      const result = data.plan
        ? await verifyPlan(network, data.query, data.plan, options)
        : await searchVerified(network, data.query, options);
      postMessage({type: 'result', id: data.id, query: data.query, result});
    }
  } catch (error) {
    postMessage({type: 'error', id: data.id, message: error.message, plan: Boolean(data.plan)});
  }
};
