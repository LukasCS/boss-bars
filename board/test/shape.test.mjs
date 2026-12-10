import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { shape, start } from '../server.mjs';

const row = (labels, value) => ({ metric: labels, value: [0, String(value)] });
const of = (values) => Object.entries(values).map(([name, value]) => row({ peer_service: name }, value));
const EDGES = [['raiders', 'gate'], ['gate', 'forge'], ['gate', 'vault'], ['forge', 'oracle']].map(([from, to]) => row({ service_name: from, peer_service: to }, 20));
const raid = (hp, extra = {}) => shape({
  hp: of(hp), calls: of({ gate: 20, forge: 20, vault: 20, oracle: 20, ...extra.calls }), errors: of(extra.errors ?? {}), p95: of(extra.p95 ?? {}),
  edges: EDGES, alerts: extra.alerts ?? [], chaos: extra.chaos ?? {}, playable: ['gate', 'forge', 'vault', 'oracle'], now: 1000,
});
const named = (bosses) => Object.fromEntries(bosses.map((boss) => [boss.name, boss]));

test('a boss is every name that somebody called, ordered from the entrance inwards', () => {
  const bosses = raid({ gate: 100, forge: 100, vault: 100, oracle: 100 });
  assert.deepEqual(bosses.map((boss) => boss.name), ['gate', 'forge', 'vault', 'oracle']);
  assert.deepEqual(bosses.map((boss) => boss.depth), [0, 1, 1, 2]);
  const { gate, oracle } = named(bosses);
  assert.deepEqual(gate.calls, ['forge', 'vault']);
  assert.deepEqual(gate.calledBy, ['raiders']); // the raiders call, but nobody calls them: they are not a boss
  assert.deepEqual(oracle.calledBy, ['forge']);
  assert.ok(bosses.every((boss) => boss.verdict === 'fine' && !boss.hurt));
});

test('a hurt boss whose helpers are fine is the source; those who call it are victims', () => {
  const { gate, forge, vault, oracle } = named(raid({ gate: 30, forge: 28, vault: 100, oracle: 25 }));
  assert.equal(oracle.verdict, 'source');
  assert.equal(forge.verdict, 'victim');
  assert.deepEqual(forge.hurtBy, ['oracle']);
  assert.equal(gate.verdict, 'victim');
  assert.deepEqual(gate.hurtBy, ['forge']);
  assert.equal(vault.verdict, 'fine');
});

test('two sources at once are both named', () => {
  const { gate, forge, vault } = named(raid({ gate: 40, forge: 60, vault: 70, oracle: 100 }));
  assert.equal(forge.verdict, 'source');
  assert.equal(vault.verdict, 'source');
  assert.deepEqual(gate.hurtBy, ['forge', 'vault']);
});

test('a helper that healed a moment ago is still the reason; after 15 seconds it is not', () => {
  const hp = { gate: 88, forge: 100, vault: 100, oracle: 100 };
  const base = { calls: of({ gate: 20, forge: 20, vault: 20, oracle: 20 }), errors: [], p95: [], edges: EDGES, alerts: [], hp: of(hp) };
  const soon = named(shape({ ...base, lastHurt: { forge: 95_000 }, now: 100_000 }));
  assert.equal(soon.gate.verdict, 'victim');
  assert.deepEqual(soon.gate.hurtBy, ['forge']);
  const later = named(shape({ ...base, lastHurt: { forge: 80_000 }, now: 100_000 }));
  assert.equal(later.gate.verdict, 'source');
});

test('89.9 is hurt and 90 is not', () => {
  const { forge, vault } = named(raid({ gate: 100, forge: 89.9, vault: 90, oracle: 100 }));
  assert.equal(forge.hurt, true);
  assert.equal(vault.hurt, false);
});

