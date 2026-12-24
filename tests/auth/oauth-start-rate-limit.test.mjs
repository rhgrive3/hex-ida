import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createAuthHandler } from '../../js/auth/server/router.js';
import {
  consumeOAuthStartWindow,
  OAUTH_START_MAX_REQUESTS,
  OAUTH_START_WINDOW_MS,
  pruneOAuthStartWindow,
} from '../../js/auth/server/oauth-start-rate-limit.js';
import { parseJsonc, validateOAuthStartRateLimitConfig } from '../../scripts/validate-auth-config.mjs';
import { sqliteD1 } from './sqlite-d1.mjs';

const WEB = '/auth/discord/start';
const USER = '/api/auth/userscript/start';
const BASE = 'https://hex.test';
const TIMESTAMP = 1_700_000_000_000;
const CLIENT = '192.0.2.12'; // RFC 5737 documentation address.

function transactionalMemory() {
  let queue = Promise.resolve(), state = new Map(), alarm = null, rejectAlarm = false;
  return {
    transaction(callback) {
      const next = queue.then(async () => {
        const values = new Map(state);
        let schedule = alarm;
        const result = await callback({
          get: async (key) => values.get(key),
          put: async (key, value) => { values.set(key, value); },
          delete: async (key) => values.delete(key),
          setAlarm: async (value) => {
            if (rejectAlarm) throw new Error('test: unavailable alarm storage');
            schedule = value;
          },
        });
        state = values;
        alarm = schedule;
        return result;
      });
      queue = next.catch(() => {});
      return next;
    },
    get alarm() { return alarm; },
    get rows() { return state.size; },
    rejectAlarm(value) { rejectAlarm = value; },
  };
}

function request(path, ip = null) {
  const req = { headers: {} };
  if (ip !== null) req.headers['cf-connecting-ip'] = ip;
  if (path === USER) {
    req.method = 'POST';
    req.headers['content-type'] = 'application/json';
    req.body = JSON.stringify({ openerOrigin: 'https://chatgpt.com' });
  }
  return new Request(BASE + path, req);
}

function authFixture(t) {
  const db = sqliteD1();
  t.after(() => db.close());
  const env = {
    AUTH_DB: db,
    HEX_OWNER_DISCORD_ID: '111111111111111111',
    DISCORD_CLIENT_ID: '999999999999999999',
    DISCORD_CLIENT_SECRET: 'local-test-placeholder',
    DISCORD_REDIRECT_URI: BASE + '/auth/discord/callback',
  };
  const options = {
    requireDistributedOAuthStartLimit: true,
    now: () => TIMESTAMP,
    fetchRef: async () => { throw new Error('No external traffic in auth contract tests'); },
  };
  return {
    env,
    handler: createAuthHandler(options),
    secondHandler: createAuthHandler(options),
    count: () => db.sqlite.prepare('SELECT COUNT(*) AS count FROM oauth_transactions').get().count,
  };
}

test('both start routes use the same normalized shared binding and perform normal OAuth setup', async (t) => {
  const { env, handler, secondHandler, count } = authFixture(t);
  const keys = [];
  env.OAUTH_START_RATE_LIMIT = { getByName(key) { keys.push(key); return { consume: async () => null }; } };
  const first = await handler(request(WEB, CLIENT), env);
  const second = await secondHandler(request(USER, '::ffff:192.0.2.12'), env);
  assert.equal(first.status, 302);
  assert.equal(new URL(first.headers.get('location')).origin, 'https://discord.com');
  assert.equal(second.status, 200);
  assert.equal(typeof (await second.json()).transactionId, 'string');
  assert.equal(count(), 2);
  assert.equal(keys.length, 2);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.equal(keys[0], keys[1]);
});

