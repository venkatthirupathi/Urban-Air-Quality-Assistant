const $ = (s) => document.querySelector(s);
const state = { air: null, profile: null, coords: null, chat: [] };
const results = $('#results');
const form = $('#profile');

/* ---------- tiny DOM helper (all text goes through text nodes: no innerHTML) ---------- */
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
}

const BAND_COLORS = [[50, '#3A9D5D'], [100, '#C9A200'], [150, '#F28C28'], [200, '#D64545'], [300, '#8F3F97'], [Infinity, '#7E0023']];
const bandColor = (aqi) => (BAND_COLORS.find((b) => aqi <= b[0]) || BAND_COLORS[5])[1];
const hhmm = (t) => String(t).slice(11, 16);

/* ---------- profile persistence (your browser only) ---------- */
function readProfile() {
  const fd = new FormData(form);
  return {
    city: (fd.get('city') || '').trim(),
    household: fd.getAll('household'),
    commute: fd.get('commute'),
    heating: fd.get('heating'),
    cooking: fd.get('cooking'),
    purifier: fd.get('purifier'),
    notes: (fd.get('notes') || '').trim(),
  };
}
function restoreProfile() {
  try {
    const p = JSON.parse(localStorage.getItem('uaqa-profile') || 'null');
    if (!p) return;
    form.city.value = p.city || '';
    for (const k of ['commute', 'heating', 'cooking', 'purifier', 'notes']) if (p[k]) form[k].value = p[k];
    form.querySelectorAll('input[name=household]').forEach((c) => (c.checked = (p.household || []).includes(c.value)));
  } catch { /* storage unavailable */ }
}
restoreProfile();

/* ---------- API ---------- */
async function api(url, opts) {
  const r = await fetch(url, opts);
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'Something went wrong. Try again.');
  return d;
}
const post = (url, body) => api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/* ---------- geolocation ---------- */
$('#locate').addEventListener('click', () => {
  if (!navigator.geolocation) return showError('Your browser can’t share location. Type your city instead.');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      state.coords = { lat: pos.coords.latitude, lon: pos.coords.longitude };
      form.city.value = 'My location';
    },
    () => showError('Location is blocked. Allow it in your browser or type your city.')
  );
});
form.city.addEventListener('input', () => { if (form.city.value !== 'My location') state.coords = null; });

/* ---------- render ---------- */
function showError(msg) {
  results.replaceChildren(el('div', { class: 'error', role: 'alert' }, el('strong', {}, 'Couldn’t load your plan. '), msg));
}

function renderHero(air) {
  const cig = air.cigarettes;
  const headline = cig < 1
    ? 'Today’s air costs your lungs less than one cigarette.'
    : `Breathing here all day equals about ${cig} cigarettes.`;
  document.documentElement.style.setProperty('--band', air.band.color);
  document.documentElement.style.setProperty('--haze', Math.min(1, air.now.pm25 / 150).toFixed(2));
  return el('div', { class: 'hero' },
    el('h1', {}, headline),
    el('div', { class: 'meta' },
      el('span', {}, el('strong', {}, air.place)),
      el('span', { class: 'band-chip' }, `AQI ${air.now.aqi} · ${air.band.label}`),
      el('span', {}, `PM2.5 `, el('strong', {}, `${air.now.pm25} µg/m³`)),
      air.now.pm10 != null ? el('span', {}, `PM10 ${air.now.pm10}`) : null,
      air.now.no2 != null ? el('span', {}, `NO₂ ${air.now.no2}`) : null),
    el('p', { class: 'fine' }, 'Rule of thumb: 22 µg/m³ of PM2.5 averaged over 24 hours is about one cigarette a day (Berkeley Earth). Reading is for the current hour, local time.'));
}

function renderChart(air) {
  const hrs = air.hourly.filter((h) => h.pm25 != null);
  if (hrs.length < 4) return null;
  const W = 720, H = 170, padL = 8, padB = 24, top = 22;
  const max = Math.max(35, ...hrs.map((h) => h.pm25));
  const bw = (W - padL) / air.hourly.length;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `Hourly PM2.5 for the next 24 hours. Cleanest daytime window: ${air.best ? hhmm(air.best.start) + ' to ' + hhmm(air.best.end) : 'not available'}.`);
  const add = (tag, attrs, text) => {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text) n.textContent = text;
    svg.append(n);
    return n;
  };
  air.hourly.forEach((h, i) => {
    if (h.pm25 == null) return;
    const bh = (h.pm25 / max) * (H - padB - top);
    add('rect', { x: padL + i * bw + 2, y: H - padB - bh, width: bw - 4, height: bh, rx: 2, fill: bandColor(h.aqi ?? 0) });
    if (i % 3 === 0) add('text', { x: padL + i * bw + bw / 2, y: H - 6, 'text-anchor': 'middle' }, hhmm(h.t));
  });
  if (air.best) {
    const i = air.best.index;
    add('rect', { x: padL + i * bw, y: 6, width: bw * 2, height: H - padB - 2, rx: 4, fill: 'none', stroke: '#14242A', 'stroke-width': 2 });
    add('text', { x: padL + i * bw + bw, y: 16, 'text-anchor': 'middle', style: 'fill:#14242A;font-weight:600' }, 'Go out');
  }
  return el('div', { class: 'chart-wrap' }, svg);
}

