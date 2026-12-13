#!/usr/bin/env node
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {TRAIN_TYPES, dateDay, operates} from '../web/router.mjs';
import {addDays, dayClock, daysBetween, formatTime, isDate, parseTime, today, weekday} from '../web/dates.mjs';
import {ticketRow} from '../web/verified-search.mjs';
import {APP_INFO, VIEW_MIME_TYPE, VIEW_URI, buildView} from './app-view.mjs';
import {renderers} from './format.mjs';
import {findLine, stationSummary} from './geogv.mjs';
import {SEAT_CHANGE_STOPS, planTrip} from './planner.mjs';
import {checkQueryDate, fetchCalendar, leftTickets} from './rail12306.mjs';
import {timetable, withTicketStops} from './timetable.mjs';
import {runsOn} from './via.mjs';

const DAY = 1440;
const DEFAULT_ARRIVAL_DAYS = 5;

// Train code reforms: conventional trains moved to Z, N, V (Y for tourist trains) from 2026-11-25; the second
// batch on 2026-12-28 reuses T and K for EMU classes.
const RENUMBERING_RULES = '车次字头规则：2026-11-25 起普速旅客列车为 Z（160 km/h）、N（140 km/h）、V（120 km/h），Y 为普速旅游列车，'
  + '原 T、K 和纯数字普速车次已停用。G 高铁，D 动车，C 城际，S 市郊/市域。2026-12-28 起：G 为 350 km/h 复兴号（含原 350 km/h 的 C 字头），'
  + 'T 为 300 km/h 动车组（原 300 km/h 的 G、C），K 为 200～250 km/h 动车组（原 D、C），D 为 200 km/h 及以下的动力集中动车组（含原 C 字头动力集中），'
  + 'C 为 200 km/h 及以下城际铁路（含部分原 D、S 字头城际），S 为 160 km/h 及以下市郊/市域列车。同一条线路前后车次字头可能不同，按出行日期选择字头。';

const server = new McpServer(APP_INFO, {
  instructions: '国铁出行规划。时刻表来自路路通离线数据，开行状态、余票和票价查询 12306，列车途经线路来自路路通列车径路，线名按铁路客运运价里程表，线路资料和线路类型来自中国铁路地图（cnrail.geogv.org）。'
    + '规划行程用 plan_trip。只说城市时，用 find_stations 选同城候选站，各站 minutes 都为 0，按实际上车站出发、下车站到达。需要了解线路走向、车站所在线路或可换乘车站时用 line_info、station_info。\n'
    + '查询指定车次的经停站、途经线路或联络线时用 train_schedule。\n'
    + 'plan_trip 和 query_tickets 的结果带 resultId。每次回答（包括追问和重新规划）查询完成后，都用 show_results 一次展示要给用户看的结果，不要自己手写行程表或车次表：'
    + '支持 MCP Apps 的客户端显示一张结果卡片，其他客户端得到排好版的文本。\n'
    + RENUMBERING_RULES,
});

// Searches default to JSON, which the AI compares; show_results to Markdown, which a client without MCP Apps shows.
const format = fallback => z.enum(['json', 'markdown', 'text']).default(fallback)
  .describe('文本内容的格式。json：结构化数据；markdown：带表格的 Markdown；text：纯文本，适合不渲染 Markdown 的聊天机器人。structuredContent 始终是结构化数据');

// Hosts that support MCP Apps draw a card for every call of a tool with a view, so only show_results has one: the
// searches of a plan return result ids, and the answer shows the results it settles on once.
server.registerResource('result-view', VIEW_URI, {title: '查询结果', mimeType: VIEW_MIME_TYPE},
  async uri => ({contents: [{uri: uri.href, mimeType: VIEW_MIME_TYPE, text: buildView()}]}));

// plan_trip and query_tickets results by id, the oldest dropped beyond KEPT_RESULTS.
const SHOWN = new Set(['plan', 'tickets']);
const KEPT_RESULTS = 50;
const kept = new Map();
function keep(kind, result) {
  const resultId = `${kind}-${crypto.randomUUID()}`;
  kept.set(resultId, {kind, result});
  if (kept.size > KEPT_RESULTS) kept.delete(kept.keys().next().value);
  return resultId;
}

