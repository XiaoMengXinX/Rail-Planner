// Pure renderers without Node imports: app-view.mjs also inlines this module into the in-chat HTML view.
import {addDays} from '../web/dates.mjs';

const duration = minutes => minutes >= 60 ? `${Math.floor(minutes / 60)}小时${minutes % 60 ? `${minutes % 60}分` : ''}` : `${minutes}分`;
const price = value => `¥${Number.isInteger(value) ? value : value.toFixed(1)}`;
const left = value => value === '有' ? '有票' : `剩${value}张`;

// Seats on sale from the cheapest up, then the classes taking the waitlist, then the other sold-out classes in one
// phrase.
const byPrice = list => [...list].sort((a, b) => a.price - b.price);
function seatGroups(seats) {
  const onSale = byPrice(seats.filter(seat => seat.left !== 0)), waitlist = byPrice(seats.filter(seat => seat.waitlist));
  const soldOut = seats.filter(seat => seat.left === 0 && !seat.waitlist).map(seat => seat.seat);
  return {onSale, waitlist, soldOut: onSale.length || waitlist.length ? soldOut : []};
}
// A train not on sale yet shows when the sale opens and the fares.
function seatList(seats, saleOpens) {
  if (saleOpens) return seats.length ? `${saleOpens}：${byPrice(seats).map(seat => `${seat.seat} ${price(seat.price)}`).join('，')}` : saleOpens;
  if (!seats.length) return '无票价信息';
  const {onSale, waitlist, soldOut} = seatGroups(seats);
  if (!onSale.length && !waitlist.length) return '全部无票';
  return [[...onSale.map(seat => `${seat.seat} ${price(seat.price)} ${left(seat.left)}`),
    ...waitlist.map(seat => `${seat.seat} ${price(seat.price)} 候补`)].join('，'),
  ...(soldOut.length ? [`${soldOut.join('、')}无票`] : [])].join('；');
}
// A seat change only takes the classes with seats left on each part.
const onSale = seats => seats.filter(seat => seat.left !== 0);
const tickets = leg => leg.ticketError ? leg.ticketError : leg.seats ? seatList(leg.seats, leg.saleOpens) : '';
// Consecutive sections on one line read as that line once.
const lineNames = leg => leg.lines.map(({line}) => line).filter((line, i, all) => line !== all[i - 1]).join('→');
const distance = km => Number.isFinite(km) ? `${km} km` : '—';

function table(header, rows) {
  const cell = value => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  return [header, header.map(() => '---'), ...rows].map(row => `| ${row.map(cell).join(' | ')} |`).join('\n');
}

const optionLabel = (option, index) => option.inScope === false ? `范围外方案${index}` : `方案${index}`;
const optionTitle = (option, index) => `${optionLabel(option, index)}：${option.leaveAt ?? option.depart} 出发，${option.reachAt ?? option.arrive} 到达`;
const tripDuration = option => duration(option.rideMinutes + (option.accessMinutes ?? 0) + (option.egressMinutes ?? 0));
const transferCount = option => option.transfers ? `换乘${option.transfers}次` : '直达';
// What the lowest fare comes with: legs only on the waitlist, as cheapestFare in planner.mjs prices them, or not on
// sale yet, whose sale times the legs show. 候补 and 未开售 when every leg is so, 部分… when some are.
function fareTerms(option) {
  const waitlistOnly = leg => leg.seats && !leg.saleOpens && !leg.seatChange
    && !leg.seats.some(seat => seat.left !== 0) && leg.seats.some(seat => seat.waitlist);
  const term = (count, word) => !count ? [] : [count === option.legs.length ? word : `部分${word}`];
  return [...term(option.legs.filter(waitlistOnly).length, '候补'), ...term(option.legs.filter(leg => leg.saleOpens).length, '未开售')];
}
const fareTotal = option => option.fare === undefined ? '未查余票' : option.fare === null ? '有区段无票或未查到票价' : `${price(option.fare)}起`;
const tripFare = option => {
  const terms = option.fare == null ? [] : fareTerms(option);
  return `${fareTotal(option)}${terms.length ? `（${terms.join('，')}）` : ''}`;
};