test('a boss nobody calls any more is silent: no health, not hurt, and nobody is its victim', () => {
  const { oracle, forge } = named(raid({ gate: 100, forge: 100, vault: 100 }, { calls: { oracle: 0 } }));
  assert.equal(oracle.silent, true);
  assert.equal(oracle.hp, null);
  assert.equal(oracle.errorPercent, null);
  assert.equal(oracle.hurt, false);
  assert.equal(oracle.verdict, 'silent');
  assert.equal(forge.verdict, 'fine'); // forge itself answers well; that it stopped calling oracle is not its wound
  // The real case: oracle is down, forge fails, gate gives up before it reaches vault. Vault is silent, not guilty.
  const raidNow = named(raid({ gate: 0, forge: 0, oracle: 0 }, { calls: { vault: 0 } }));
  assert.equal(raidNow.vault.verdict, 'silent');
  assert.equal(raidNow.oracle.verdict, 'source');
  assert.deepEqual(raidNow.gate.hurtBy, ['forge']);
});

test('numbers are rounded for people; a missing percentile is not a zero', () => {
  const { gate, vault } = named(raid({ gate: 99.94, vault: 100, forge: 100, oracle: 100 }, { errors: { gate: 0.1234 }, p95: { gate: 96.6, vault: 'NaN' } }));
  assert.equal(gate.hp, 99.9);
  assert.equal(gate.errorPercent, 12.3);
  assert.equal(gate.p95Ms, 97);
  assert.equal(vault.p95Ms, null);
  assert.equal(vault.errorPercent, 0);
});

test('only firing alerts of that boss are listed; chaos shows the seconds left and then ends', () => {
  const alerts = [
    { state: 'firing', labels: { alertname: 'BossDying', severity: 'critical', peer_service: 'vault' }, annotations: { summary: 'vault is dying' } },
    { state: 'pending', labels: { alertname: 'BossHurt', severity: 'warning', peer_service: 'vault' }, annotations: { summary: 'x' } },
    { state: 'firing', labels: { alertname: 'BossHurt', severity: 'warning', peer_service: 'gate' }, annotations: { summary: 'y' } },
  ];
  const { vault, forge } = named(raid({ gate: 80, forge: 100, vault: 20, oracle: 100 }, { alerts, chaos: { vault: { mode: 'errors', until: 13_400 }, forge: { mode: 'slow', until: 900 } } }));
  assert.deepEqual(vault.alerts, [{ name: 'BossDying', severity: 'critical', summary: 'vault is dying' }]);
  assert.deepEqual(vault.chaos, { mode: 'errors', secondsLeft: 13 });
  assert.equal(forge.chaos, null);
});

test('the board refuses a hit on anything that is not one of its bosses, and says so when Prometheus is away', async () => {
  const server = start({ port: 0, prometheus: 'http://127.0.0.1:9', playable: ['vault'] });
  await new Promise((done) => server.once('listening', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(base + '/api/chaos', { method: 'POST', body: JSON.stringify(body) });
  try {
    assert.equal((await post({ boss: 'prometheus', mode: 'down' })).status, 400);
    assert.equal((await post({ boss: 'vault', mode: 'explode' })).status, 400);
    assert.equal((await post({ boss: 'vault', mode: 'down' })).status, 502); // a real boss name, but no boss is running here
    assert.equal((await fetch(base + '/api/chaos', { method: 'POST', body: 'not json' })).status, 400);
    const state = await (await fetch(base + '/api/state')).json();
    assert.equal(state.ok, false);
    assert.match(state.problem, /cannot reach Prometheus/);
    assert.equal((await fetch(base + '/../server.mjs')).status, 404);
    // An alert that Alertmanager reports lands in the log.
    const hook = await fetch(base + '/hook/alerts', { method: 'POST', body: JSON.stringify({ alerts: [{ status: 'firing', labels: { alertname: 'BossDying', peer_service: 'vault', severity: 'critical' }, annotations: { summary: 'vault is dying: 3 of 100 health' } }] }) });
    assert.deepEqual(await hook.json(), { taken: 1 });
    const after = await new Promise((done) => setTimeout(async () => done(await (await fetch(base + '/api/state')).json()), 1100));
    assert.equal(after.log[0].text, 'BossDying: vault is dying: 3 of 100 health');
  } finally {
    server.close();
    http.globalAgent.destroy();
  }
});
