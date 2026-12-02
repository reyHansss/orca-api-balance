import { accountAmount, accountSettings, subscriptionAmount } from './account.mjs';

export const DEFAULT_DISPLAY_NAME = '中转余额';

const decimal = /^-?\d+\.\d{8}$/;
const id = value => typeof value === 'string' && /^\d+$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function normalizeDestination(value) {
  const rawUrl = typeof value?.url === 'string' ? value.url.trim() : '';
  if (!rawUrl) throw new Error('请输入 HTTPS 余额接口地址。');
  let parsed;
  try { parsed = new URL(rawUrl); }
  catch { throw new Error('余额接口地址格式无效。'); }
  if (parsed.protocol !== 'https:') throw new Error('余额接口必须使用 HTTPS。');
  if (parsed.username || parsed.password) throw new Error('余额接口地址不能包含用户名或密码。');
  if (parsed.hash) throw new Error('余额接口地址不能包含片段。');

  const rawName = typeof value?.name === 'string' ? value.name.trim() : '';
  if (rawName.length > 80 || /[\u0000-\u001f\u007f]/.test(rawName)) throw new Error('显示名称格式无效。');
  const destination = { url: parsed.href, name: rawName || DEFAULT_DISPLAY_NAME };
  if (value.showInBar === false) destination.showInBar = false;
  if (value.mode === 'account' || value.mode === 'subscription') return { ...destination, ...accountSettings(value) };
  if (value.mode && value.mode !== 'weekly') throw new Error('查询方式无效。');
  return destination;
}

