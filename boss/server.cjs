// One program, two roles.
//   A boss: answers GET /work (a little work of its own, then a call to each boss in CALLS) and can be hurt through POST /chaos.
//   The raiders (RAIDERS_RATE set): no server, only a steady stream of calls to the first boss in CALLS.
const http = require('http');

const NAME = process.env.OTEL_SERVICE_NAME || 'boss';
const CALLS = (process.env.CALLS || '').split(',').filter(Boolean);
const PORT = 8080;
const MODES = ['slow', 'errors', 'down'];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Calls another boss. Resolves to true when it answered 2xx within a second.
function call(peer) {
  return new Promise((done) => {
    const request = http.request({ host: peer, port: PORT, path: '/work', timeout: 1000, headers: { 'x-boss': peer } }, (response) => {
      response.resume();
      response.on('end', () => done(response.statusCode < 300));
      response.on('error', () => done(false));
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', () => done(false));
    request.end();
  });
}

if (process.env.RAIDERS_RATE) {
  const every = 1000 / Number(process.env.RAIDERS_RATE);
  setInterval(() => call(CALLS[0]), every);
  console.log(`${NAME}: ${process.env.RAIDERS_RATE} calls a second to ${CALLS[0]}`);
} else {
  let chaos = { mode: 'none', until: 0 };
  const mode = () => (Date.now() < chaos.until ? chaos.mode : 'none');

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x');
    const answer = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (request.method === 'GET' && url.pathname === '/work') {
      await sleep(5 + Math.random() * 20 + (mode() === 'slow' ? 400 : 0));
      if (mode() === 'errors' && Math.random() < 0.4) return answer(500, { boss: NAME, error: 'chaos' });
      for (const peer of CALLS) {
        if (!(await call(peer))) return answer(502, { boss: NAME, error: `${peer} failed` });
      }
      return answer(200, { boss: NAME });
    }
    if (request.method === 'GET' && url.pathname === '/healthz') return answer(200, { boss: NAME, chaos: mode() });
    if (request.method === 'POST' && url.pathname === '/chaos') {
      const wanted = url.searchParams.get('mode');
      const seconds = Math.min(120, Math.max(1, Number(url.searchParams.get('seconds')) || 30));
      if (wanted === 'none') chaos = { mode: 'none', until: 0 };
      else if (MODES.includes(wanted)) chaos = { mode: wanted, until: Date.now() + seconds * 1000 };
      else return answer(400, { error: `mode is one of none, ${MODES.join(', ')}` });
      answer(200, { boss: NAME, chaos: mode(), seconds });
      if (wanted === 'down') {
        // Really gone: the port is closed, callers get "connection refused". It comes back by itself.
        server.close();
        server.closeAllConnections();
        setTimeout(() => server.listen(PORT), seconds * 1000);
      }
      return undefined;
    }
    return answer(404, { error: 'not found' });
  });
  server.listen(PORT, () => console.log(`${NAME}: listening, calls ${CALLS.join(', ') || 'nobody'}`));
}