function optionFacts(option) {
  const facts = [`${option.from} → ${option.to}`, `乘车${duration(option.rideMinutes)}`,
    option.transfers ? `换乘${option.transfers}次` : '直达'];
  if (option.fare != null) facts.push(`票价${tripFare(option)}`);
  else if (option.fare === null) facts.push('有区段无票或未查到票价');
  const lines = [facts.join('，')];
  if (option.accessMinutes) lines.push(`从出发地约${option.accessMinutes}分钟到${option.from}站，${option.depart} 开车`);
  if (option.egressMinutes) lines.push(`${option.arrive} 到${option.to}站，再约${option.egressMinutes}分钟到目的地`);
  for (const section of option.outside ?? []) lines.push(`超出线路范围：${section.train} ${section.from}至${section.to}走${section.line}`);
  return lines;
}

const changeText = change => `${change.at}换乘${change.walkTo ? `，出站到${change.walkTo}` : ''}，等${duration(change.waitMinutes)}`;

function planHeading(plan) {
  const ends = key => [...new Set(plan.options.map(option => option[key]))].join('/');
  return plan.options.length ? `${ends('from')} → ${ends('to')}` : '没有找到方案';
}

const planTitle = plan => `${plan.date} ${planHeading(plan)}`;

function numbered(options) {
  let within = 0, outside = 0;
  return options.map(option => [option, option.inScope === false ? ++outside : ++within]);
}

function datedTime(date, clock) {
  const match = /^(\d{2}:\d{2})\(\+(\d+)\)$/.exec(clock);
  return match ? `${addDays(date, Number(match[2]))} ${match[1]}` : clock;
}

function comparison(plan, options) {
  return [['方案', '出发', '到达', '总时长', '换乘', '票价余票'], options.map(([option, index]) => [
    optionLabel(option, index), `${option.leaveAt ? '出发地' : option.from} ${datedTime(plan.date, option.leaveAt ?? option.depart)}`,
    `${option.reachAt ? '目的地' : option.to} ${datedTime(plan.date, option.reachAt ?? option.arrive)}`,
    tripDuration(option), transferCount(option), tripFare(option),
  ])];
}

function journeySteps(option, date) {
  const steps = [];
  if (option.accessMinutes) steps.push({kind: '接驳', from: '出发地', to: option.from, depart: datedTime(date, option.leaveAt), minutes: option.accessMinutes});
  option.legs.forEach((leg, index) => {
    const change = option.changes?.[index - 1];
    if (change) steps.push({kind: change.walkTo ? '异站换乘' : '同站换乘', from: change.at, to: change.walkTo ?? change.at,
      depart: datedTime(date, option.legs[index - 1].arrive), arrive: datedTime(date, leg.depart), minutes: change.waitMinutes});
    steps.push({kind: leg.train, from: leg.from, to: leg.to, depart: datedTime(date, leg.depart), arrive: datedTime(date, leg.arrive),
      minutes: leg.minutes, km: leg.km, ticket: tickets(leg) || '未查余票',
      ...(leg.unlisted && {status: '12306未收录'})});
    for (const [part, label] of (leg.seatChange?.parts ?? []).map((part, i) => [part, i ? '换座后' : '换座前'])) {
      steps.push({kind: `${part.train} ${label}`, from: part.from, to: part.to, depart: datedTime(date, part.depart),
        arrive: datedTime(date, part.arrive), minutes: part.minutes, ticket: seatList(onSale(part.seats))});
    }
  });
  if (option.egressMinutes) steps.push({kind: '接驳', from: option.to, to: '目的地', arrive: datedTime(date, option.reachAt), minutes: option.egressMinutes});
  return steps;
}

function journeyTable(steps) {
  const endpoint = (station, time) => time ? `${station} ${time}` : station;
  return [['车次或换乘', '起点', '终点', '用时', '里程', '票价余票'], steps.map(step => [
    step.status ? `${step.kind}（${step.status}）` : step.kind, endpoint(step.from, step.depart), endpoint(step.to, step.arrive),
    duration(step.minutes), distance(step.km), step.ticket ?? '—',
  ])];
}

const optionNotes = option => (option.outside ?? []).map(section => `超出线路范围：${section.train} ${section.from}至${section.to}走${section.line}`);

