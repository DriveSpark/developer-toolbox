const beijingOffsetMs = 8 * 60 * 60 * 1000;
const maxDateMs = 8_640_000_000_000_000n;

export function readTimestamp(text, selectedUnit) {
  const match = text.trim().match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!match) throw new Error('请输入秒或毫秒时间戳。');

  const digits = match[2].replace(/^0+(?=\d)/, '');
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const unit = selectedUnit === 'auto' ? (digits.length >= 12 ? 'ms' : 's') : selectedUnit;
  if (digits.length > 16) throw new Error('时间戳超出可转换范围。');
  if (unit === 'ms' && fraction) throw new Error('毫秒时间戳需要是整数。');
  if (unit === 's' && fraction.length > 3) throw new Error('秒时间戳最多保留三位小数。');

  let milliseconds = BigInt(digits);
  if (unit === 's') milliseconds = milliseconds * 1000n + BigInt(fraction.padEnd(3, '0'));
  if (match[1] === '-') milliseconds = -milliseconds;
  if (milliseconds < -maxDateMs || milliseconds > maxDateMs) throw new Error('时间戳超出可转换范围。');
  return { milliseconds: Number(milliseconds), unit };
}

export function readDateTime(text, selectedZone) {
  const input = text.trim();
  const match = input.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!match) throw new Error('请输入日期时间，例如 2026-12-16 14:30:00。');

  const [, date, time = '00:00', seconds = '00', fraction = '', zone] = match;
  const iso = `${date}T${time}:${seconds}.${fraction.padEnd(3, '0')}Z`;
  const wallTime = new Date(iso);
  if (Number.isNaN(wallTime.getTime()) || wallTime.toISOString() !== iso) {
    throw new Error('日期或时间超出有效范围。');
  }

  let offset = selectedZone === 'beijing' ? beijingOffsetMs : 0;
  if (zone?.toUpperCase() === 'Z') {
    offset = 0;
  } else if (zone) {
    const hours = Number(zone.slice(1, 3));
    const minutes = Number(zone.slice(-2));
    if (hours > 23 || minutes > 59) throw new Error('时区偏移无效。');
    offset = (hours * 60 + minutes) * 60_000 * (zone[0] === '-' ? -1 : 1);
  }
  return wallTime.getTime() - offset;
}

function writeTimestampSeconds(milliseconds) {
  const magnitude = BigInt(Math.abs(milliseconds));
  const seconds = magnitude / 1000n;
  const fraction = String(magnitude % 1000n).padStart(3, '0').replace(/0+$/, '');
  return `${milliseconds < 0 ? '-' : ''}${seconds}${fraction ? `.${fraction}` : ''}`;
}

export function describeTimestamp(milliseconds) {
  const utc = new Date(milliseconds);
  const beijing = new Date(milliseconds + beijingOffsetMs);
  if (!Number.isFinite(utc.getTime()) || !Number.isFinite(beijing.getTime())) {
    throw new Error('时间戳超出可转换范围。');
  }
  return {
    s: writeTimestampSeconds(milliseconds),
    ms: String(milliseconds),
    beijing: `${beijing.toISOString().slice(0, -1)}+08:00`,
    utc: utc.toISOString(),
  };
}