test('quota denial, missing identity and limiter failures do not create a partial OAuth transaction', async (t) => {
  const { env, handler, count } = authFixture(t);
  for (const path of [WEB, USER]) {
    delete env.OAUTH_START_RATE_LIMIT;
    assert.equal((await handler(request(path, CLIENT), env)).status, 503);
    env.OAUTH_START_RATE_LIMIT = { getByName() { return { consume: async () => 24 }; } };
    assert.equal((await handler(request(path), env)).status, 503);
    assert.equal((await handler(request(path, 'not-an-ip'), env)).status, 503);
    const limited = await handler(request(path, CLIENT), env);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '24');
    assert.deepEqual(await limited.json(), { error: 'rate-limited' });
    env.OAUTH_START_RATE_LIMIT = { getByName() { return { consume: async () => NaN }; } };
    assert.equal((await handler(request(path, CLIENT), env)).status, 503);
    env.OAUTH_START_RATE_LIMIT = { getByName() { return { consume: async () => { throw new Error('unavailable'); } }; } };
    const unavailable = await handler(request(path, CLIENT), env);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: 'oauth-start-rate-limit-unavailable' });
    assert.equal(count(), 0);
  }
});

test('shared store admits exactly one window quota and prunes without erasing a newer window', async () => {
  const store = transactionalMemory();
  let now = TIMESTAMP;
  const clock = () => now;
  const source = Array.from({ length: OAUTH_START_MAX_REQUESTS + 1 }, () => consumeOAuthStartWindow(store, clock));
  const responses = await Promise.all(source);
  assert.equal(responses.filter((result) => result === null).length, OAUTH_START_MAX_REQUESTS);
  assert.equal(responses.at(-1), OAUTH_START_WINDOW_MS / 1000);
  assert.equal(store.rows, 1);
  assert.equal(store.alarm, TIMESTAMP + OAUTH_START_WINDOW_MS);
  now += OAUTH_START_WINDOW_MS;
  assert.equal(await consumeOAuthStartWindow(store, clock), null);
  await pruneOAuthStartWindow(store, clock);
  assert.equal(store.rows, 1);
  assert.equal(store.alarm, now + OAUTH_START_WINDOW_MS);
  now += OAUTH_START_WINDOW_MS;
  await pruneOAuthStartWindow(store, clock);
  assert.equal(store.rows, 0);
  store.rejectAlarm(true);
  await assert.rejects(consumeOAuthStartWindow(store, clock), /unavailable alarm storage/);
  assert.equal(store.rows, 0, 'starting a window and scheduling cleanup must commit together');
});

test('canonical deployment validates a single local SQLite class binding', async () => {
  const config = parseJsonc(await readFile(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(validateOAuthStartRateLimitConfig(config), true);
  const binding = config.durable_objects.bindings.find((item) => item.name === 'OAUTH_START_RATE_LIMIT');
  const other = JSON.parse(JSON.stringify(config));
  other.durable_objects.bindings.push(binding);
  assert.throws(() => validateOAuthStartRateLimitConfig(other), /exactly one same-Worker/);
  const missing = JSON.parse(JSON.stringify(config));
  delete missing.exports.OAuthStartRateLimit;
  assert.throws(() => validateOAuthStartRateLimitConfig(missing), /SQLite binding/);
  const external = JSON.parse(JSON.stringify(config));
  external.durable_objects.bindings.find((item) => item.name === 'OAUTH_START_RATE_LIMIT').script_name = 'other-worker';
  assert.throws(() => validateOAuthStartRateLimitConfig(external), /same-Worker/);
});

test('#10174: a legacy namespace uses the same distributed quota under idFromName/get', async t => {
  const { env, handler, count } = authFixture(t);
  const id = {};
  let key;
  env.OAUTH_START_RATE_LIMIT = {
    idFromName(name) { key = name; return id; },
    get(value) { assert.equal(value, id); return { consume: async () => 7 }; },
  };
  const denied = await handler(request(WEB, CLIENT), env);
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '7');
  assert.match(key, /^[a-f0-9]{64}$/);
  env.OAUTH_START_RATE_LIMIT.getByName = () => { throw Error('unavailable'); };
  assert.equal((await handler(request(USER, CLIENT), env)).status, 503);
  assert.equal(count(), 0);
});
