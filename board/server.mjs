// The board: one small server between the page and the monitoring stack.
//   GET  /api/state         every boss with its numbers, asked from Prometheus, plus the combat log
//   POST /api/chaos         {boss, mode, seconds}: passes the order on to that boss
//   POST /hook/alerts       Alertmanager reports alerts that started or ended
// No dependencies. The pure part (shape) is exported for the tests.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MODES = { slow: 'Slow', errors: 'Errors', down: 'Knock down' };
export const HURT_BELOW = 90;
// A caller's bar heals a few seconds after its helper's bar, because its calls take longer to leave the 20 second window.
// For that long a helper that was hurt a moment ago still counts as the reason.
export const MEMORY_MS = 15_000;

/** Label and value of every series of an instant query, keyed by a label. */
function byLabel(result, label) {
  const out = new Map();
  for (const row of result) {
    const value = Number(row.value[1]);
    out.set(row.metric[label], Number.isFinite(value) ? value : null);
  }
  return out;
}

/**
 * Turns the raw answers of Prometheus into the list of bosses the page draws.
 * A boss is every name that somebody called. Its numbers are what its callers measured.
 */
export function shape({ hp, calls, errors, p95, edges, alerts, chaos = {}, playable = [], lastHurt = {}, now = Date.now() }) {
  const hpOf = byLabel(hp, 'peer_service');
  const callsOf = byLabel(calls, 'peer_service');
  const errorsOf = byLabel(errors, 'peer_service');
  const p95Of = byLabel(p95, 'peer_service');
  const names = [...callsOf.keys()].sort();
  const bosses = names.map((name) => {
    const rate = callsOf.get(name) ?? 0;
    const silent = rate === 0;
    const health = silent ? null : hpOf.get(name) ?? null;
    const live = chaos[name] && chaos[name].until > now ? chaos[name] : null;
    return {
      name,
      hp: health === null ? null : Math.round(health * 10) / 10,
      silent,
      // Silence is not a wound: a boss nobody calls may be perfectly well. It gets its own verdict below.
      hurt: !silent && health !== null && health < HURT_BELOW,
      callsPerSecond: Math.round(rate * 10) / 10,
      errorPercent: silent ? null : Math.round((errorsOf.get(name) ?? 0) * 1000) / 10,
      p95Ms: silent || p95Of.get(name) == null ? null : Math.round(p95Of.get(name)),
      calls: [],
      calledBy: [],
      alerts: alerts.filter((alert) => alert.state === 'firing' && alert.labels.peer_service === name)
        .map((alert) => ({ name: alert.labels.alertname, severity: alert.labels.severity, summary: alert.annotations.summary })),
      chaos: live ? { mode: live.mode, secondsLeft: Math.ceil((live.until - now) / 1000) } : null,
      playable: playable.includes(name),
      depth: 0,
      verdict: 'fine',
      hurtBy: [],
    };
  });
  const find = new Map(bosses.map((boss) => [boss.name, boss]));
  for (const row of edges) {
    // An edge stays while its series exists, also at zero calls a second: a silent boss keeps its place and its callers' names.
    const to = find.get(row.metric.peer_service);
    if (!to) continue;
    to.calledBy.push(row.metric.service_name);
    find.get(row.metric.service_name)?.calls.push(to.name);
  }
  // How far from the entrance: a boss sits one step behind the deepest boss that calls it.
  for (let round = 0; round < bosses.length; round += 1) {
    for (const boss of bosses) {
      for (const name of boss.calls) find.get(name).depth = Math.max(find.get(name).depth, boss.depth + 1);
    }
  }
  // Who is really hurt: a hurt boss whose own helpers are all fine is a source.
  // A hurt boss with a hurt helper is, as far as these numbers can tell, a victim of that helper.
  for (const boss of bosses) {
    boss.calls.sort();
    boss.calledBy.sort();
    if (boss.silent) boss.verdict = 'silent';
    if (!boss.hurt) continue;
    boss.hurtBy = boss.calls.filter((name) => find.get(name).hurt || now - (lastHurt[name] ?? -Infinity) < MEMORY_MS);
    boss.verdict = boss.hurtBy.length ? 'victim' : 'source';
  }
  return bosses.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
}

const here = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

