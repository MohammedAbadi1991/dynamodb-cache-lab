// The lab's function. It holds two DynamoDB clients on the same table:
//   direct - a plain client: every request goes to DynamoDB
//   cached - the same client after install(): requests go to the Valkey cache, which calls DynamoDB
// "truth" below always means a strongly consistent read with the direct client.
import net from 'node:net';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand, DeleteItemCommand, QueryCommand, BatchWriteItemCommand, TransactWriteItemsCommand } from '@aws-sdk/client-dynamodb';
import { install } from '@aws-sdk/aws-elasticache-integration-client';

const TABLE = process.env.TABLE, REGION = process.env.AWS_REGION;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (x, d = 2) => (x == null || Number.isNaN(x) ? null : Number(x.toFixed(d)));
const uid = () => randomBytes(6).toString('hex');
let cold = true;

// ---- a switch that cuts the connection to the cache (used by "outage" only) ----------------------
// While cut, open sockets to port 6379 are destroyed and new ones go to an address that never answers.
const realConnect = net.connect; const cacheSockets = new Set(); let cut = false;
net.connect = function connect(...a) {
  const o = a[0];
  if (o && typeof o === 'object' && Number(o.port) === 6379) {
    const s = realConnect.call(net, cut ? { ...o, host: '10.255.255.1' } : o, ...a.slice(1));
    cacheSockets.add(s); s.once('close', () => cacheSockets.delete(s)); return s;
  }
  return realConnect.apply(net, a);
};
syncBuiltinESMExports();
const setCut = (v) => { cut = v; if (v) for (const s of cacheSockets) s.destroy(); };

// ---- clients -------------------------------------------------------------------------------------
const direct = new DynamoDBClient({ region: REGION, maxAttempts: 3 });
const directOnce = new DynamoDBClient({ region: REGION, maxAttempts: 1 });
const clients = new Map();
async function connect({ policy = {}, maxAttempts = 3, ...conf } = {}) {
  const c = new DynamoDBClient({ region: REGION, maxAttempts });
  await install({ client: c, endpoint: process.env.CACHE_ENDPOINT, cacheName: process.env.CACHE_NAME,
    clientConfiguration: { ...conf, cachePolicyOverrides: { cached_tables: [TABLE], ...policy } } });
  return c;
}
async function getCached(cfg = {}) {
  const k = JSON.stringify(cfg);
  if (!clients.has(k)) clients.set(k, await connect(cfg));
  return clients.get(k);
}

// ---- requests ------------------------------------------------------------------------------------
const K = (pk, sk = '0') => ({ pk: { S: String(pk) }, sk: { S: String(sk) } });
const item = (pk, sk, v, bytes = 0) => ({ ...K(pk, sk), v: { S: String(v) }, ...(bytes ? { pad: { S: 'x'.repeat(bytes) } } : {}) });
const put = (c, pk, v, { sk = '0', bytes = 0 } = {}) => c.send(new PutItemCommand({ TableName: TABLE, Item: item(pk, sk, v, bytes) }));
const get = async (c, pk, { sk = '0', strong = false, projection = false } = {}) =>
  (await c.send(new GetItemCommand({ TableName: TABLE, Key: K(pk, sk), ...(strong ? { ConsistentRead: true } : {}),
    ...(projection ? { ProjectionExpression: '#v', ExpressionAttributeNames: { '#v': 'v' } } : {}) }))).Item?.v?.S ?? null;