function gainText({lastDeparture, arrivesEarlierMinutes, firstArrival, leavesLaterMinutes, fewerTransfers} = {}) {
  return [
    lastDeparture && '范围内没有这么晚出发的方案',
    arrivesEarlierMinutes && `比同时或更晚出发的范围内方案早到${duration(arrivesEarlierMinutes)}`,
    firstArrival && '范围内没有这么早到达的方案',
    leavesLaterMinutes && `比同时或更早到达的范围内方案晚出发${duration(leavesLaterMinutes)}`,
    fewerTransfers && '换乘比同等时间的范围内方案少',
  ].filter(Boolean);
}

// Terminal and chat output lists the options within the requested lines with their steps; options outside the lines
// get one line each saying what they gain and which sections leave the lines. With no option within the lines,
// the options outside them are listed in full.
function planSummary(plan) {
  const options = numbered(plan.options);
  const within = options.filter(([option]) => option.inScope !== false);
  if (!within.length) return {listed: options, outside: []};
  const outside = options.filter(([option]) => option.inScope === false).map(([option, index]) => {
    const gains = gainText(option.gains);
    const sections = (option.outside ?? []).map(section => `${section.train} ${section.from}至${section.to}走${section.line}`);
    return `${optionTitle(option, index)}，${transferCount(option)}${gains.length ? `，${gains.join('，')}` : ''}；${sections.join('，')}。`;
  });
  return {listed: within, outside};
}

// Required lines, then required stations, as 途经 lists them.
const viaText = plan => [...[].concat(plan.via ?? []),
  ...(plan.viaStations ?? []).map(({station, transfer}) => `${station}站${transfer ? '换乘' : ''}`)].join('、');

function planMarkdown(plan) {
  const parts = [`## ${planTitle(plan)}`];
  if (plan.scope) parts.push(`线路范围：${plan.scope.join('、')}`);
  if (viaText(plan)) parts.push(`途经：${viaText(plan)}`);
  const {listed, outside} = planSummary(plan);
  if (listed.length) parts.push(table(...comparison(plan, listed)), ...outside);
  for (const [option, index] of listed) {
    parts.push(`### ${optionLabel(option, index)}分程`, table(...journeyTable(journeySteps(option, plan.date))), ...optionNotes(option));
  }
  if (plan.notes) parts.push(plan.notes.map(note => `> ${note}`).join('\n'));
  return parts.join('\n\n');
}

function planText(plan) {
  const lines = [planTitle(plan)];
  if (plan.scope) lines.push(`线路范围：${plan.scope.join('、')}`);
  if (viaText(plan)) lines.push(`途经：${viaText(plan)}`);
  const {listed, outside} = planSummary(plan);
  for (const [option, index] of listed) {
    lines.push('', optionTitle(option, index), ...optionFacts(option));
    option.legs.forEach((leg, i) => {
      if (i) lines.push(`  ${changeText(option.changes[i - 1])}`);
      lines.push(`  ${leg.train} ${leg.from} ${leg.depart} → ${leg.to} ${leg.arrive}`);
      const ticketLine = tickets(leg);
      if (ticketLine) lines.push(`    ${ticketLine}`);
      if (leg.seatChange) {
        lines.push(`    车内换座：${leg.seatChange.at}换座`,
          ...leg.seatChange.parts.map(part => `      ${part.from} ${part.depart} → ${part.to} ${part.arrive}：${seatList(onSale(part.seats))}`));
      }
    });
  }
  if (outside.length) lines.push('', ...outside);
  if (plan.notes) lines.push('', ...plan.notes.map(note => `注：${note}`));
  return lines.join('\n');
}

const ticketsTitle = result => `${result.date} ${result.from} → ${result.to}`;

function ticketsMarkdown(result) {
  return [`## ${ticketsTitle(result)}`, result.trains.length
    ? table(['车次', '出发', '到达', '历时', '票价余票'], result.trains.map(train =>
      [train.train, train.departure, train.arrival, train.duration, seatList(train.seats, train.saleOpens)]))
    : '没有车次'].join('\n\n');
}

function ticketsText(result) {
  return [ticketsTitle(result), ...(result.trains.length ? result.trains.map(train =>
    `${train.train} ${train.departure}-${train.arrival}（${train.duration}）${seatList(train.seats, train.saleOpens)}`) : ['没有车次'])].join('\n');
}