// `render` names a renderer in format.mjs; tools with one take a `format` parameter.
function tool(name, description, inputSchema, handler, render) {
  const view = render === 'results';
  const schema = render ? {...inputSchema, format: format(view ? 'markdown' : 'json')} : inputSchema;
  const _meta = view ? {ui: {resourceUri: VIEW_URI}, 'openai/outputTemplate': VIEW_URI} : undefined;
  server.registerTool(name, {description, inputSchema: schema, annotations: {readOnlyHint: true, openWorldHint: true}, _meta}, async input => {
    try {
      let value = await handler(input);
      if (!render) return {content: [{type: 'text', text: JSON.stringify(value)}]};
      if (SHOWN.has(render)) value = {resultId: keep(render, value), ...value};
      const text = input.format === 'json' ? JSON.stringify(value)
        : renderers[render][input.format](value) + (value.resultId ? `\n\nresultId：${value.resultId}` : '');
      return {content: [{type: 'text', text}], structuredContent: value};
    } catch (error) {
      return {isError: true, content: [{type: 'text', text: error.message}]};
    }
  });
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD，北京时间');
const clock = z.string().regex(/^\d{1,2}:\d{2}$/).describe('HH:MM');
const trainCode = z.string().regex(/^[A-Za-z]?\d{1,5}$/).describe('车次，如 G12、G1262');
const trainTypes = z.string().regex(new RegExp(`^[${TRAIN_TYPES}]+$`)).describe(
  `允许的车次字头，多个字母直接相连，如 "GDCS"；O 为无字头及其他；省略表示全部。“高铁”“城际”“普速”这类按车型的要求都用它：`
  + `日常说的“高铁”“动车”泛指动车组，用 "GTKDCS"；“城际”用 "CS"；“普速”用 "ZNV"，含旅游列车时加 Y。用户明确说字头时才缩小范围。${RENUMBERING_RULES}`);

function minuteOf(text) {
  const minute = parseTime(text);
  if (minute === null) throw new Error(`时间“${text}”无效`);
  return minute;
}

tool('now', '北京时间的当前日期、时间和星期，用于把“明天”“下周三”换算成日期。', {}, async () => {
  const time = new Intl.DateTimeFormat('en-GB', {timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(new Date());
  const date = today();
  return {date, time, weekday: weekday(date)};
});

tool('find_stations', '在时刻表中按站名片段、全拼前缀、首字母或电报码查找车站。返回站名、电报码、经停车次数和路路通认定的同城车站。',
  {keyword: z.string().min(1).describe('如“珠海”“gzn”“IZQ”')},
  async ({keyword}) => {
    const t = await timetable();
    return {timetableVersion: t.version, stations: t.find(keyword)};
  });

tool('station_info', '车站资料：所在线路及相邻站、可换乘的其他车站（如广州南与番禺）、运营单位、开通日期，以及时刻表中的同城车站。',
  {station: z.string().min(1).describe('站名或电报码')},
  async ({station}) => {
    const t = await timetable();
    const id = t.resolve(station);
    const local = t.describe(id);
    return {...local, map: stationSummary(local.name) ?? '中国铁路地图未收录此站'};
  });

tool('line_info', '线路资料：运价里程表的车站和运价里程（线名与 plan_trip、train_schedule 显示的一致），分段的线路列出各段，'
  + '附中国铁路地图的线路类型、设计速度等（map）。运价里程表没有的线路（货运线、新线）只有地图资料。线名的写法和 via、lines 相同，整线名返回全部分段。',
  {line: z.string().trim().min(1).describe('线路名，如“珠机城际”“广深港高速”“京港高速线合安段”')},
  async ({line}) => {
    const result = findLine(line);
    const t = await timetable();
    if (!result.line && runsOn(t, line)) {
      throw new Error(`运价里程表和中国铁路地图都还没有收录“${line}”（线名取自路路通列车径路，多为新线），没有车站和里程资料；`
        + '经过它的车次可用 train_schedule 查看');
    }
    if (!result.line) throw new Error(result.matches.length
      ? `没有线路“${line}”，可能是：${result.matches.join('、')}` : `没有线路“${line}”`);
    const mark = stations => stations.map(station => ({...station, inTimetable: t.byName.has(station.name)}));
    for (const section of result.line.sections ?? []) section.stations = mark(section.stations);
    if (result.line.stations) result.line.stations = mark(result.line.stations);
    return result;
  });

const endpoint = label => z.array(z.object({
  station: z.string().min(1).describe('站名或电报码'),
  minutes: z.number().int().min(0).max(600).default(0).describe(`${label}，分钟。只说城市时所有候选站均为 0，例如“从沈阳出发”选沈阳、沈阳北时均填 0，无需从沈阳站接驳。指定车站时只用该站，填 0。只有找不到对应车站的具体地点（地址、景点等）才填写，且要用地图工具（如高德地图 MCP）算出；没有地图工具时不要估算，请用户改说车站名或城市名`),
})).min(1).max(6);

tool('plan_trip',
  '规划两地间的火车行程，可换乘。每个候选出发站、到达站可带市内交通时间，工具按从出发地到目的地的总时间比较。'
  + '比较离开出发地的时间、抵达目的地的时间和换乘次数。若另一方案出发不早于它、到达不晚于它、换乘不多于它，且至少一项更好，则省去该方案。'
  + '结果附 12306 余票和各席别票价，以及每程经过的线路。'
  + '给出 lines 时，先列线路范围内的方案，再附上范围外但出发更晚、到达更早或换乘更少的方案（inScope 为 false，outside 说明超出的区段）。'
  + '默认用 12306 余票和开行日历核验开行。查询余票时按已查区间的车次和发到时刻校正后重新规划。方案时刻为出行当天的 HH:MM，(+1) 表示次日。结果中的 window 给出实际查询窗口。',
  {
    date: isoDate.describe('出发日期 YYYY-MM-DD，限今天起 14 天内'),
    origins: endpoint('从出发地到该站的时间').describe('候选出发站，最多 6 个'),
    destinations: endpoint('从该站到目的地的时间').describe('候选到达站，最多 6 个'),
    leaveAfter: clock.default('00:00').describe('最早离开出发地的时刻 HH:MM'),
    leaveBefore: clock.optional().describe('最晚离开出发地的时刻 HH:MM，默认出发当天 23:59'),
    arriveBy: z.string().regex(/^(\d{4}-\d{2}-\d{2} )?\d{1,2}:\d{2}$/).optional()
      .describe(`最晚到达目的地，"HH:MM"（出发当天）或 "YYYY-MM-DD HH:MM"。默认是从出发当天算起第 ${DEFAULT_ARRIVAL_DAYS} 天的 23:59`),
    trainTypes: trainTypes.optional(),
    maxTransfers: z.number().int().min(0).max(8).nullable().default(2).describe('最多换乘次数，0 表示直达，null 表示不限换乘次数'),
    minTransferMinutes: z.number().int().min(0).max(720).default(15).describe('同站换乘最少分钟数'),
    lines: z.array(z.string().trim().min(1)).min(1).optional().describe('优先乘坐的线路范围，按线路名判断，每一程的每个区段都要落在其中一项内。'
      + '写具体线路名，如“珠机城际”“广深港高速”，整线名涵盖各分段；用户明确要求走城际线路时写“城际”，指名为“…城际”的线路。只按车型要求（坐高铁、坐城际列车、坐普速）时用 trainTypes。'
      + '联络线跟随两头连接的线路判断；“未收录线路”无法核对，视为在范围内，写了“城际”时只对 C、S 字头车次如此。'
      + '线路名在时刻表中不存在时报错并给出相近线路。写了具体线路名时，用到这些线路的方案排在前面。只要求途中经过某条线、其余路段不限时用 via。省略表示不限线路'),
    alternatives: z.number().int().min(0).max(5).default(2).describe('给出 lines 时，另附的范围外更优方案数量上限'),
    via: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]).optional()
      .describe('必经线路。via 和 lines 写整线名时涵盖各分段，指定分段名只匹配该段。单条用字符串，如“珠机城际”；多条用数组，如 ["武西高速", "郑渝高速"]。'
        + '每个完整方案都要在实际乘坐的区段上确认经过所有指定线路，顺序不限，其余路段不限线路。只接受具体线路名，不接受“城际”。不能和 lines 同时使用。'),
    viaStations: z.array(z.object({
      station: z.string().trim().min(1),
      transfer: z.boolean().default(false).describe('true：要在该站换乘，即有一程在该站下车或上车；允许换站时，从该站换到同城车站或从同城车站换到该站也算'),
    })).min(1).optional().describe('必经车站，补充 via 的途经要求，可以和 via 或 lines 同时使用。transfer 为 false 时，只要有一程在乘坐区间内经过该站即可，停不停站都行（没有列车径路的车次按停站判断）。'
      + '多个车站不分先后，不能是出发站或到达站。要求一定在该站本站上下车时，把 walkTransferMinutes 和 sameCityTransferMinutes 设为 null'),
    walkTransferMinutes: z.number().int().min(0).max(720).nullable().default(20)
      .describe('中国铁路地图标明可直接换乘的两站之间（如广州南与番禺）的换乘分钟数；null 表示不允许'),
    sameCityTransferMinutes: z.number().int().min(0).max(720).nullable().default(null)
      .describe('允许在路路通同城分组内的其他车站之间换乘（如深圳北与福田，通常要坐地铁或打车）所需分钟数；默认不允许'),
    sameCityPairs: z.array(z.object({
      from: z.string(), to: z.string(),
      minutes: z.number().int().min(0).max(720).nullable().describe('null 表示禁止这一对车站间换乘'),
    })).optional().describe('按车站对覆盖换乘分钟数，双向生效，只对上面两类已允许的车站对有效'),
    rank: z.enum(['arrival', 'duration']).default('arrival')
      .describe('arrival：最早到达（给定出发时刻、要最快到时用）；duration：从出发地到目的地的总用时最短（出发时间可灵活时用）'),
    limit: z.number().int().min(1).max(10).default(5),
    strict: z.boolean().default(false).describe('排除 12306 未收录的车次'),
    tickets: z.boolean().default(true).describe('在结果中附上 12306 余票和票价。所乘区间既无余票、也不能候补的车次会被排除后重新搜索；'
      + '只能候补的席别 waitlist 为 true，方案的 waitlist 为 true 表示有一程要候补'),
    requireTickets: z.boolean().default(false).describe('只要有票的方案，用户明确要求有票时才打开：所乘区间没有余票的车次（包括只能候补的）会被排除后重新搜索。'
      + '查不到余票的区段（如超出预售期）和还没开售的车次（带 saleOpens）不排除。打开时会查询余票并附在结果中'),
    seatChange: z.boolean().default(false).describe('车内换座，用户明确要这种方案时才打开：直达车全程没有余票时，'
      + `在途经站中从中间往两边找最多 ${SEAT_CHANGE_STOPS} 个车站，前后两段都有余票的作为换座站，写在该程的 seatChange。换乘方案不查。打开时会查询余票`),
    verify: z.boolean().default(true).describe('核验每趟车当天是否开行。查询余票时优先采用余票状态，状态无法确认时查开行日历；只开启 verify 时仅查开行日历。关闭后跳过开行核验，'
      + '停运车次可能混入；同时关闭 tickets、requireTickets 和 seatChange 时完全不访问 12306'),
  },
  async input => {
    checkQueryDate(input.date);
    if (input.via && input.lines) throw new Error('via 和 lines 不能同时使用');
    const leaveAfter = minuteOf(input.leaveAfter);
    const leaveBefore = input.leaveBefore ? minuteOf(input.leaveBefore) : DAY - 1;
    if (leaveBefore < leaveAfter) throw new Error('leaveBefore 早于 leaveAfter');
    let arriveBefore = DEFAULT_ARRIVAL_DAYS * DAY;
    if (input.arriveBy) {
      const [day, time] = input.arriveBy.includes(' ') ? input.arriveBy.split(' ') : [input.date, input.arriveBy];
      if (!isDate(day)) throw new Error('arriveBy 日期无效');
      const offset = daysBetween(input.date, day);
      arriveBefore = offset * DAY + minuteOf(time) + 1;
      if (arriveBefore <= leaveAfter) throw new Error('arriveBy 早于出发时间');
    }
    const t = await timetable();
    const stationsOf = list => list.map(({station, minutes}) => ({id: t.resolve(station), minutes}));
    return planTrip(t, {
      date: input.date, leaveAfter, leaveBefore, arriveBefore,
      origins: stationsOf(input.origins), destinations: stationsOf(input.destinations),
      types: input.trainTypes ?? TRAIN_TYPES, maxTransfers: input.maxTransfers, minTransfer: input.minTransferMinutes,
      ...t.stationChanges(input.walkTransferMinutes, input.sameCityTransferMinutes, input.sameCityPairs),
      strict: input.strict, scope: input.lines, alternatives: input.alternatives,
      rank: input.rank, limit: input.limit, tickets: input.tickets || input.seatChange || input.requireTickets, requireTickets: input.requireTickets,
      seatChange: input.seatChange, verify: input.verify, via: input.via,
      viaStations: input.viaStations?.map(({station, transfer}) => ({id: t.resolve(station), transfer})),
    });
  }, 'plan');

tool('train_schedule', '车次时刻表：经停站、到开时刻、里程、参考站台和途经线路（取自路路通列车径路，线名按铁路客运运价里程表；没有径路时按运价里程表的站间里程确定）。给出始发日期时同时核验当天是否开行。',
  {
    train: trainCode,
    date: isoDate.optional().describe('列车始发日期，限今天起 14 天内'),
  },
  async ({train, date}) => {
    const code = train.toUpperCase();
    if (date) checkQueryDate(date);
    const t = await timetable();
    const records = await t.exclusive(network => {
      network.serviceCalendars = new Map();
      const matches = [];
      network.trains.forEach((record, index) => {
        if (record.c.includes(code)) matches.push({record, index, offline: date ? operates(network, record, dateDay(date)) : undefined});
      });
      return matches;
    });
    if (!records.length) throw new Error(`时刻表中没有车次 ${code}`);
    const shown = date && records.some(item => item.offline) ? records.filter(item => item.offline) : records;
    return {train: code, ...(date && {date}), records: await Promise.all(shown.map(async ({record, index, offline}) => {
      let official;
      if (date) {
        const day = date.replaceAll('-', '');
        // The calendar goes by code alone, and a code can name another train as well (G98 is also an MTR train that
        // never runs), so a run changing codes counts as running when the calendar of any of its codes says so.
        const byCode = Object.fromEntries(await Promise.all(record.c.map(async code => [code, await fetchCalendar(code, day)
          .then(calendar => calendar.unlisted ? '12306 未收录' : {1: '开行', 0: '停运'}[calendar.days[day]] ?? '不在 12306 日历范围内',
            error => error.message)])));
        const statuses = Object.values(byCode);
        official = {official12306: statuses.includes('开行') ? '开行' : statuses[0],
          ...(new Set(statuses).size > 1 && {official12306ByCode: byCode})};
      }
      return {
        name: record.n, codes: record.c, validFrom: String(record.f), validTo: String(record.t),
        ...(date && {runsByOfflineRules: offline, ...official}),
        lines: t.sections(index)
          .map(({lines, ...section}) => ({line: lines.join('/'), ...section})),
        stops: record.s.map(([station, arrival, departure, km, platform, codeIndex], i) => ({
          station: t.name(station),
          arrive: i ? dayClock(arrival) : null,
          depart: departure >= 0 ? dayClock(departure) : null,
          ...(record.d !== false && {km}),
          ...(platform && {platform}),
          ...(record.c.length > 1 && {code: record.c[codeIndex]}),
        })),
      };
    }))};
  }, 'schedule');

tool('show_results', '展示 plan_trip、query_tickets 的结果。支持 MCP Apps 的客户端在对话里显示一张结果卡片，'
  + '其他客户端得到 format 指定的排版文本。规划过程中的查询不用展示，回答前对最终要给用户看的结果调用一次；'
  + '每个 resultId 是一个独立区块。完整的换乘行程用一次 plan_trip 规划，再展示它的 resultId。',
  {
    results: z.array(z.string().min(1)).min(1).max(6).describe('按展示顺序传入 1～6 个 resultId，限本次进程最近 50 个查询结果'),
    title: z.string().trim().min(1).optional().describe('展示两个及以上结果时的总标题，如“漠河 → 海口”；只展示一个结果时不用'),
    labels: z.array(z.string().trim().min(1)).optional().describe('与 results 一一对应的小标题，对比同一段行程的几种走法时用，如“少换乘”“最省钱”'),
  },
  async ({results: ids, title, labels}) => {
    if (labels && labels.length !== ids.length) throw new Error('labels 的数量要和 results 相同');
    const results = await Promise.all(ids.map(async (id, index) => {
      const item = kept.get(id);
      if (!item) throw new Error(`找不到结果 ${id}，请重新查询后再展示`);
      const {kind, result} = item;
      return {resultId: id, ...(labels && {label: labels[index]}), kind,
        result: kind === 'tickets' ? await withTicketStops(await timetable(), result) : result};
    }));
    return {...(title && {title}), results};
  }, 'results');

tool('query_tickets', '查询 12306 两站之间某天的余票和各席别票价，只返回在这两个站上下车的车次。',
  {
    from: z.string().min(1).describe('出发站名或电报码'),
    to: z.string().min(1).describe('到达站名或电报码'),
    date: isoDate,
    trainTypes: trainTypes.optional(),
    departAfter: clock.optional(),
    departBefore: clock.optional(),
  },
  async ({from, to, date, trainTypes: types, departAfter, departBefore}) => {
    checkQueryDate(date);
    const start = departAfter ? minuteOf(departAfter) : 0;
    const end = departBefore ? minuteOf(departBefore) : DAY - 1;
    if (end < start) throw new Error('departBefore 早于 departAfter');
    const t = await timetable();
    const [a, b] = [t.resolve(from), t.resolve(to)];
    if (a === b) throw new Error('出发站和到达站不能相同');
    if (!t.telecode(a) || !t.telecode(b)) throw new Error('车站缺少 12306 电报码，无法查询余票');
    const pairs = await leftTickets(t.telecode(a), t.telecode(b), date, [t.city(a), t.city(b)]);
    const trains = {...pairs[`${t.telecode(a)}-${t.telecode(b)}`]};
    // Trains 12306 lists under another telecode of either station, matched by code and clocks on the timetable.
    for (const [index, board] of t.network.departures[a]) {
      const train = t.network.trains[index], stops = train.s, alight = stops.findIndex((stop, i) => i > board && stop[0] === b);
      const code = train.c[stops[board][5]];
      if (alight < 0 || train.c.some(alias => trains[alias])) continue;
      const row = ticketRow(pairs, t.telecode(a), t.telecode(b), [code, ...train.c], formatTime(stops[board][2] % DAY), formatTime(stops[alight][1] % DAY));
      if (row) trains[code] = row;
    }
    const kind = code => TRAIN_TYPES.includes(code[0]) ? code[0] : 'O';
    return {from: t.name(a), to: t.name(b), date, trains: Object.entries(trains)
      .filter(([code, train]) => {
        if (types && !types.includes(kind(code))) return false;
        if (!departAfter && !departBefore) return true;
        const departure = parseTime(train.departure);
        return departure !== null && departure >= start && departure <= end;
      })
      .sort(([, x], [, y]) => x.departure.localeCompare(y.departure))
      .map(([code, train]) => ({train: code, ...train}))};
  }, 'tickets');

await server.connect(new StdioServerTransport());