const query = async (c, pk, strong = false) => {
  const r = await c.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': { S: String(pk) } }, ...(strong ? { ConsistentRead: true } : {}) }));
  return r.Items.map((i) => i.v.S).join(',') || null;
};
const update = (c, pk, v, ReturnValues) => c.send(new UpdateItemCommand({ TableName: TABLE, Key: K(pk), UpdateExpression: 'SET #v = :v', ExpressionAttributeNames: { '#v': 'v' }, ExpressionAttributeValues: { ':v': { S: String(v) } }, ...(ReturnValues ? { ReturnValues } : {}) }));
const timed = async (f) => { const t = performance.now(); const value = await f(); return { ms: performance.now() - t, value }; };
const stats = (a) => {
  if (!a.length) return { n: 0 };
  const s = [...a].sort((x, y) => x - y), q = (p) => round(s[Math.min(s.length - 1, Math.floor(p * s.length))]);
  return { n: s.length, p50: q(0.5), p90: q(0.9), p99: q(0.99), min: round(s[0]), max: round(s[s.length - 1]) };
};
const pool = async (n, conc, f) => { let i = 0; const out = Array(n); await Promise.all(Array.from({ length: conc }, async () => { while (i < n) { const k = i++; out[k] = await f(k); } })); return out; };

// ---- actions -------------------------------------------------------------------------------------
// How long install() takes, in a new execution environment (cold) and again in the same one.
async function connectTime({ again = 5, timeoutMs = 5000 }) {
  const wasCold = cold; const one = async () => { const t = performance.now(); try { const c = await connect({ connectionTimeout: timeoutMs }); const ms = round(performance.now() - t); c.destroy(); return { ms }; } catch (e) { return { ms: round(performance.now() - t), error: e.name }; } };
  const first = await one(); const rest = []; for (let i = 0; i < again; i++) rest.push(await one());
  return { wasCold, first, rest };
}

// Each sample uses a new item, so the first cached read is a real miss on an item that exists.
async function latency({ samples = 500, bytes = 1000 }) {
  const c = await getCached({}); const t = { miss: [], hit: [], direct: [], directStrong: [], cachedStrong: [] };
  await get(c, 'warm'); await get(direct, 'warm');
  for (let i = 0; i < samples; i++) {
    const pk = `lat-${uid()}`; await put(direct, pk, 'v1', { bytes });
    const m = await timed(() => get(c, pk)); if (m.value !== 'v1') { i--; continue; } t.miss.push(m.ms);
    const kinds = [['hit', () => get(c, pk)], ['direct', () => get(direct, pk)], ['directStrong', () => get(direct, pk, { strong: true })]].sort(() => Math.random() - 0.5);
    for (const [k, f] of kinds) t[k].push((await timed(f)).ms);
    t.cachedStrong.push((await timed(() => get(c, pk, { strong: true }))).ms);
  }
  return { samples, bytes, ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, stats(v)])) };
}
// How long opening a TCP connection to each of the cache's addresses takes.
async function network({ n = 50 }) {
  const [host, port] = process.env.CACHE_ENDPOINT.split(':'); const out = [];
  const addresses = (await dns.lookup(host, { all: true, family: 4 })).map((a) => a.address);
  for (const address of addresses) {
    const ms = []; for (let i = 0; i < n; i++) ms.push((await timed(() => new Promise((ok, no) => { const s = realConnect.call(net, { host: address, port: Number(port) }, () => { s.destroy(); ok(); }); s.once('error', no); }))).ms);
    out.push(stats(ms));
  }
  return { addresses: addresses.length, tcpConnectMs: out };
}
async function queryLatency({ samples = 100, items = 50, bytes = 1000 }) {
  const c = await getCached({}); const t = { miss: [], hit: [], direct: [] };
  for (let i = 0; i < samples; i++) {
    const pk = `ql-${uid()}`;
    for (let j = 0; j < items; j += 25) await direct.send(new BatchWriteItemCommand({ RequestItems: { [TABLE]: Array.from({ length: Math.min(25, items - j) }, (_, k) => ({ PutRequest: { Item: item(pk, String(j + k).padStart(4, '0'), 'v1', bytes) } })) } }));
    t.miss.push((await timed(() => query(c, pk))).ms);
    for (const k of Math.random() < 0.5 ? ['hit', 'direct'] : ['direct', 'hit']) t[k].push((await timed(() => query(k === 'hit' ? c : direct, pk))).ms);
  }
  return { samples, items, bytes, ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, stats(v)])) };
}

