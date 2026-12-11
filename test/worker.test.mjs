import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url)));
const { default: activate, deactivate } = await import(new URL('../' + manifest.main, import.meta.url));
function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
}
const destination = { url: 'https://example.invalid/balance', name: '中转余额' };
const { keyForDestination } = await import('../src/providers/weekly.mjs');
const secretSlot = await keyForDestination(destination);
const demoKey = 'fixture-placeholder';
const weeklyStatus = '中转余额 $43.7 54% 2d 16h';

function host(t, options = {}) {
  const panels = new Map();
  const commands = new Map();
  const data = new Map([['balance.destination', destination]]);
  const statusBar = [];
  const posts = [];
  const requests = [];
  const ctx = { key: demoKey, protection: 'os-keyring', response: fixture('current'),
    now: Date.parse('2034-05-06T09:30:00Z'), ...options };
  function register(map, id, handler) {
    map.set(id, handler);
    return { dispose() { map.delete(id); } };
  }
  const api = {
    panels: { handle: (id, fn) => register(panels, id, fn), post: (id, payload) => posts.push({ id, payload }) },
    commands: { register: (id, fn) => register(commands, id, fn) },
    storage: { get: async key => data.get(key) ?? null, set: async (key, value) => { data.set(key, structuredClone(value)); } },
    host: {
      async call(method, params) {
        switch (method) {
          case 'secrets.protection': return { status: ctx.protection };
          case 'storage.delete': return { ok: data.delete(params.key) };
          case 'secrets.get':
            assert.deepEqual(params, { key: secretSlot });
            return { value: ctx.key };
          case 'statusBar.update':
            assert.equal(params.id, manifest.contributes.statusBarItems[0].id);
            statusBar.push(params);
            return { ok: true };
          default: throw new Error('Unexpected host method: ' + method);
        }
      }
    }
  };
  const timers = new Map();
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    const timer = { fn, ms };
    timers.set(ms, timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => {
    assert.equal(timers.get(timer.ms), timer);
    timers.delete(timer.ms);
  });
  t.mock.method(Date, 'now', () => ctx.now);
  const network = t.mock.method(globalThis, 'fetch', async (_url, { headers }) => {
    requests.push(headers.Authorization);
    return Response.json(ctx.response);
  });
  const rpc = (method, input = {}) => panels.get('balance.' + method)(input);
  activate(api);
  t.after(async () => {
    await deactivate();
    assert.equal(commands.size, 0);
    assert.equal(panels.size, 0);
    assert.equal(timers.size, 0);
    assert.ok(!JSON.stringify([statusBar, posts, [...data]]).includes(demoKey));
  });
  return { api, data, commands, ctx, statusBar, posts, requests, timers, network, rpc };
}

test('real manifest entry starts, polls every ten minutes, posts updates and implements the status bar command', async t => {
  const h = host(t);
  assert.equal((await h.rpc('refresh')).short, '中转余额 · 7天 $43.7');
  assert.equal(h.statusBar.at(-1).text, weeklyStatus);
  assert.equal(h.statusBar.at(-1).tooltip, 'Refresh');
  assert.equal(manifest.contributes.statusBarItems[0].tooltip, 'Refresh');
  assert.equal(manifest.contributes.statusBarItems[0].icon, undefined);
  assert.equal(h.requests.length, 1);
  h.ctx.response.seats[0].windows['7d'].remaining_usd = '11.25000000';
  await h.rpc('refresh');
  assert.equal(h.statusBar.at(-1).text, '中转余额 $11.3 14% 2d 16h');
  h.ctx.response.seats[0].windows['7d'].remaining_usd = '0.00000000';
  h.timers.get(600_000).fn();
  await h.rpc('refresh');
  assert.equal(h.statusBar.at(-1).text, '中转余额 $0.0 0% 2d 16h');
  assert.equal(h.statusBar.at(-1).tone, 'warning');
  assert.equal(h.requests.length, 3);
  h.ctx.response.seats[0].windows['7d'].remaining_usd = '-0.25000000';
  const command = manifest.contributes.statusBarItems[0].command;
  assert.equal(await h.commands.get(command)(), '中转余额 -$0.3 0% 2d 16h');
  assert.equal(h.statusBar.at(-1).tone, 'danger');
  assert.ok(h.posts.every(post => post.id === 'balance.changed'));
  assert.ok(!JSON.stringify(h.rpc('snapshot')).includes(demoKey));
});