function actionEl(a) {
  return el('div', { class: 'action' },
    el('h5', {}, a.title),
    el('p', {}, a.how),
    el('p', { class: 'impact' }, el('strong', {}, 'What it changes: '), a.impact));
}
const group = (title, items) =>
  items?.length ? [el('h3', {}, title), el('div', { class: 'list' }, items.map(actionEl))] : [];

function renderPlan(data) {
  const p = data.plan;
  const out = [];
  if (data.source === 'fallback')
    out.push(el('div', { class: 'note' }, data.note || 'Showing built-in guidance. Add an ANTHROPIC_API_KEY on the server for a plan tailored to your answers.'));
  out.push(el('h3', {}, p.headline));
  out.push(el('p', { class: 'verdict' }, p.outdoor?.verdict), el('p', { class: 'mask' }, p.outdoor?.mask));
  out.push(el('h3', {}, 'Your day'));
  for (const s of p.routine || [])
    out.push(el('div', { class: 'slot' }, el('h4', {}, s.when), el('div', {}, (s.actions || []).map(actionEl))));
  out.push(...group('Cleaner air indoors', p.indoor));
  out.push(...group('Lower-emission swaps', p.swaps));
  out.push(...group('With neighbours', p.community));
  return out;
}

function renderChat() {
  const box = el('section', { class: 'chat' });
  box.append(el('h3', {}, 'Ask a follow-up'));
  const chips = el('div', { class: 'chips' });
  const msgs = el('div', { class: 'msgs' });
  const input = el('input', { type: 'text', 'aria-label': 'Your question', placeholder: 'Should I open the windows now?', maxlength: '300' });
  const send = el('button', { type: 'submit' }, 'Ask');
  const ask = el('form', { class: 'ask' }, input, send);

  async function submit(q) {
    if (!q.trim()) return;
    state.chat.push({ role: 'user', content: q });
    msgs.append(el('div', { class: 'msg user' }, q));
    input.value = '';
    send.disabled = true;
    const pending = el('div', { class: 'msg bot' }, 'Thinking…');
    msgs.append(pending);
    try {
      const d = await post('/api/chat', { air: state.air, profile: state.profile, messages: state.chat });
      state.chat.push({ role: 'assistant', content: d.reply });
      pending.textContent = d.reply;
    } catch (e) {
      state.chat.pop();
      pending.textContent = e.message;
    }
    send.disabled = false;
  }
  ask.addEventListener('submit', (e) => { e.preventDefault(); submit(input.value); });
  for (const q of ['Is it safe for my kids to walk to school?', 'Cheapest way to clean my bedroom air tonight?', 'Should I open windows now?'])
    chips.append(el('button', { type: 'button', onclick: '' }, q));
  chips.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => submit(b.textContent)));
  box.append(chips, msgs, ask);
  return box;
}

/* ---------- main flow ---------- */
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const profile = readProfile();
  if (!profile.city && !state.coords) return form.city.focus();
  try { localStorage.setItem('uaqa-profile', JSON.stringify(profile)); } catch { /* ignore */ }
  const go = $('#go');
  go.disabled = true;
  go.textContent = 'Loading…';
  state.chat = [];
  results.replaceChildren(el('p', { class: 'skeleton' }, 'Reading today’s air…'));
  try {
    const qs = state.coords && profile.city === 'My location'
      ? `lat=${state.coords.lat}&lon=${state.coords.lon}`
      : `q=${encodeURIComponent(profile.city)}`;
    const air = await api(`/api/air?${qs}`);
    state.air = air;
    state.profile = profile;
    const top = [renderHero(air), renderChart(air)].filter(Boolean);
    const planBox = el('div', {}, el('p', { class: 'skeleton' }, 'Building your plan…'));
    results.replaceChildren(...top, planBox);
    try {
      const plan = await post('/api/plan', { air, profile });
      planBox.replaceChildren(...renderPlan(plan));
      results.append(renderChat());
    } catch (err) {
      planBox.replaceChildren(el('div', { class: 'error', role: 'alert' }, err.message));
    }
  } catch (err) {
    showError(err.message);
  } finally {
    go.disabled = false;
    go.textContent = 'Get today’s plan';
  }
});
