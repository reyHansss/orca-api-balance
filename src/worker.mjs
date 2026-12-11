import { createPlatform, platformKeys } from './platform.mjs';
import { keyForDestination, normalizeDestination } from './providers/weekly.mjs';

const INDEX = 'balance.platforms';
const MINUTE_MS = 60_000;
const POLL_MS = 10 * MINUTE_MS;
const SHUTDOWN_GRACE_MS = 1_000;
const weeklyMessages = {
  loading: 'Loading', unconfigured: 'Set up', empty: 'No seats', choose: 'Select seat',
  missing: 'Seat missing', config: 'Pending', unknown: 'Unknown', error: 'Error'
};
let stop;

function resetCountdown(ms) {
  const minutes = Math.floor(ms / MINUTE_MS);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours) return `${hours}h ${minutes % 60}m`;
  return minutes ? `${minutes}m` : '<1m';
}

function weeklyStatus({ facts, kind, tone }, now) {
  const { amount, resetUtc, remainingPercent } = facts;
  if (amount === null) return { text: weeklyMessages[kind] ?? 'Unknown', tone };
  const remaining = resetUtc === null ? null : Date.parse(resetUtc) - now;
  if (kind === 'ledger' || (remaining !== null && remaining <= 0)) {
    return { text: `${amount} Pending`, tone: tone === 'danger' ? tone : 'warning' };
  }
  const percent = remainingPercent === null ? '' : ` ${remainingPercent}%`;
  const countdown = remaining === null ? '' : ` ${resetCountdown(remaining)}`;
  return { text: `${amount}${percent}${countdown}`, tone };
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function statusText(rows) {
  let text = '';
  for (const [index, row] of rows.entries()) {
    const remaining = rows.length - index - 1;
    const reserve = remaining ? ` ｜ +${remaining}` : '';
    const suffix = row.name && row.short.startsWith(row.name) ? row.short.slice(row.name.length) : '';
    const budget = 64 - reserve.length;
    const entry = suffix && suffix.length < budget ? clip(row.name, budget - suffix.length) + suffix : clip(row.short, budget);
    const next = text ? `${text} ｜ ${entry}` : entry;
    if (next.length + reserve.length > 64) return `${text} ｜ +${remaining + 1}`;
    text = next;
  }
  return text;
}

// Profile IDs are 'primary' (legacy single-platform data) or random UUIDs. A damaged index must
// not disable the plugin: keep each usable ID once and fall back to the legacy profile.
function profileIds(stored) {
  const ids = Array.isArray(stored) ? stored.filter(id => typeof id === 'string' && id) : [];
  return ids.length ? [...new Set(ids)] : ['primary'];
}

export default function activate(orca) {
  const platforms = new Map();
  const subscriptions = [];
  let closed = false;
  let edits = Promise.resolve();
  let statusWrites = Promise.resolve();
  let lastStatus;

  function summaries() {
    return Array.from(platforms, ([id, platform]) => {
      const { destination, short, tooltip, tone } = platform.snapshot();
      return { id, name: destination?.name, showInBar: destination?.showInBar !== false, short, tooltip, tone };
    });
  }

  function status() {
    const all = Array.from(platforms.values(), platform => platform.snapshot());
    const configured = all.filter(state => state.destination);
    const visible = configured.length ? configured.filter(state => state.destination.showInBar !== false) : all.slice(0, 1);
    const now = Date.now();
    const rows = visible.map(state => {
      const name = state.destination?.name;
      if (state.facts.mode === 'account' || state.facts.mode === 'subscription') {
        return { name, short: state.short, tone: state.tone };
      }
      const { text, tone } = weeklyStatus(state, now);
      return { name, short: name ? `${name} ${text}` : text, tone };
    });
    const tone = ['danger', 'warning', 'neutral', 'success'].find(value => rows.some(row => row.tone === value));
    return { id: 'weekly', visible: rows.length > 0, tone: tone ?? 'neutral',
      text: statusText(rows), tooltip: 'Refresh' };
  }

  function updateStatus(countdownOnly = false) {
    const write = statusWrites.then(async () => {
      if (closed || (countdownOnly && !lastStatus)) return;
      const next = status();
      if (countdownOnly && Object.keys(next).every(key => next[key] === lastStatus[key])) return;
      await orca.host.call('statusBar.update', next);
      lastStatus = next;
    });
    statusWrites = write.catch(() => {});
    return write;
  }

  function register(id) {
    const platform = createPlatform(orca, id, updateStatus);
    platforms.set(id, platform);
    return platform;
  }

  function selected(id) {
    const profileId = id ?? platforms.keys().next().value;
    const platform = platforms.get(profileId);
    if (!platform) throw new Error('平台已移除，请重新选择。');
    return { profileId, platform };
  }

  function snapshot(id) {
    const { profileId, platform } = selected(id);
    return { ...platform.snapshot(), profileId, platforms: summaries().filter(row => row.name) };
  }

  const ready = orca.storage.get(INDEX).then(ids => {
    if (closed) return;
    for (const id of profileIds(ids)) register(id);
  });
  const whenReady = run => platforms.size ? run() : ready.then(run);

  async function refreshAll() {
    await ready;
    await Promise.all(Array.from(platforms.values(), platform => platform.refresh()));
    return status().text;
  }

  function edit(fn) {
    const work = edits.then(() => ready).then(() => {
      if (closed) throw new Error('插件已关闭。');
      return fn();
    });
    edits = work.catch(() => {});
    return work;
  }

  async function add(input) {
    const config = normalizeDestination(input);
    const id = crypto.randomUUID();
    const { destinationKey } = platformKeys(id);
    await orca.storage.set(destinationKey, config);
    try { await orca.storage.set(INDEX, [...platforms.keys(), id]); }
    catch (error) {
      await orca.host.call('storage.delete', { key: destinationKey });
      throw error;
    }
    // Shutdown may have closed every platform while the writes above were pending; a platform
    // registered now would query the network after deactivation.
    if (closed) throw new Error('插件已关闭。');
    const platform = register(id);
    await platform.refresh();
    return snapshot(id);
  }

  async function remove(id) {
    if (!id) throw new Error('请选择要移除的平台。');
    const { platform } = selected(id);
    const destination = platform.snapshot().destination;
    const ids = [...platforms.keys()].filter(other => other !== id);
    if (!ids.length) ids.push(crypto.randomUUID());
    const keys = platformKeys(id);
    if (destination) await orca.host.call('secrets.delete', { key: await keyForDestination(destination, id) });
    await orca.storage.set(INDEX, ids);
    // The index no longer references this profile: the removal is committed. Cleanup and
    // notifications below are best effort so the panel does not report a removal as failed.
    platforms.delete(id);
    await platform.close();
    if (!platforms.size && !closed) await register(ids[0]).refresh();
    await Promise.allSettled([keys.seatKey, keys.destinationKey].map(key => orca.host.call('storage.delete', { key })));
    await updateStatus().catch(() => {});
    await Promise.resolve().then(() => {
      if (!closed) return orca.panels.post('balance.changed', {});
    }).catch(() => {});
    return snapshot();
  }

  const handle = (method, fn) => subscriptions.push(orca.panels.handle(`balance.${method}`, fn));
  handle('snapshot', ({ profileId } = {}) => {
    return whenReady(() => snapshot(platforms.has(profileId) ? profileId : undefined));
  });
  for (const method of ['refresh', 'credentialsChanged', 'selectSeat']) {
    handle(method, (input = {}) => whenReady(async () => {
      const { platform, profileId } = selected(input.profileId);
      await platform[method](input);
      return snapshot(profileId);
    }));
  }
  handle('configure', (input = {}) => edit(async () => {
    const { platform, profileId } = selected(input.profileId);
    await platform.configure(input);
    return snapshot(profileId);
  }));
  handle('add', input => edit(() => add(input)));
  handle('remove', ({ profileId } = {}) => edit(() => remove(profileId)));
  handle('refreshAll', refreshAll);
  subscriptions.push(orca.commands.register('refresh', refreshAll));
  const poll = () => { void refreshAll().catch(() => {}); };
  const timer = setInterval(poll, POLL_MS);
  const countdownTimer = setInterval(() => updateStatus(true).catch(() => {}), MINUTE_MS);
  poll();
  stop = async () => {
    closed = true;
    clearInterval(timer);
    clearInterval(countdownTimer);
    for (const sub of subscriptions) sub.dispose();
    const closing = Array.from(platforms.values(), platform => platform.close());
    let deadline;
    try {
      // Orca allows two seconds for shutdown, including when host calls stall.
      await Promise.race([
        Promise.all([...closing, edits, statusWrites]),
        new Promise(resolve => { deadline = setTimeout(resolve, SHUTDOWN_GRACE_MS); })
      ]);
    } finally {
      clearTimeout(deadline);
    }
  };
}

export async function deactivate() {
  const shutdown = stop;
  stop = undefined;
  await shutdown?.();
}