const scheduleTitle = record => `${record.codes.join('/')} ${record.stops[0].station} → ${record.stops.at(-1).station}`
  + (record.official12306 ? `（12306：${record.official12306}）` : '');

function scheduleMarkdown(result) {
  return result.records.map(record => [`## ${scheduleTitle(record)}`, table(['站名', '到达', '出发', '里程'],
    record.stops.map(stop => [stop.station, stop.arrive ?? '', stop.depart ?? '', stop.km ?? '']))].join('\n\n')).join('\n\n');
}

function scheduleText(result) {
  return result.records.map(record => [scheduleTitle(record), ...record.stops.map(stop =>
    `${stop.station} ${stop.arrive ?? '始发'}/${stop.depart ?? '终到'}${stop.km != null ? ` ${stop.km}km` : ''}`)].join('\n')).join('\n\n');
}

// Several plan_trip or query_tickets results shown together, such as the legs of a trip planned in
// parts. The title heads two or more results; a single result keeps its own heading.
const resultsRenderer = format => ({title, results}) => [
  ...(title && results.length > 1 ? [format === 'markdown' ? `# ${title}` : title] : []),
  ...results.flatMap(({kind, result, label}) => [...(label ? [format === "markdown" ? `**${label}**` : `【${label}】`] : []),
    renderers[kind][format](result)])].join('\n\n');

export const renderers = {
  results: {markdown: resultsRenderer('markdown'), text: resultsRenderer('text')},
  plan: {markdown: planMarkdown, text: planText},
  tickets: {markdown: ticketsMarkdown, text: ticketsText},
  schedule: {markdown: scheduleMarkdown, text: scheduleText},
};

const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[character]);