export async function keyForDestination(destination, profileId = 'primary') {
  const { url } = normalizeDestination(destination);
  if (!globalThis.crypto?.subtle) throw new Error('当前环境无法为接口地址创建密钥隔离区。');
  const bytes = new TextEncoder().encode(profileId === 'primary' ? url : `${profileId}\n${url}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  const suffix = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
  return `balance-key-${suffix}`;
}

export function money(value) {
  if (typeof value !== 'string' || !decimal.test(value)) throw new Error('金额格式异常');
  const units = BigInt(value.replace('.', ''));
  const magnitude = units < 0n ? -units : units;
  const tenths = (magnitude + 5_000_000n) / 10_000_000n;
  const sign = units < 0n ? '-' : '';
  return { display: `${sign}$${tenths / 10n}.${tenths % 10n}`, sign: units < 0n ? -1 : units > 0n ? 1 : 0, units };
}

const beijingFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

function beijing(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) {
    throw new Error('时间格式异常');
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error('时间无效');
  }
  return beijingFormat.format(date);
}

// Both inputs are validated UTC timestamps. Preserve sub-millisecond precision.
function utcSortKey(value) {
  return value.slice(0, 19) + (value.slice(20, -1) || '').replace(/0+$/, '');
}

function weekly(win, asOf) {
  if (!win) throw new Error('缺少窗口');
  if (win.status === 'pending_refresh' && win.source === 'seat_config') {
    if (![win.remaining_usd, win.window_id, win.resets_at, win.valid_until].every(v => v === null)) {
      throw new Error('配置与账本字段冲突');
    }
    return { kind: 'config', total: money(win.total_usd).display };
  }
  if (win.source !== 'window_ledger' || !['current', 'pending_refresh'].includes(win.status) || !id(win.window_id)) {
    throw new Error('无法识别该窗口');
  }
  const remaining = money(win.remaining_usd);
  const current = win.status === 'current';
  const total = money(win.total_usd);
  const percent = total.units > 0n ? Number((remaining.units * 100n + total.units / 2n) / total.units) : null;
  const validUntil = current || win.valid_until !== null ? beijing(win.valid_until) : null;
  if (current && utcSortKey(asOf) >= utcSortKey(win.valid_until)) throw new Error('账本已过期');
  return {
    kind: current ? ({ '-1': 'negative', 0: 'zero', 1: 'current' })[remaining.sign] : 'ledger',
    remaining: remaining.display,
    total: total.display,
    remainingPercent: percent === null ? null : Math.min(100, Math.max(0, percent)),
    validUntil,
    reset: win.resets_at === null ? null : beijing(win.resets_at),
    resetUtc: win.resets_at
  };
}

export function parseBalance(body) {
  if (!record(body) || body.schema_version !== 1 || !id(body.group_id) || !Array.isArray(body.seats) ||
      body.status !== (body.seats.length ? 'ok' : 'no_active_seats')) throw new Error('无法识别余额响应');
  const asOfUtc = body.as_of;
  const asOf = beijing(asOfUtc);
  const seen = new Set();
  const seats = body.seats.map(seat => {
    if (!record(seat) || !id(seat.seat_id) || seen.has(seat.seat_id) ||
        !id(seat.contract_id) || !Number.isSafeInteger(seat.seat_no) || seat.seat_no < 1) {
      throw new Error('席位格式异常');
    }
    seen.add(seat.seat_id);
    let week;
    try { week = weekly(seat.windows?.['7d'], asOfUtc); }
    catch { week = { kind: 'unknown' }; }
    return { id: seat.seat_id, label: `租约 ${seat.contract_id} · 席位 ${seat.seat_no}（ID ${seat.seat_id}）`, week };
  });
  return { asOf, asOfUtc, seats };
}

// Structured presentation fields for the panel. Every value comes from the parsed response or is null.
const noFacts = {
  station: DEFAULT_DISPLAY_NAME, amount: null, amountLabel: null, total: null, totalLabel: null, validUntil: null,
  reset: null, resetUtc: null, remainingPercent: null, asOf: null, asOfUtc: null, seat: null, statusBar: null
};

export function view(kind, short, title, rows = [], facts = {}) {
  const station = facts.station || DEFAULT_DISPLAY_NAME;
  const label = facts.mode === 'account' ? '余额' : facts.mode === 'subscription' ? '月卡' : '7天';
  return {
    kind, short: `${station} · ${label} ${short}`, title, rows,
    tooltip: [station, title, ...rows.map(([label, value]) => `${label}　${value}`)].join('\n'),
    facts: { ...noFacts, ...facts }
  };
}

export function seatView(balance, selected, displayName = DEFAULT_DISPLAY_NAME) {
  const { seats, asOf } = balance;
  const asOfRow = ['查询基准 as_of（北京时间）', asOf];
  const time = { station: displayName, asOf, asOfUtc: balance.asOfUtc ?? null };
  if (!seats.length) return view('empty', '无席位', '当前无有效席位', [asOfRow], time);
  const seat = seats.find(candidate => candidate.id === selected?.id);
  if (!selected?.id || (seats.length > 1 && !selected.confirmed && seat)) {
    return view('choose', '请选择席位', '请选择要显示的席位。', [asOfRow], time);
  }
  if (!seat) return view('missing', '席位缺失', `原席位 ${selected?.id} 不在本次结果中，请重新选择席位。`, [asOfRow], time);
  const { week } = seat;
  const labels = {
    current: '7 天余额', zero: '7 天余额为零', negative: '7 天余额为负', ledger: '7 天余额待刷新（已有账本）',
    config: '7 天余额待刷新（仅有席位配置）', unknown: '无法确认该席位的 7 天额度'
  };
  const short = {
    current: week.remaining, zero: week.remaining, negative: week.remaining,
    ledger: `${week.remaining} 待刷新`, config: '待刷新', unknown: '未知'
  };
  const old = week.kind === 'ledger' ? '旧账本' : '';
  const rows = [['当前席位', seat.label]];
  if (week.kind === 'config') {
    rows.push(['剩余', '首份账本待刷新']);
    rows.push(['席位配置总额 total_usd', week.total]);
  } else if (week.remaining !== undefined) {
    rows.push([week.kind === 'ledger' ? '旧账本剩余' : '已入账剩余', week.remaining]);
    rows.push([`${old || '账本'}总额 total_usd`, week.total]);
    if (week.validUntil) rows.push([`${old || '账本'}有效至 valid_until（北京时间）`, week.validUntil]);
    if (week.reset) rows.push([`${old || '账本'}重置 resets_at（北京时间）`, week.reset]);
  }
  rows.push(asOfRow);
  const amount = week.kind === 'config' ? null : week.remaining ?? null;
  return view(week.kind, short[week.kind], labels[week.kind], rows, {
    ...time, seat: seat.label, amount,
    amountLabel: amount === null ? null : week.kind === 'ledger' ? '旧账本剩余' : '7 天剩余',
    total: week.total ?? null,
    totalLabel: week.total === undefined ? null : week.kind === 'config' ? '席位配置总额' : `${old || '账本'}总额`,
    validUntil: week.validUntil ?? null,
    reset: amount === null ? null : week.reset ?? null,
    resetUtc: week.resetUtc ?? null,
    remainingPercent: week.remainingPercent ?? null
  });
}

export class BalanceError extends Error {}
export class UnknownBalance extends BalanceError {}

export async function fetchBalance(destination, key, signal) {
  let configured;
  try { configured = normalizeDestination(destination); }
  catch { throw new BalanceError('余额接口配置无效。'); }
  if (typeof key !== 'string' || !key) throw new BalanceError('缺少有效的模型 Key。');

  const deadline = AbortSignal.timeout(10_000);
  const requestSignal = AbortSignal.any([signal, deadline]);
  try {
    const response = await fetch(configured.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      cache: 'no-store',
      signal: requestSignal
    });
    // Node exposes the 3xx response; browser-style fetch returns an opaque redirect with status 0.
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw new BalanceError('接口返回重定向，已停止查询。');
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) throw new BalanceError('HTTP 401 · 请更新该接口的凭证。');
      throw new BalanceError(`HTTP ${response.status} · 接口未能完成余额查询。`);
    }
    const isJson = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
    if (!isJson) {
      await response.body?.cancel();
      throw new UnknownBalance('无法识别接口响应，请检查接口格式或稍后刷新。');
    }
    let payload;
    try { payload = await response.json(); }
    catch (error) { if (error instanceof SyntaxError) throw new UnknownBalance('无法识别接口响应，请检查接口格式或稍后刷新。'); throw error; }
    if (configured.mode === 'account' || configured.mode === 'subscription') {
      if (String(payload?.code) === '401') throw new BalanceError('凭证无效或已过期，请重新保存。');
      if ((payload && Object.hasOwn(payload, 'success') && payload.success !== true) ||
          (payload && Object.hasOwn(payload, 'code') && ![0, '0'].includes(payload.code))) {
        throw new BalanceError('接口报告查询失败，请检查凭证和接口地址。');
      }
      const amount = configured.mode === 'subscription'
        ? subscriptionAmount(payload, configured)
        : accountAmount(payload, configured);
      if (!amount && configured.mode === 'subscription') throw new UnknownBalance('未找到有效月卡额度，请核对套餐状态、匹配条件和额度字段。');
      if (!amount) throw new UnknownBalance('未找到有效金额，请核对余额字段路径。');
      return amount;
    }
    try { return parseBalance(payload); }
    catch { throw new UnknownBalance('无法识别接口响应，请检查接口格式或稍后刷新。'); }
  } catch (error) {
    if (error instanceof BalanceError) throw error;
    if (deadline.aborted) throw new BalanceError('余额查询超时（10 秒）。');
    if (signal.aborted) throw new BalanceError('查询已取消。');
    throw new BalanceError('无法连接余额接口，请检查网络后刷新。');
  }
}