test('the status bar counts down locally to the weekly reset and handles a missing reset', async t => {
  const h = host(t);
  const week = h.ctx.response.seats[0].windows['7d'];
  const reset = Date.parse(week.resets_at);
  h.ctx.now = reset - 92 * 60_000;
  await h.rpc('configure', { ...destination, name: 'Cheese' });
  const fetches = h.requests.length;
  const tick = h.timers.get(60_000).fn;
  assert.equal(h.statusBar.at(-1).text, 'Cheese $43.7 54% 1h 32m');
  h.ctx.now += 60_000;
  await tick();
  assert.match(h.statusBar.at(-1).text, /1h 31m$/);
  h.ctx.now = reset - 1;
  await tick();
  assert.match(h.statusBar.at(-1).text, /<1m$/);
  h.ctx.now = reset;
  await tick();
  assert.equal(h.statusBar.at(-1).text, 'Cheese $43.7 Pending');
  assert.equal(h.statusBar.at(-1).tone, 'warning');
  const updates = h.statusBar.length;
  await tick();
  assert.equal(h.statusBar.length, updates);
  assert.equal(h.requests.length, fetches);
  week.resets_at = null;
  await h.rpc('refresh');
  assert.equal(h.statusBar.at(-1).text, 'Cheese $43.7 54%');
  week.total_usd = '0.00000000';
  await h.rpc('refresh');
  assert.equal(h.statusBar.at(-1).text, 'Cheese $43.7');
  Object.assign(week, { status: 'pending_refresh', resets_at: new Date(reset).toISOString() });
  await h.rpc('refresh');
  assert.equal(h.statusBar.at(-1).text, 'Cheese $43.7 Pending');
});

test('a sole seat is bound across restarts, expansion to multiple requires confirmation; disappearing never switches', async t => {
  const h = host(t);
  const initial = await h.rpc('refresh');
  const id = initial.seatId;
  const many = fixture('multiple');
  many.seats[0].seat_id = id;
  h.ctx.response = many;
  const choose = await h.rpc('refresh');
  assert.equal(choose.kind, 'choose');
  assert.equal(choose.seatId, null);
  assert.equal(choose.seats.length, 2);
  const confirmed = await h.rpc('selectSeat', { id: '2103' });
  assert.equal(confirmed.kind, 'config');
  h.ctx.response = fixture('empty');
  assert.equal((await h.rpc('refresh')).kind, 'empty');
  await deactivate();
  activate(h.api);
  h.ctx.response = fixture('current');
  const missing = await h.rpc('refresh');
  assert.equal(missing.kind, 'missing');
  assert.equal(missing.seatId, null);
  await assert.rejects(() => h.rpc('selectSeat', { id: '2103' }));
  assert.equal(h.rpc('snapshot').kind, 'missing');
  assert.equal((await h.rpc('selectSeat', { id })).kind, 'current');
});

test('an unresolved choice survives timing changes, reorderings and worker restart', async t => {
  const h = host(t, { response: fixture('multiple') });
  assert.equal((await h.rpc('refresh')).kind, 'choose');
  h.ctx.response.seats.reverse();
  assert.equal((await h.rpc('refresh')).seatId, null);
  h.ctx.response.seats.pop();
  await deactivate();
  activate(h.api);
  assert.equal((await h.rpc('refresh')).kind, 'choose');
  assert.equal((await h.rpc('selectSeat', { id: '2103' })).seatId, '2103');
});

test('blocked secure storage, missing key, HTTP failure and unknown schema clear displayed balances', async t => {
  const h = host(t, { protection: 'unavailable' });
  assert.match((await h.rpc('refresh')).title, /密钥保护不可用/);
  assert.equal(h.network.mock.callCount(), 0);
  h.ctx.protection = 'os-keyring';
  h.ctx.key = null;
  assert.equal((await h.rpc('credentialsChanged')).kind, 'unconfigured');
  assert.equal(h.network.mock.callCount(), 0);
  h.ctx.key = demoKey;
  assert.equal((await h.rpc('credentialsChanged')).kind, 'current');
  h.ctx.response.schema_version = 2;
  assert.equal((await h.rpc('refresh')).kind, 'unknown');
  h.network.mock.mockImplementation(async () => Response.json({ code: 'INVALID_CREDENTIAL', message: demoKey }, { status: 401 }));
  const error = await h.rpc('refresh');
  assert.equal(error.kind, 'error');
  assert.equal(error.tone, 'danger');
  assert.equal(error.facts.amount, null);
  assert.equal(error.facts.asOf, null);
  assert.match(error.title, /HTTP 401/);
  assert.doesNotMatch(error.tooltip, /\$|fixture-placeholder/);
  assert.deepEqual(error.seats, []);
});