// After each kind of write, what do cached reads return straight away? All reads are primed first.
const WRITES = {
  'PutItem, plain client': (c, pk) => put(direct, pk, 'v2'),
  'PutItem through the cache': (c, pk) => put(c, pk, 'v2'),
  'UpdateItem through the cache': (c, pk) => update(c, pk, 'v2'),
  'UpdateItem ALL_NEW through the cache': (c, pk) => update(c, pk, 'v2', 'ALL_NEW'),
  'DeleteItem through the cache': (c, pk) => c.send(new DeleteItemCommand({ TableName: TABLE, Key: K(pk) })),
  'BatchWriteItem through the cache': (c, pk) => c.send(new BatchWriteItemCommand({ RequestItems: { [TABLE]: [{ PutRequest: { Item: item(pk, '0', 'v2') } }] } })),
  'TransactWriteItems Put through the cache': (c, pk) => c.send(new TransactWriteItemsCommand({ TransactItems: [{ Put: { TableName: TABLE, Item: item(pk, '0', 'v2') } }] })),
  'TransactWriteItems Update through the cache': (c, pk) => c.send(new TransactWriteItemsCommand({ TransactItems: [{ Update: { TableName: TABLE, Key: K(pk), UpdateExpression: 'SET #v = :v', ExpressionAttributeNames: { '#v': 'v' }, ExpressionAttributeValues: { ':v': { S: 'v2' } } } }] })),
};
async function matrix({ rounds = 20 }) {
  const c = await getCached({}); const out = {};
  for (const [name, write] of Object.entries(WRITES)) {
    const n = { rounds, primed: 0, getFresh: 0, projectionFresh: 0, queryFresh: 0, writeErrors: {} };
    for (let i = 0; i < rounds; i++) {
      const pk = `mx-${uid()}`; await put(direct, pk, 'v1');
      const prime = [await get(c, pk, { strong: true }), await get(c, pk, { projection: true }), await query(c, pk)];
      if (prime.every((v) => v === 'v1')) n.primed++;
      try { await write(c, pk); } catch (e) { n.writeErrors[e.name] = (n.writeErrors[e.name] || 0) + 1; continue; }
      const truth = await get(direct, pk, { strong: true });
      if ((await get(c, pk)) === truth) n.getFresh++;
      if ((await get(c, pk, { projection: true })) === truth) n.projectionFresh++;
      if ((await query(c, pk)) === truth) n.queryFresh++;
    }
    out[name] = n;
  }
  return out;
}

// How long a stale entry lives. Polls every 250 ms; reading does not extend the entry's life.
async function ttl({ item_ttl = 30, negative_ttl = 15, query_ttl = 20 }) {
  const c = await getCached({ policy: { item_ttl, item_negative_ttl: negative_ttl, query_ttl } });
  const until = async (read, want, maxSec) => { const t = performance.now(); let polls = 0; while (performance.now() - t < maxSec * 1000) { polls++; if ((await read()) === want) return { sec: round((performance.now() - t) / 1000, 1), polls }; await sleep(250); } return { sec: null, polls }; };
  const one = async (prepare, read, want, max) => { const pk = `ttl-${uid()}`; await prepare(pk); await read(pk); await put(direct, pk, want); return until(() => read(pk), want, max); };
  const [i, n, q] = await Promise.all([
    one((pk) => put(direct, pk, 'v1'), (pk) => get(c, pk), 'v2', item_ttl + 15),
    one(async () => {}, (pk) => get(c, pk), 'v2', negative_ttl + 15),
    one((pk) => put(direct, pk, 'v1'), (pk) => query(c, pk), 'v2', query_ttl + 15)]);
  return { item: { ttl: item_ttl, staleSec: i.sec, polls: i.polls }, negative: { ttl: negative_ttl, staleSec: n.sec, polls: n.polls }, query: { ttl: query_ttl, staleSec: q.sec, polls: q.polls } };
}

