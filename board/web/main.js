// The page. It draws one state: from the board (live, asked every 2 seconds) or from a recording of a real run.
const MODES = { slow: 'Slow', errors: 'Errors', down: 'Knock down' };
const MODE_HELP = { slow: 'answers 400 ms later', errors: '4 of 10 answers fail', down: 'closes its port' };
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) node.append(child);
  return node;
};
let live = false;

function condition(boss) {
  if (boss.silent) return { key: 'silent', label: 'Silent', sign: '?' };
  if (boss.hp < 50) return { key: 'dying', label: 'Dying', sign: '!!' };
  if (boss.hp < 90) return { key: 'hurt', label: 'Hurt', sign: '!' };
  return { key: 'fine', label: 'Fine', sign: '✓' };
}

function verdict(boss) {
  if (boss.verdict === 'source') return 'The trouble starts here: everything it calls is fine.';
  if (boss.verdict === 'silent') return `Nobody is calling it right now. That says nothing about its own state: look at ${boss.calledBy.join(' and ') || 'its callers'}.`;
  if (boss.verdict === 'victim') return `Hurt by ${boss.hurtBy.join(' and ')}: it calls ${boss.hurtBy.length > 1 ? 'them' : 'it'}.`;
  return '';
}

async function hit(boss, mode, button) {
  button.setAttribute('aria-disabled', 'true'); // not disabled: a disabled button would drop the keyboard focus
  const answer = await fetch('api/chaos', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ boss, mode, seconds: 25 }) }).catch(() => null);
  if (!answer || !answer.ok) {
    const said = answer ? (await answer.json()).error : 'the board did not answer';
    $('problem').textContent = `That hit did not land: ${said}`;
    $('problem').hidden = false;
  }
  tick();
}

// Cards are made once per boss and then updated in place, so a button keeps the focus while the numbers change.
const cards = new Map();

function card(boss) {
  const refs = {};
  const node = el('li', { className: 'boss' },
    el('div', { className: 'top' },
      el('h3', {}, boss.name),
      refs.state = el('p', { className: 'state' })),
    refs.meter = el('div', { className: 'meter', role: 'meter' }, refs.fill = el('div', { className: 'fill' })),
    refs.hp = el('p', { className: 'hp' }),
    refs.verdict = el('p', { className: 'verdict' }),
    el('dl', { className: 'numbers' },
      el('div', {}, el('dt', {}, 'Calls a second'), refs.calls = el('dd')),
      el('div', {}, el('dt', {}, 'Errors'), refs.errors = el('dd')),
      el('div', {}, el('dt', {}, '95 % within'), refs.p95 = el('dd'))),
    refs.links = el('p', { className: 'links soft' }),
    refs.alerts = el('ul', { className: 'alerts' }),
    refs.chaos = el('div', { className: 'chaos', role: 'group' }),
    refs.note = el('p', { className: 'soft chaos-note' }));
  refs.meter.setAttribute('aria-valuemin', '0');
  refs.meter.setAttribute('aria-valuemax', '100');
  refs.meter.setAttribute('aria-label', `${boss.name} health`);
  refs.chaos.setAttribute('aria-label', `Hit ${boss.name}`);
  refs.buttons = Object.keys(MODES).map((mode) => {
    const button = el('button', { type: 'button', textContent: MODES[mode], title: `${boss.name} ${MODE_HELP[mode]} for 25 seconds` });
    button.dataset.mode = mode;
    button.addEventListener('click', () => hit(boss.name, mode, button));
    refs.chaos.append(button);
    return button;
  });
  node.dataset.boss = boss.name;
  return { node, refs };
}