test('coalesces overlapping refreshes and discards a late previous-key response', async t => {
  const h = host(t);
  await h.rpc('refresh');
  const started = Promise.withResolvers();
  const deferred = Promise.withResolvers();
  let signal;
  h.network.mock.mockImplementationOnce(async (_url, options) => {
    signal = options.signal;
    started.resolve();
    return deferred.promise;
  });
  const first = h.rpc('refresh');
  const second = h.rpc('refresh');
  await started.promise;
  h.ctx.key = null;
  const changed = h.rpc('credentialsChanged');
  assert.ok(signal.aborted);
  assert.equal(h.rpc('snapshot').kind, 'loading');
  deferred.resolve(Response.json(fixture('multiple')));
  await Promise.all([first, second, changed]);
  assert.equal(h.network.mock.callCount(), 2);
  assert.equal(h.rpc('snapshot').kind, 'unconfigured');
  assert.ok(h.statusBar.every(item => !item.text.includes('Select seat')));
});

test('a storage failure cannot present an unremembered seat as selected', async t => {
  const h = host(t);
  h.api.storage.set = async () => { throw new Error(demoKey); };
  const state = await h.rpc('refresh');
  assert.equal(state.kind, 'error');
  assert.doesNotMatch(state.tooltip, /\$|fixture-placeholder/);
  h.api.storage.get = async key => key === 'balance.destination' ? destination : { destination: destination.url, unexpected: 'data' };
  assert.equal((await h.rpc('refresh')).kind, 'choose');
  await assert.rejects(() => h.rpc('selectSeat', { id: h.rpc('snapshot').seats[0].id }), /无法保存席位/);
  assert.equal(h.rpc('snapshot').kind, 'choose');
});

test('snapshot keeps the panel tone and reports a failed status bar update', async t => {
  const h = host(t);
  const ok = await h.rpc('refresh');
  assert.equal(ok.tone, 'success');
  assert.equal(h.statusBar.at(-1).tone, 'success');
  assert.equal(ok.facts.amount, '$43.7');
  assert.equal(ok.facts.statusBar, null);
  const call = h.api.host.call;
  h.api.host.call = async (method, params) => {
    if (method === 'statusBar.update') throw new Error('unavailable');
    return call(method, params);
  };
  const failed = await h.rpc('refresh');
  assert.equal(failed.facts.statusBar, '更新失败，请手动刷新。');
  assert.deepEqual(failed.rows.at(-1), ['状态栏', '更新失败，请手动刷新。']);
});

test('deactivation aborts the request, releases handlers and prevents late updates', async t => {
  const h = host(t);
  const started = Promise.withResolvers();
  h.network.mock.mockImplementation(async (_url, options) => {
    started.resolve();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  });
  await started.promise;
  await deactivate();
  assert.equal(h.statusBar.length, 0);
  assert.equal(h.posts.length, 0);
});

test('deactivation finishes even if Orca never answers a pending status bar update', async t => {
  const h = host(t);
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const call = h.api.host.call;
  h.api.host.call = (method, params) => {
    if (method !== 'statusBar.update') return call(method, params);
    started.resolve();
    return reply.promise;
  };
  const refresh = h.rpc('refresh');
  await started.promise;

  const shutdown = deactivate();
  const watchdog = new AbortController();
  try {
    const result = await Promise.race([
      shutdown.then(() => 'closed'),
      delay(1500, 'stuck', { signal: watchdog.signal })
    ]);
    assert.equal(result, 'closed');
  } finally {
    watchdog.abort();
    reply.resolve({ ok: true });
    await Promise.all([refresh, shutdown]);
  }
  assert.equal(h.posts.length, 0);
});