// Two requests for the same key at the same time, both through the cache. Afterwards, does the cache
// agree with DynamoDB? Disagreements are read again after 3 s to show they stay.
const putIfUnchanged = (c, pk, v) => c.send(new PutItemCommand({ TableName: TABLE, Item: item(pk, '0', v), ConditionExpression: '#v = :old', ExpressionAttributeNames: { '#v': 'v' }, ExpressionAttributeValues: { ':old': { S: 'v1' } } }));
const WRITERS = {
  'two-puts': (c, pk, v) => put(c, pk, v),
  'two-updates': (c, pk, v) => update(c, pk, v, 'ALL_NEW'),
  'two-updates-default': (c, pk, v) => update(c, pk, v),
  'two-puts-then-strong-read': (c, pk, v) => put(c, pk, v).then(() => get(c, pk, { strong: true })),
  'two-conditional-puts': (c, pk, v) => putIfUnchanged(c, pk, v).catch((e) => { if (e.name !== 'ConditionalCheckFailedException') throw e; }),
};
async function race({ kind = 'read-write', rounds = 1000, concurrency = 10, behavior = 'UPDATE_CACHED', spreadMs = 4, separateClients = false }) {
  const c = await getCached({ policy: { item_write_behavior: behavior } });
  // with separateClients, writer B has its own client and its own connection to the cache
  const other = separateClients ? await getCached({ policy: { item_write_behavior: behavior }, cacheRequestTimeout: 4999 }) : c; const jitter = () => sleep(Math.random() * spreadMs);
  const rows = await pool(rounds, concurrency, async () => {
    const pk = `rc-${uid()}`; await put(direct, pk, 'v1');
    if (kind !== 'read-write') await get(c, pk, { strong: true });
    const r = await Promise.allSettled(kind === 'read-write' ? [jitter().then(() => get(c, pk)), jitter().then(() => put(c, pk, 'v2'))]
      : kind === 'one-update' ? [update(c, pk, 'v2')]     // no race at all: one write, then one read
        : ['A', 'B'].map((v) => jitter().then(() => WRITERS[kind](v === 'A' ? c : other, pk, v))));
    const errors = r.filter((x) => x.status === 'rejected').length;
    const truth = await get(direct, pk, { strong: true }), seen = await get(c, pk);
    if (seen === truth) return { errors };
    await sleep(3000); return { errors, wrong: true, still: (await get(c, pk)) !== truth };
  });
  return { kind, behavior, separateClients, rounds, concurrency, spreadMs, errors: rows.reduce((a, r) => a + r.errors, 0), wrong: rows.filter((r) => r.wrong).length, stillWrongAfter3s: rows.filter((r) => r.still).length };
}

// Make wrong entries with two PutItem calls, then read each one every 250 ms until the cache is right again.
async function raceUntilRight({ item_ttl = 30, want = 20, maxRounds = 1000 }) {
  const c = await getCached({ policy: { item_ttl } }); const lasted = []; let rounds = 0; const waits = [];
  while (waits.length < want && rounds < maxRounds) {
    rounds++; const pk = `ru-${uid()}`; await put(direct, pk, 'v1'); await get(c, pk, { strong: true });
    await Promise.all([put(c, pk, 'A'), put(c, pk, 'B')]); const t = performance.now(), truth = await get(direct, pk, { strong: true });
    if ((await get(c, pk)) === truth) continue;
    waits.push((async () => { while (performance.now() - t < (item_ttl + 20) * 1000) { await sleep(250); if ((await get(c, pk)) === truth) return lasted.push(round((performance.now() - t) / 1000, 1)); } lasted.push(null); })());
  }
  await Promise.all(waits); return { item_ttl, rounds, wrong: waits.length, wrongForSec: lasted };
}