const htmlNotes = notes => notes?.length ? `<ul class="notes">${notes.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : '';

// "HH:MM(+N)" as a time with the following-day count in superscript, as the web planner shows it.
function clockHtml(clock) {
  const [, time, days] = /^(\d{2}:\d{2})(?:\(\+(\d+)\))?$/.exec(clock) ?? [, clock];
  return `<time>${escapeHtml(time)}${days ? `<sup>+${days}</sup>` : ''}</time>`;
}

// Conventional trains (Z, N, V, tourist Y and plain numbers) take the amber tone, EMUs the indigo one.
const tone = code => /^([ZNVY]|\d)/.test(code) ? 'slow' : 'fast';
const node = (clock, name, kind) => `<li class="node ${kind}">${clockHtml(clock)}<span class="dot"></span><b>${escapeHtml(name)}</b></li>`;
const link = (kind, content) => `<li class="link ${kind}"><span></span><span class="rule"></span><div>${content}</div></li>`;
const sub = text => text ? `<p class="sub">${escapeHtml(text)}</p>` : '';

// Seats as small labels: on sale cheapest first, a few left in the warning tone, sold-out classes in one label.
function seatChips(leg) {
  if (leg.ticketError) return sub(leg.ticketError);
  if (!leg.seats) return '';
  if (leg.saleOpens) return `<p class="seats"><span class="seat wait">${escapeHtml(leg.saleOpens)}</span>${byPrice(leg.seats)
    .map(seat => `<span class="seat none">${escapeHtml(seat.seat)} ${price(seat.price)}</span>`).join('')}</p>`;
  if (!leg.seats.length) return sub('无票价信息');
  const chips = seats => {
    const {onSale, waitlist, soldOut} = seatGroups(seats);
    const items = [...onSale.map(seat => `<span class="seat${seat.left === '有' ? '' : ' few'}">${escapeHtml(seat.seat)} ${price(seat.price)}<em>${escapeHtml(left(seat.left))}</em></span>`),
      ...waitlist.map(seat => `<span class="seat wait">${escapeHtml(seat.seat)} ${price(seat.price)}<em>候补</em></span>`)];
    if (!items.length) items.push('<span class="seat none">全部无票</span>');
    else if (soldOut.length) items.push(`<span class="seat none">${escapeHtml(soldOut.join('、'))}无票</span>`);
    return `<p class="seats">${items.join('')}</p>`;
  };
  const change = leg.seatChange;
  return chips(leg.seats) + (change ? sub(`车内换座：${change.at}换座`)
    + change.parts.map(part => sub(`${part.from} ${part.depart} → ${part.to} ${part.arrive}`) + chips(onSale(part.seats))).join('') : '');
}

function axis(option) {
  const items = [];
  if (option.accessMinutes) items.push(node(option.leaveAt, '出发地', 'walk'), link('walk', `<p>接驳${duration(option.accessMinutes)}</p>`));
  option.legs.forEach((leg, i) => {
    const change = option.changes?.[i - 1];
    if (change) items.push(link('walk', `<p>${change.walkTo ? '出站换乘，' : ''}换乘间隔${duration(change.waitMinutes)}</p>`));
    const kind = tone(leg.train);
    // Rolling stock descriptions run long, such as "25T，庞巴迪BSP，AC380V,集便", so they take a line of their own.
    const facts = [duration(leg.minutes), ...(Number.isFinite(leg.km) ? [`${leg.km} km`] : [])]
      .map(fact => `<span>${escapeHtml(fact)}</span>`).join('');
    items.push(node(leg.depart, leg.from, kind),
      link(kind, `<p><strong>${escapeHtml(leg.train)}</strong></p><p>${facts}</p>`
        + `${leg.rollingStock ? `<p>${escapeHtml(leg.rollingStock)}</p>` : ''}${sub(lineNames(leg) + (leg.unlisted ? '，12306未收录此车次' : ''))}${seatChips(leg)}`),
      node(leg.arrive, leg.to, kind));
  });
  if (option.egressMinutes) items.push(link('walk', `<p>接驳${duration(option.egressMinutes)}</p>`), node(option.reachAt, '目的地', 'walk'));
  return `<ol class="axis">${items.join('')}</ol>`;
}

// The boarding and alighting stations under a trip's times. With access or egress the times above are door to
// door, so the stations carry the train's own times and a second line gives the minutes to and from them.
function tripStations(option) {
  const withAccess = option.accessMinutes || option.egressMinutes;
  const station = (name, time) => `<span>${escapeHtml(name)}${withAccess ? ` ${clockHtml(time)}` : ''}</span>`;
  const access = [
    ...(option.accessMinutes ? [`去车站${duration(option.accessMinutes)}`] : []),
    ...(option.egressMinutes ? [`出站后${duration(option.egressMinutes)}`] : []),
  ];
  return `<small class="trip-stations">${station(option.from, option.depart)} → ${station(option.to, option.arrive)}</small>`
    + (access.length ? `<small class="trip-stations">${access.map(item => `<span>${escapeHtml(item)}</span>`).join('，')}</small>` : '');
}

function tripRow(option) {
  const stations = tripStations(option), terms = option.fare == null ? [] : fareTerms(option);
  return `<details class="trip" name="rail-trip">
  <summary class="trip-grid">
    <span class="chevron" aria-hidden="true"></span>
    <span>${clockHtml(option.leaveAt ?? option.depart)} <span class="trip-arrow">→</span> ${clockHtml(option.reachAt ?? option.arrive)}${stations}</span>
    <span>${escapeHtml(tripDuration(option))}</span>
    <span>${option.transfers ? `${escapeHtml(option.transfers)}次` : '直达'}</span>
    <span class="trip-fare">${escapeHtml(fareTotal(option))}${terms.length ? `<small class="trip-note">${escapeHtml(terms.join('，'))}</small>` : ''}</span>
  </summary>
  <div class="trip-detail">${axis(option)}${htmlNotes([...gainText(option.gains), ...optionNotes(option)])}</div>
</details>`;
}

function planHtml(plan) {
  const within = [];
  const outside = [];
  for (const option of plan.options) {
    (option.inScope === false ? outside : within).push(tripRow(option));
  }
  // With no option within the lines, the options outside them take the main list, as in planSummary, under a note.
  const [listed, folded] = within.length ? [within, outside] : [outside, []];
  const scope = (plan.scope?.length ? `<span>${escapeHtml(plan.scope.join('、'))}${within.length ? '' : '：范围内没有方案，以下为范围外方案'}</span>` : '')
    + (viaText(plan) ? `<span>途经${escapeHtml(viaText(plan))}</span>` : '');
  return `<div class="plan-results">
  <p class="plan-meta"><time datetime="${escapeHtml(plan.date)}">${escapeHtml(plan.date)}</time>${scope}</p>
  ${listed.length ? `<div class="trip-list">
    <div class="trip-grid trip-columns" aria-hidden="true"><span></span><span>出发 → 到达</span><span>耗时</span><span>换乘</span><span>票价余票</span></div>
    ${listed.join('\n')}
  </div>` : ''}
  ${folded.length ? `<details class="outside-trips">
    <summary><span class="chevron" aria-hidden="true"></span>查看范围外方案（${folded.length}）</summary>
    <div class="trip-list">${folded.join('\n')}</div>
  </details>` : ''}
  ${htmlNotes(plan.notes)}
