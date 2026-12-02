import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { BalanceError, UnknownBalance, fetchBalance, money, parseBalance, seatView } from '../src/providers/weekly.mjs';

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
}

function describe(body) {
  return seatView(parseBalance(body), { id: body.seats[0]?.seat_id, confirmed: true });
}

test('rounds decimal strings at the half tenth, including carry, negative and large amounts', () => {
  for (const [input, expected] of [
    ['43.64999999', '$43.6'], ['43.65000000', '$43.7'], ['8.99999999', '$9.0'],
    ['12.45000000', '$12.5'], ['-0.25000000', '-$0.3'], ['0.00000000', '$0.0'],
    ['-0.00000001', '-$0.0'], ['12345678901234567890.15000000', '$12345678901234567890.2']
  ]) assert.equal(money(input).display, expected);
  for (const invalid of [null, 0, 'NaN', '1e10', '1.00']) assert.throws(() => money(invalid));
});

test('displays only 7d remaining and labels server and reset times in Beijing', () => {
  const state = describe(fixture('current'));
  assert.equal(state.kind, 'current');
  assert.equal(state.short, '中转余额 · 7天 $43.7');
  for (const text of ['中转余额', 'as_of（北京时间）　2034-05-06 17:08:07',
    'resets_at（北京时间）　2034-05-09 09:30:00', '2101']) assert.ok(state.tooltip.includes(text));
  // 5h window: remaining 12.45, total 18.00, resets 2034-05-06 20:00 Beijing. None may leak.
  assert.doesNotMatch(state.tooltip, /12\.5|\$18\.0|20:00:00|5h/);
  assert.deepEqual(state.facts, {
    station: '中转余额', amount: '$43.7', amountLabel: '7 天剩余',
    total: '$81.3', totalLabel: '账本总额', validUntil: '2034-05-09 09:30:00', reset: '2034-05-09 09:30:00',
    resetUtc: '2034-05-09T01:30:00Z', remainingPercent: 54,
    asOf: '2034-05-06 17:08:07', asOfUtc: '2034-05-06T09:08:07.654321Z',
    seat: '租约 701 · 席位 1（ID 2101）', statusBar: null
  });
  assert.doesNotMatch(JSON.stringify(state.facts), /12\.5|\$18\.0|20:00:00|5h/);
});

test('tooltip shows 7d total and ledger valid_until separately from resets_at, with the original rounding', () => {
  const body = fixture('current');
  Object.assign(body.seats[0].windows['7d'], {
    total_usd: '80.95000000', valid_until: '2034-05-08T15:00:00Z', resets_at: '2034-05-08T16:00:00Z'
  });
  const state = describe(body);
  assert.equal(state.short, '中转余额 · 7天 $43.7');
  const lines = state.tooltip.split('\n');
  assert.deepEqual(lines.slice(4, 7), [
    '账本总额 total_usd　$81.0',
    '账本有效至 valid_until（北京时间）　2034-05-08 23:00:00',
    '账本重置 resets_at（北京时间）　2034-05-09 00:00:00'
  ]);
  assert.equal(lines[3], '已入账剩余　$43.7', 'remaining stays ahead of total');
  assert.equal(state.facts.validUntil, '2034-05-08 23:00:00');
  assert.equal(state.facts.reset, '2034-05-09 00:00:00');
  assert.equal(state.facts.resetUtc, '2034-05-08T16:00:00Z');

  const model = parseBalance(fixture('multiple'));
  const ledger = seatView(model, { id: '2102', confirmed: true });
  assert.match(ledger.tooltip, /旧账本总额 total_usd　\$81\.3/);
  assert.match(ledger.tooltip, /旧账本有效至 valid_until（北京时间）　2034-05-06 17:00:00/);
  const pending = fixture('multiple');
  pending.seats[0].windows['7d'].valid_until = null;
  const noValidity = seatView(parseBalance(pending), { id: '2102', confirmed: true });
  assert.doesNotMatch(noValidity.tooltip, /valid_until/);
  assert.equal(noValidity.facts.validUntil, null);
});

test('quota percentage uses unrounded amounts and requires a positive total', () => {
  const body = fixture('current');
  const week = body.seats[0].windows['7d'];
  for (const [remaining, total, percent] of [
    ['0.04500000', '0.07500000', 60], ['100.00000000', '81.25000000', 100], ['1.00000000', '0.00000000', null]
  ]) {
    Object.assign(week, { remaining_usd: remaining, total_usd: total });
    assert.equal(describe(body).facts.remainingPercent, percent);
  }
});

test('presentation facts never invent an amount, reset or time the response did not provide', () => {
  const model = parseBalance(fixture('multiple'));
  const ledger = seatView(model, { id: '2102', confirmed: true }).facts;
  assert.equal(ledger.amountLabel, '旧账本剩余');
  assert.equal(ledger.amount, '$51.4');
  const config = seatView(model, { id: '2103', confirmed: true }).facts;
  assert.equal(config.amount, null);
  assert.equal(config.reset, null);
  assert.equal(config.validUntil, null);
  assert.deepEqual([config.totalLabel, config.total], ['席位配置总额', '$64.4']);
  assert.equal(config.seat, '租约 702 · 席位 1（ID 2103）');
  for (const state of [seatView(model, null), seatView(model, { id: '404', confirmed: true }),
    seatView(parseBalance(fixture('empty')), null)]) {
    assert.equal(state.facts.amount, null);
    assert.equal(state.facts.seat, null);
    assert.equal(state.facts.asOf, '2034-05-06 17:08:07');
  }
  const body = fixture('current');
  Object.assign(body.seats[0].windows['7d'], { resets_at: null });
  assert.equal(describe(body).facts.reset, null);
  assert.equal(describe(body).facts.resetUtc, null);
  body.seats[0].windows['7d'].remaining_usd = null;
  const unknown = describe(body);
  assert.deepEqual([unknown.kind, unknown.facts.amount, unknown.facts.total, unknown.facts.validUntil], ['unknown', null, null, null]);
  assert.doesNotMatch(unknown.tooltip, /total_usd|valid_until/);
});