// Closed-loop reads of `keys` items for `seconds`, or until `count` reads are done. No SDK retries.
async function load({ mode = 'cached', bytes = 1000, keys = 1, concurrency = 50, seconds = 20, count = Infinity, startAt = 0, prefix = 'load' }) {
  const c = mode === 'cached' ? await getCached({ maxAttempts: 1 }) : directOnce;
  const pks = Array.from({ length: keys }, (_, i) => `${prefix}-${bytes}-${i}`);
  for (const pk of pks) await get(c, pk);
  if (startAt > Date.now()) await sleep(startAt - Date.now());
  const ms = [], errors = {}; let ok = 0, sent = 0; const cpu0 = process.cpuUsage(), t0 = performance.now(), end = t0 + seconds * 1000;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < end && sent < count) { sent++; const t = performance.now(); try { await get(c, pks[Math.floor(Math.random() * keys)]); ok++; ms.push(performance.now() - t); } catch (e) { errors[e.name] = (errors[e.name] || 0) + 1; } }
  }));
  const wall = (performance.now() - t0) / 1000, u = process.cpuUsage(cpu0);
  return { mode, bytes, keys, concurrency, seconds: round(wall), sent, ok, okPerSec: round(ok / wall, 1), errors, ms: stats(ms), cpuShare: round((u.user + u.system) / 1e6 / wall) };
}
async function seedLoad({ bytes = 1000, keys = 1, prefix = 'load' }) { await pool(keys, 20, (i) => put(direct, `${prefix}-${bytes}-${i}`, 'v1', { bytes })); return { keys, bytes }; }

// Cut the connection for a while and record every read. During the cut one item is written, which the
// client sends straight to DynamoDB; afterwards, what does the cache say about it?
async function outage({ beforeSec = 5, cutSec = 20, afterSec = 15, connectionTimeout = 5000, fallbackDuration, everyMs = 200 }) {
  const c = await connect({ connectionTimeout, ...(fallbackDuration == null ? {} : { fallbackDuration }) });
  const pk = `out-${uid()}`; await put(direct, pk, 'v1'); await get(c, pk);
  const t0 = performance.now(), at = () => (performance.now() - t0) / 1000, reads = []; let write = null;
  setTimeout(() => setCut(true), beforeSec * 1000); setTimeout(() => setCut(false), (beforeSec + cutSec) * 1000);
  setTimeout(async () => { const w = await timed(() => put(c, pk, 'v2').then(() => 'ok', (e) => e.name)); write = { startedSec: round(beforeSec + cutSec * 0.7, 1), ms: round(w.ms), result: w.value }; }, (beforeSec + cutSec * 0.7) * 1000);
  const jobs = [];
  while (at() < beforeSec + cutSec + afterSec) { const s = at(); jobs.push(timed(() => get(c, pk).catch((e) => `error:${e.name}`)).then((r) => reads.push({ s, ...r }))); await sleep(everyMs); }
  await Promise.all(jobs); setCut(false);
  const part = (from, to) => { const x = reads.filter((r) => r.s >= from && r.s < to); return { reads: x.length, errors: x.filter((r) => String(r.value).startsWith('error')).length, ms: stats(x.map((r) => r.ms)) }; };
  const end = beforeSec + cutSec, last = reads.sort((a, b) => a.s - b.s).at(-1);
  const out = { connectionTimeout, fallbackDuration: fallbackDuration ?? 'no limit (default)', cutSec, before: part(0, beforeSec), firstSecondsOfCut: part(beforeSec, beforeSec + connectionTimeout / 1000), restOfCut: part(beforeSec + connectionTimeout / 1000, end), after: part(end + 2, 1e9),
    errorNames: [...new Set(reads.map((r) => r.value).filter((v) => String(v).startsWith('error')))], writeDuringCut: write, cachedValueAtEnd: last.value, truthAtEnd: await get(direct, pk, { strong: true }) };
  c.destroy(); return out;
}

const actions = { connectTime, network, latency, queryLatency, matrix, ttl, race, raceUntilRight, load, seedLoad, outage };
export async function handler(ev) {
  if (!actions[ev.action]) throw new Error(`unknown action ${ev.action}`);
  const out = await actions[ev.action](ev); cold = false;
  return { action: ev.action, at: new Date().toISOString(), ...out };
}