test('a new destination never receives the saved key for the previous URL', async t => {
  const h = host(t);
  assert.equal((await h.rpc('refresh')).kind, 'current');
  const call = h.api.host.call;
  h.api.host.call = (method, params) => method === 'secrets.get' && params.key !== secretSlot
    ? { value: null } : call(method, params);
  const other = { name: '备用', url: 'https://other.example.invalid/balance' };
  const changed = await h.rpc('configure', other);
  assert.equal(changed.kind, 'unconfigured');
  assert.equal(changed.destination.url, other.url);
  assert.equal(h.requests.length, 1);
  await assert.rejects(() => h.rpc('configure', { url: 'http://example.invalid/' }), /HTTPS/);
  assert.equal((await h.rpc('configure', destination)).kind, 'current');
  assert.equal(h.requests.length, 2);
});


test('account settings persist across activation and clear weekly seat and stale amount', async t => {
  const h = host(t);
  assert.equal((await h.rpc('refresh')).kind, 'current');
  const config = { ...destination, mode: 'account', field: 'data.wallet', currency: 'USD' };
  h.ctx.response = { success: true, code: 0, data: { wallet: 0 } };
  const zero = await h.rpc('configure', config);
  assert.equal(zero.short, '中转余额 · 余额 $0.0');
  assert.equal(zero.seatId, null);
  assert.deepEqual(zero.seats, []);
  await deactivate();
  activate(h.api);
  h.ctx.response.data.wallet = '-1.25';
  assert.equal((await h.rpc('refresh')).tone, 'danger');
  h.ctx.response = { success: false, code: 401, data: { wallet: 100 } };
  const denied = await h.rpc('refresh');
  assert.equal(denied.facts.amount, null);
  assert.equal(denied.short, '中转余额 · 余额 查询失败');
  h.ctx.response = fixture('current');
  assert.equal((await h.rpc('configure', destination)).kind, 'current');
});


test('monthly quota survives a restart and drives the panel and status bar from the first matching active card', async t => {
  const h = host(t);
  await h.rpc('refresh');
  const config = { ...destination, mode: 'subscription', listField: 'data.cards', remainingField: 'wallet.available',
    planField: 'product.title', daysField: 'product.days', statusField: 'state', activeValue: 'enabled', monthlyMatch: '月卡' };
  const card = (state, title, days, available) => ({ state, product: { title, days }, wallet: { available } });
  const monthly = card('enabled', '标准套餐', 30, '8.55');
  const cards = [card('expired', '月卡', 30, 24), card('enabled', '周卡', 7, 16), monthly,
    card('enabled', '备用月卡', null, 6)];
  h.ctx.response = { data: { wallet: 50, cards } };
  const first = await h.rpc('configure', config);
  assert.equal(first.title, '月卡剩余额度');
  assert.equal(first.facts.amount, '$8.6');
  assert.equal(h.statusBar.at(-1).text, '中转余额 · 月卡 $8.6');
  await deactivate();
  activate(h.api);
  for (const [raw, display, kind] of [[0, '$0.0', 'zero'], [4, '$4.0', 'current'], ['-1.25', '-$1.3', 'negative']]) {
    monthly.wallet.available = raw;
    const refreshed = await h.rpc('refresh');
    assert.equal(refreshed.facts.amount, display);
    assert.equal(refreshed.kind, kind);
  }
  cards.splice(2, 1);
  assert.equal((await h.rpc('refresh')).facts.amount, '$6.0');
  cards.pop();
  assert.equal((await h.rpc('refresh')).facts.amount, null);
  assert.equal(h.statusBar.at(-1).text, '中转余额 · 月卡 未知');
});