function draw(state) {
  $('problem').hidden = state.ok;
  if (!state.ok) $('problem').textContent = state.problem;
  const list = $('bosses');
  const seen = new Set();
  state.bosses.forEach((boss, index) => {
    seen.add(boss.name);
    if (!cards.has(boss.name)) cards.set(boss.name, card(boss));
    const { node, refs } = cards.get(boss.name);
    if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null);
    const now = condition(boss);
    node.dataset.state = now.key;
    node.dataset.hp = boss.hp ?? '';
    node.dataset.verdict = boss.verdict;
    refs.state.textContent = `${now.sign} ${now.label}`;
    refs.fill.style.width = `${boss.hp ?? 0}%`;
    refs.meter.setAttribute('aria-valuenow', String(boss.hp ?? 0));
    refs.meter.setAttribute('aria-valuetext', boss.silent ? 'nobody is calling it' : `${Math.round(boss.hp)} of 100, ${now.label}`);
    refs.hp.textContent = boss.silent ? 'No health to show: no calls' : `${Math.round(boss.hp)} of 100 health`;
    refs.verdict.textContent = verdict(boss);
    refs.calls.textContent = boss.callsPerSecond.toFixed(1);
    refs.errors.textContent = boss.errorPercent === null ? 'no calls' : `${boss.errorPercent.toFixed(1)} %`;
    refs.p95.textContent = boss.p95Ms === null ? 'no calls' : `${boss.p95Ms} ms`;
    refs.links.textContent = [boss.calledBy.length ? `Called by ${boss.calledBy.join(', ')}.` : '', boss.calls.length ? `Calls ${boss.calls.join(', ')}.` : 'Calls nobody.'].join(' ').trim();
    refs.alerts.replaceChildren(...boss.alerts.map((alert) => el('li', { className: alert.severity, textContent: `${alert.severity === 'critical' ? '!!' : '!'} ${alert.name}` })));
    const usable = live && boss.playable && !boss.chaos;
    for (const button of refs.buttons) {
      // aria-disabled, not disabled: a button that is being pressed must not lose the focus when the next state arrives.
      button.setAttribute('aria-disabled', String(!usable));
      button.disabled = false;
      button.classList.toggle('on', boss.chaos?.mode === button.dataset.mode);
    }
    refs.chaos.hidden = !boss.playable;
    refs.note.textContent = boss.chaos ? `${MODES[boss.chaos.mode]}: ${boss.chaos.secondsLeft} s left` : !live && boss.playable ? 'Hits work on the live board only.' : '';
  });
  for (const [name, { node }] of cards) {
    if (!seen.has(name)) { node.remove(); cards.delete(name); }
  }
  const time = (at) => new Date(at).toISOString().slice(11, 19);
  $('log').replaceChildren(...state.log.slice(0, 14).map((entry) => el('li', { className: entry.kind }, el('time', { dateTime: entry.at, textContent: time(entry.at) }), ` ${entry.text}`)));
  if (!state.log.length) $('log').replaceChildren(el('li', { className: 'soft', textContent: 'Nothing has happened yet.' }));
  document.body.dataset.bosses = String(state.bosses.length);
  document.body.dataset.at = state.at;
}

document.addEventListener('click', (event) => {
  // A switched-off hit button does nothing, also when pressed with the keyboard.
  if (event.target.matches?.('.chaos button[aria-disabled="true"]')) { event.stopImmediatePropagation(); event.preventDefault(); }
}, true);

async function tick() {
  const state = await fetch('api/state').then((answer) => answer.json()).catch(() => ({ ok: false, bosses: [], log: [], at: new Date().toISOString(), problem: 'The board does not answer.' }));
  draw(state);
}

function replay(recording) {
  const frames = recording.frames;
  const step = recording.stepSeconds;
  const last = frames.length - 1;
  let index = 0;
  let playing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('replay').hidden = false;
  $('replay-about').textContent = `A real run, recorded on ${recording.recordedAt.slice(0, 10)}: ${recording.story} The live board with working hit buttons runs on your own computer (see the link at the bottom).`;
  $('scrub').max = String(last);
  $('length').textContent = String(last * step);
  const show = () => {
    const frame = frames[index];
    draw({ ...frame, ok: true, log: recording.events.filter((event) => event.at <= frame.at).reverse() });
    $('scrub').value = String(index);
    $('clock').textContent = String(index * step);
    $('scrub').setAttribute('aria-valuetext', `second ${index * step} of ${last * step}`);
  };
  const button = $('play');
  const label = () => { button.textContent = playing ? 'Pause' : 'Play'; button.setAttribute('aria-pressed', String(playing)); };
  button.addEventListener('click', () => { playing = !playing; label(); });
  $('scrub').addEventListener('input', () => { index = Number($('scrub').value); playing = false; label(); show(); });
  setInterval(() => { if (playing) { index = index >= last ? 0 : index + 1; show(); } }, recording.playEveryMs ?? 700);
  label();
  show();
}

async function begin() {
  const first = await fetch('api/state').then((answer) => (answer.ok ? answer.json() : null)).catch(() => null);
  if (first && Array.isArray(first.bosses)) {
    live = true;
    $('mode').textContent = 'Live: these are the services running on this computer right now. The bars follow reality with a delay of some seconds.';
    if (first.grafana) $('grafana').append(': ', el('a', { href: first.grafana, textContent: 'open Grafana' }));
    draw(first);
    setInterval(tick, 2000);
  } else {
    const recording = await fetch('recording.json').then((answer) => answer.json());
    $('mode').textContent = 'Recording: this page has no services behind it, so it plays back a real run.';
    replay(recording);
  }
  document.body.dataset.mode = live ? 'live' : 'recording';
}

begin();