test('zero, tiny negative, missing amount and unknown window are distinct', () => {
  for (const [amount, kind] of [['0.00000000', 'zero'], ['-0.00000001', 'negative'], [null, 'unknown']]) {
    const body = fixture('current');
    Object.assign(body.seats[0].windows['7d'], { remaining_usd: amount, resets_at: null });
    const state = describe(body);
    assert.equal(state.kind, kind);
    assert.doesNotMatch(state.tooltip, /resets_at/);
  }
  for (const modification of [{ status: 'new' }, { source: 'seat_config' }, { valid_until: null },
    { valid_until: '2034-05-06T09:08:07.654320Z' }, { resets_at: '2034-02-30T00:00:00Z' }]) {
    const body = fixture('current');
    Object.assign(body.seats[0].windows['7d'], modification);
    assert.equal(describe(body).kind, 'unknown');
  }
  const body = fixture('current');
  body.seats[0].windows['7d'].valid_until = '2034-05-06T09:08:07.654322Z';
  assert.equal(describe(body).kind, 'current');
});

test('guide examples distinguish pending ledger, config-only pending, and empty seats', () => {
  const model = parseBalance(fixture('multiple'));
  const ledger = seatView(model, { id: '2102', confirmed: true });
  assert.match(ledger.short, /\$51\.4 待刷新$/);
  assert.match(ledger.tooltip, /旧账本剩余/);
  const config = seatView(model, { id: '2103', confirmed: true });
  assert.match(config.short, /待刷新$/);
  assert.match(config.tooltip, /剩余　首份账本待刷新\n席位配置总额 total_usd　\$64\.4/);
  assert.doesNotMatch(config.tooltip, /剩余　\$|resets_at|valid_until/);
  assert.match(config.title, /仅有席位配置/);
  assert.equal(describe(fixture('empty')).kind, 'empty');
  assert.equal(seatView(model, null).kind, 'choose');
  assert.equal(seatView(model, { id: '4040', confirmed: true }).kind, 'missing');
});

test('new versions, inconsistent seats, duplicate IDs and malformed timestamps fail closed', () => {
  for (const patch of [{ schema_version: 2 }, { status: 'future' }, { seats: [] }, { as_of: 'yesterday' }]) {
    assert.throws(() => parseBalance(Object.assign(fixture('current'), patch)));
  }
  const body = fixture('current');
  body.seats.push(body.seats[0]);
  assert.throws(() => parseBalance(body));
});

const stubKey = 'fixture-placeholder';
const destination = { url: 'https://example.invalid/v1/weekly/balance' };
const query = () => fetchBalance(destination, stubKey, new AbortController().signal);

test('calls the configured endpoint once with a bearer header, no body or redirects, and a 10s deadline', async t => {
  const deadline = t.mock.method(AbortSignal, 'timeout');
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://example.invalid/v1/weekly/balance');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.body, undefined);
    assert.deepEqual(options.headers, { Authorization: 'Bearer ' + stubKey, Accept: 'application/json' });
    return Response.json(fixture('current'));
  });
  assert.equal((await query()).seats[0].week.remaining, '$43.7');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(deadline.mock.calls[0].arguments[0], 10000);
});

test('refuses redirects and discards untrusted errors, HTML, malformed JSON and unknown versions', async t => {
  let reply;
  const mock = t.mock.method(globalThis, 'fetch', async () => reply);
  for (const [response, type, pattern] of [
    [new Response('', { status: 307, headers: { location: 'https://example.invalid/redirected' } }), BalanceError, /重定向/],
    [Response.json({ code: 'ACCESS_SCOPE_REQUIRED', message: stubKey }, { status: 403 }), BalanceError, /HTTP 403/],
    [Response.json({ code: stubKey, message: stubKey }, { status: 401 }), BalanceError, /HTTP 401/],
    [new Response(stubKey, { status: 503 }), BalanceError, /HTTP 503/],
    [new Response('<html>'), UnknownBalance, /无法识别/],
    [new Response('{', { headers: { 'content-type': 'application/json' } }), UnknownBalance, /无法识别/],
    [Response.json({ ...fixture('current'), schema_version: 4 }), UnknownBalance, /无法识别/]
  ]) {
    reply = response;
    await assert.rejects(query, error => error instanceof type && pattern.test(error.message) && !error.message.includes(stubKey));
  }
  assert.equal(mock.mock.callCount(), 7);
});

test('an opaque manual redirect is refused as a redirect, not reported as HTTP 0', async t => {
  t.mock.method(globalThis, 'fetch', async () => ({ type: 'opaqueredirect', status: 0, headers: new Headers(), body: null }));
  await assert.rejects(query, error => error instanceof BalanceError && /重定向/.test(error.message));
});

test('handles timeouts while reading the response body, cancellation and redacted transport errors', async t => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const mock = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json() {
        timeout.abort();
        signal.throwIfAborted();
      }
    };
  });
  await assert.rejects(query, /超时/);
  mock.mock.mockImplementation(async (url, { signal }) => {
    signal.throwIfAborted();
    throw new Error(stubKey);
  });
  const fresh = new AbortController();
  AbortSignal.timeout.mock.mockImplementation(() => fresh.signal);
  await assert.rejects(() => fetchBalance(destination, stubKey, AbortSignal.abort()), /已取消/);
  await assert.rejects(query, error => error instanceof BalanceError && !error.message.includes(stubKey));
});