test('two accounts at one URL keep isolated credentials, refresh independently and survive restart', async t => {
  const h = host(t);
  await h.rpc('refresh');
  const secrets = new Map([[secretSlot, demoKey]]);
  const call = h.api.host.call;
  h.api.host.call = async (method, params) => {
    if (method === 'secrets.get') return { value: secrets.get(params.key) ?? null };
    if (method === 'secrets.delete') return { ok: secrets.delete(params.key) };
    return call(method, params);
  };
  const second = { ...destination, name: '备用', mode: 'account', field: 'data.wallet', currency: 'USD' };
  const added = await h.rpc('add', second);
  const profileId = added.profileId;
  assert.equal(added.kind, 'unconfigured');
  assert.equal(added.platforms.length, 2);
  const accountKey = await keyForDestination(second, profileId);
  assert.notEqual(accountKey, secretSlot);
  secrets.set(accountKey, 'second-fixture');
  let rejectSecond = false;
  h.network.mock.mockImplementation(async (_url, { headers }) => {
    if (headers.Authorization === 'Bearer ' + demoKey) return Response.json(fixture('current'));
    assert.equal(headers.Authorization, 'Bearer second-fixture');
    return rejectSecond ? new Response(null, { status: 401 }) : Response.json({ data: { wallet: 25 } });
  });
  const both = `${weeklyStatus} ｜ 备用 · 余额 $25.0`;
  assert.equal(await h.rpc('refreshAll'), both);
  assert.equal(h.statusBar.at(-1).text, both);
  assert.equal(h.statusBar.at(-1).tooltip, 'Refresh');
  await deactivate();
  activate(h.api);
  assert.equal(await h.rpc('refreshAll'), both);
  rejectSecond = true;
  assert.equal(await h.rpc('refreshAll'), `${weeklyStatus} ｜ 备用 · 余额 查询失败`);
  const hidden = await h.rpc('configure', { ...second, profileId, showInBar: false });
  assert.equal(hidden.platforms.length, 2);
  assert.equal(h.statusBar.at(-1).text, weeklyStatus);
  await h.rpc('remove', { profileId });
  assert.equal(secrets.has(accountKey), false);
  assert.equal(secrets.get(secretSlot), demoKey);
  assert.equal(h.rpc('snapshot').platforms.length, 1);
  await deactivate();
  activate(h.api);
  assert.equal(await h.rpc('refreshAll'), weeklyStatus);
  await h.rpc('remove', { profileId: 'primary' });
  assert.equal(h.rpc('snapshot').platforms.length, 0);
});

test('deactivation during an add aborts its first request promptly and publishes nothing afterwards', async t => {
  const h = host(t);
  await h.rpc('refresh');
  const call = h.api.host.call;
  h.api.host.call = (method, params) => method === 'secrets.get' ? { value: demoKey } : call(method, params);
  const started = Promise.withResolvers();
  h.network.mock.mockImplementation(async (_url, options) => {
    started.resolve();
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted'))));
  });
  const added = h.rpc('add', { ...destination, name: '备用' });
  await started.promise;
  const [posts, updates, fetches] = [h.posts.length, h.statusBar.length, h.network.mock.callCount()];
  const outcome = await Promise.race([deactivate().then(() => 'closed'), delay(1000, 'stuck', { ref: false })]);
  assert.equal(outcome, 'closed');
  await added.catch(() => {});
  assert.deepEqual([h.posts.length, h.statusBar.length, h.network.mock.callCount()], [posts, updates, fetches]);
});

test('removing a platform succeeds once committed even if the status bar refuses the update', async t => {
  const h = host(t);
  await h.rpc('refresh');
  const call = h.api.host.call;
  let statusDown = false;
  h.api.host.call = async (method, params) => {
    if (method === 'secrets.get' && params.key !== secretSlot) return { value: null };
    if (method === 'secrets.delete') return { ok: true };
    if (method === 'statusBar.update' && statusDown) throw new Error('unavailable');
    return call(method, params);
  };
  const { profileId } = await h.rpc('add', { ...destination, name: '备用' });
  statusDown = true;
  const after = await h.rpc('remove', { profileId });
  assert.deepEqual(after.platforms.map(row => row.id), ['primary']);
  assert.deepEqual(h.data.get('balance.platforms'), ['primary']);
  assert.equal(h.data.has(`balance.${profileId}.destination`), false);
});

test('a damaged platform index keeps usable profiles instead of disabling the plugin', async t => {
  const h = host(t);
  await h.rpc('refresh');
  for (const damaged of [['primary', 'primary', 42, ''], { primary: true }, []]) {
    await deactivate();
    h.data.set('balance.platforms', damaged);
    activate(h.api);
    assert.equal((await h.rpc('refresh')).kind, 'current');
    assert.deepEqual((await h.rpc('snapshot')).platforms.map(row => row.id), ['primary']);
  }
});

test('a long platform list fits host display limits while retaining every panel row', async t => {
  const h = host(t);
  const call = h.api.host.call;
  h.api.host.call = (method, params) => method === 'secrets.get' && params.key !== secretSlot ? { value: null } : call(method, params);
  await h.rpc('refresh');
  await Promise.all(Array.from({ length: 6 }, (_, i) => h.rpc('add', { ...destination, name: `平台 ${i}` })));
  assert.equal(h.rpc('snapshot').platforms.length, 7);
  assert.ok(h.statusBar.every(row => row.text.length <= 64 && row.tooltip === 'Refresh'));
  assert.match(h.statusBar.at(-1).text, /\+\d+$/);
});