</div>`;
}

// A ticket row unfolds into the train's stops as 12306 lists them: the boarding and alighting stations marked, the
// stops ridden through in full tone and the others muted.
function ticketStops(train, {from, to}) {
  if (!train.stops) return '<p class="notes">离线时刻表中没有与本次发到时刻匹配的经停记录</p>';
  const board = train.boardIndex ?? train.stops.findIndex(stop => stop.station === from);
  const alight = train.alightIndex ?? train.stops.findIndex((stop, i) => i > board && stop.station === to);
  const cell = value => value ? escapeHtml(value) : '----';
  const items = train.stops.map((stop, i) => {
    const kind = i === board || i === alight ? 'end' : i > board && i < alight ? 'ride' : 'off';
    const rail = `${i > board && i <= alight ? ' up' : ''}${i >= board && i < alight ? ' down' : ''}`;
    return `<li class="stop ${kind}${rail}"><span class="mark"></span><b>${escapeHtml(stop.station)}</b>`
      + `<span>${cell(stop.arrive)}</span><span>${cell(stop.depart)}</span><span>${stop.stayMinutes == null ? '----' : `${stop.stayMinutes}分`}</span></li>`;
  });
  return `<ol class="stops"><li class="stops-head" aria-hidden="true"><span></span><span>站名</span><span>到时</span><span>发时</span><span>停留</span></li>${items.join('')}</ol>`;
}

function ticketsHtml(result) {
  const rows = result.trains.map(train => `<details class="trip" name="rail-ticket">
  <summary class="trip-grid">
    <span class="chevron" aria-hidden="true"></span>
    <strong>${escapeHtml(train.train)}</strong>
    <span>${clockHtml(train.departure)} <span class="trip-arrow">→</span> ${clockHtml(train.arrival)}</span>
    <span>${escapeHtml(train.duration)}</span>
    <div>${seatChips(train)}</div>
  </summary>
  <div class="trip-detail">${ticketStops(train, result)}</div>
</details>`);
  return `<div class="plan-results tickets">${rows.length ? `<div class="trip-list">
    <div class="trip-grid trip-columns" aria-hidden="true"><span></span><span>车次</span><span>出发 → 到达</span><span>历时</span><span>票价余票</span></div>
    ${rows.join('\n')}
  </div>` : '<p class="notes">没有车次</p>'}</div>`;
}

// Title text and body HTML of a plan_trip or query_tickets result, or of several shown together.
export function htmlParts(kind, result) {
  if (kind === 'results') {
    const [first] = result.results;
    if (result.results.length === 1 && !first.label) return htmlParts(first.kind, first.result);
    const parts = result.results.map(({kind: partKind, result: part, label}) => {
      const {title, heading = title, body} = htmlParts(partKind, part);
      return {heading: label ?? heading, body};
    });
    const heading = result.title ?? (parts.length === 1 ? parts[0].heading : parts.map(part => part.heading).join(' / '));
    return {title: heading, body: parts.map(part => `<section class="result-part"><h2>${escapeHtml(part.heading)}</h2>${part.body}</section>`).join('')};
  }
  if (kind === 'plan') {
    const heading = planHeading(result);
    return {title: `${result.date} ${heading}`, heading, body: planHtml(result)};
  }
  return {title: ticketsTitle(result), body: ticketsHtml(result)};
}

export const fillTemplate = (template, {title, heading = title, body}) =>
  template.replace(/\{\{(title|heading|body)\}\}/g, (_, slot) =>
    slot === 'body' ? body : escapeHtml(slot === 'heading' ? heading : title));
