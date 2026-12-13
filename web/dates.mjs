const WEEKDAYS = '日一二三四五六';

export const pad = n => String(n).padStart(2, '0');
// A real day written YYYY-MM-DD: 2026-11-31 is not one, though date arithmetic would roll it into December.
export const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
export const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const today = () => new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Shanghai'}).format(new Date());

export function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export const weekday = iso => `周${WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()]}`;
export const monthLabel = iso => `${+iso.slice(0, 4)}年${+iso.slice(5, 7)}月`;

export function dateLabel(iso, withWeekday = false) {
  const label = `${+iso.slice(5, 7)}月${+iso.slice(8, 10)}日`;
  return withWeekday ? `${label} ${weekday(iso)}` : label;
}

export function parseTime(value) {
  const match = value.trim().match(/^(\d{1,2}):?(\d{2})$/);
  if (!match || +match[1] > 23 || +match[2] > 59) return null;
  return +match[1] * 60 + +match[2];
}

export const formatTime = minute => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
// HH:MM of a minute counted from midnight of the first day, with (+n) for the days after it.
export const dayClock = minute => `${formatTime(minute % 1440)}${minute >= 1440 ? `(+${Math.floor(minute / 1440)})` : ''}`;