export function start({ port = 8080, prometheus = 'http://prometheus:9090', playable = [], grafana = '', web = path.join(here, 'web') } = {}) {
  const chaos = {};
  const lastHurt = {};
  const log = [];
  const note = (entry) => {
    log.unshift({ at: new Date().toISOString(), ...entry });
    log.length = Math.min(log.length, 60);
  };
  let cached = { at: 0, body: null };

  async function ask(route) {
    const response = await fetch(prometheus + route, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`Prometheus answered ${response.status} to ${route}`);
    return (await response.json()).data;
  }
  const query = async (expr) => (await ask('/api/v1/query?query=' + encodeURIComponent(expr))).result;

  async function state() {
    if (Date.now() - cached.at < 1000) return cached.body;
    let body;
    try {
      const [hp, calls, errors, p95, edges, alerts] = await Promise.all([
        query('boss:hp'), query('boss:calls:rate'), query('boss:errors:ratio'), query('boss:p95:ms'), query('boss:edge:rate'),
        ask('/api/v1/alerts').then((data) => data.alerts),
      ]);
      const bosses = shape({ hp, calls, errors, p95, edges, alerts, chaos, playable, lastHurt });
      for (const boss of bosses) if (boss.hurt) lastHurt[boss.name] = Date.now();
      body = { ok: true, at: new Date().toISOString(), grafana, bosses, log };
    } catch (error) {
      body = { ok: false, at: new Date().toISOString(), grafana, bosses: [], log, problem: `The board cannot reach Prometheus: ${error.message}` };
    }
    cached = { at: Date.now(), body };
    return body;
  }

  function read(request, limit = 200_000) {
    return new Promise((done, fail) => {
      let text = '';
      request.on('data', (piece) => {
        text += piece;
        if (text.length > limit) fail(new Error('too large'));
      });
      request.on('end', () => {
        try { done(JSON.parse(text || '{}')); } catch { fail(new Error('not JSON')); }
      });
      request.on('error', fail);
    });
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x');
    const json = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.method === 'GET' && url.pathname === '/api/state') return json(200, await state());

      if (request.method === 'POST' && url.pathname === '/api/chaos') {
        const { boss, mode, seconds = 30 } = await read(request);
        // Only bosses named at start can be ordered around: the name becomes a host name, so it is never taken from the page as is.
        if (!playable.includes(boss)) return json(400, { error: `chaos is possible for: ${playable.join(', ')}` });
        if (!(mode in MODES)) return json(400, { error: `mode is one of: ${Object.keys(MODES).join(', ')}` });
        const length = Math.min(120, Math.max(5, Number(seconds) || 30));
        const answer = await fetch(`http://${boss}:8080/chaos?mode=${mode}&seconds=${length}`, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => null);
        if (!answer || !answer.ok) return json(502, { error: `${boss} did not take the order (is it knocked down already?)` });
        chaos[boss] = { mode, until: Date.now() + length * 1000 };
        note({ kind: 'chaos', boss, text: `You hit ${boss} with "${MODES[mode]}" for ${length} seconds` });
        cached.at = 0;
        return json(200, { boss, mode, seconds: length });
      }

      if (request.method === 'POST' && url.pathname === '/hook/alerts') {
        const { alerts = [] } = await read(request);
        for (const alert of alerts) {
          note({ kind: alert.status === 'resolved' ? 'resolved' : 'firing', boss: alert.labels?.peer_service, alert: alert.labels?.alertname, severity: alert.labels?.severity,
            text: alert.status === 'resolved' ? `${alert.labels?.alertname} ended for ${alert.labels?.peer_service}` : `${alert.labels?.alertname}: ${alert.annotations?.summary}` });
        }
        return json(200, { taken: alerts.length });
      }

      if (request.method === 'GET') {
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const file = path.join(web, name);
        if (path.dirname(file) === web && fs.existsSync(file)) {
          response.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
          return response.end(fs.readFileSync(file));
        }
      }
      return json(404, { error: 'not found' });
    } catch (error) {
      return json(400, { error: error.message });
    }
  });
  server.listen(port);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  start({
    prometheus: process.env.PROMETHEUS || 'http://prometheus:9090',
    playable: (process.env.BOSSES || '').split(',').filter(Boolean),
    grafana: process.env.GRAFANA_URL || '',
  });
  console.log('board: listening on 8080');
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
