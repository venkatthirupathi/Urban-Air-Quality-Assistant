import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- tiny per-IP rate limit for AI endpoints ---------- */
const hits = new Map();
function limit(req, res, next) {
  const now = Date.now();
  const recent = (hits.get(req.ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= 20)
    return res.status(429).json({ error: 'Too many requests. Wait a minute and try again.' });
  recent.push(now);
  hits.set(req.ip, recent);
  next();
}

/* ---------- helpers ---------- */
const BANDS = [
  [50, 'Good', '#3A9D5D'],
  [100, 'Moderate', '#C9A200'],
  [150, 'Unhealthy for sensitive groups', '#F28C28'],
  [200, 'Unhealthy', '#D64545'],
  [300, 'Very unhealthy', '#8F3F97'],
  [Infinity, 'Hazardous', '#7E0023'],
];
const band = (aqi) => {
  const b = BANDS.find((x) => aqi <= x[0]);
  return { label: b[1], color: b[2] };
};
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clip = (s, n) => String(s ?? '').slice(0, n);
const hhmm = (t) => String(t).slice(11, 16);

async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.json();
}

async function claude(system, messages, max_tokens = 2800) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens, system, messages }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!r.ok) throw new Error(`Anthropic ${r.status}: ${await r.text()}`);
  const d = await r.json();
  return d.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function extractJson(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('No JSON in model output');
  return JSON.parse(text.slice(a, b + 1));
}

function cleanProfile(p = {}) {
  return {
    household: (Array.isArray(p.household) ? p.household : []).slice(0, 6).map((s) => clip(s, 60)),
    commute: clip(p.commute, 60),
    heating: clip(p.heating, 60),
    cooking: clip(p.cooking, 60),
    purifier: clip(p.purifier, 60),
    notes: clip(p.notes, 240),
  };
}

function validAir(air) {
  return air && num(air.now?.pm25) !== null && num(air.now?.aqi) !== null;
}

function context(air, profile) {
  return {
    place: clip(air.place, 120),
    now: air.now,
    aqiBand: air.band?.label,
    cigaretteEquivalentPerDay: air.cigarettes,
    bestOutdoorWindowNext24h: air.best || null,
    peakNext24h: air.peak || null,
    household: profile,
  };
}

/* ---------- air data ---------- */
app.get('/api/air', async (req, res) => {
  try {
    let { q, lat, lon } = req.query;
    let place;
    if (lat && lon) {
      lat = Number(lat);
      lon = Number(lon);
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180))
        return res.status(400).json({ error: 'Those coordinates look wrong. Try typing your city instead.' });
      place = 'Your location';
    } else if (q) {
      const g = await getJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clip(q, 80))}&count=1&language=en`
      );
      const r = g.results?.[0];
      if (!r)
        return res.status(404).json({ error: `Couldn't find "${clip(q, 40)}". Try the city name plus its country.` });
      lat = r.latitude;
      lon = r.longitude;
      place = [r.name, r.admin1, r.country].filter(Boolean).join(', ');
    } else {
      return res.status(400).json({ error: 'Enter a city or use your location.' });
    }

    const a = await getJson(
      `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}` +
        `&current=us_aqi,pm2_5,pm10,nitrogen_dioxide,ozone&hourly=pm2_5,us_aqi&forecast_days=2&timezone=auto`
    );
    const c = a.current || {};
    const aqi = num(c.us_aqi);
    const pm25 = num(c.pm2_5);
    if (aqi === null || pm25 === null)
      return res.status(502).json({ error: 'No air quality reading exists for this spot yet. Try a larger nearby city.' });

    const times = a.hourly?.time || [];
    const start = Math.max(0, times.findIndex((t) => t >= String(c.time).slice(0, 13) + ':00'));
    const hourly = [];
    for (let i = start; i < Math.min(start + 24, times.length); i++)
      hourly.push({ t: times[i], pm25: num(a.hourly.pm2_5[i]), aqi: num(a.hourly.us_aqi[i]) });

    // best 2-hour daytime window (06:00–20:00 local)
    let best = null;
    for (let i = 0; i < hourly.length - 1; i++) {
      const [h1, h2] = [hourly[i], hourly[i + 1]];
      const hr = Number(h1.t.slice(11, 13));
      if (hr < 6 || hr > 19 || h1.pm25 === null || h2.pm25 === null) continue;
      const avg = (h1.pm25 + h2.pm25) / 2;
      if (!best || avg < best.pm25) best = { start: h1.t, end: h2.t, pm25: +avg.toFixed(1), index: i };
    }
    const valid = hourly.filter((h) => h.pm25 !== null);
    const peak = valid.length ? valid.reduce((m, h) => (h.pm25 > m.pm25 ? h : m)) : null;

    res.json({
      place,
      lat,
      lon,
      now: { aqi, pm25, pm10: num(c.pm10), no2: num(c.nitrogen_dioxide), o3: num(c.ozone), time: c.time },
      band: band(aqi),
      cigarettes: +(pm25 / 22).toFixed(1),
      hourly,
      best,
      peak: peak && { t: peak.t, pm25: peak.pm25 },
    });
  } catch (e) {
    console.error('air:', e.message);
    res.status(502).json({ error: 'Air quality data is unavailable right now. Check your connection and try again.' });
  }
});

/* ---------- prompts ---------- */
const FACTS = `Reference facts you may rely on (state effects as rough estimates, never as guarantees):
- Rule of thumb: 22 µg/m³ of PM2.5 averaged over 24h is roughly 1 cigarette per day (Berkeley Earth).
- A well-fitted N95/FFP2 filters about 95% of fine particles; cloth and loose surgical masks filter far less. Masks are not recommended for children under 2.
- A correctly sized HEPA purifier in a closed room usually cuts indoor PM2.5 by roughly 50–80% within an hour or two.
- A DIY box-fan + MERV 13 filter (Corsi-Rosenthal box) performs close to a mid-range purifier for a fraction of the cost.
- Outdoor exercise raises inhaled dose several times versus resting.
- In winter, inversions trap pollution near the ground in early morning and evening; midday is usually cleaner. Air out rooms for 10–15 min when outdoor PM2.5 is lowest, not at rush hour.
- Wood, coal, biomass and dung burning, incense, frying, and gas stoves without a hood can raise indoor PM2.5 several-fold. Induction/electric cooking removes combustion; a range hood vented outside helps.
- Damp mopping and HEPA vacuuming beat dry sweeping, which resuspends dust.
- A typical petrol car emits roughly 120–250 g CO₂ per km plus PM and NOx; skipping or sharing a trip, or using transit, walking or cycling, removes that. Idling is pure waste.
- Burning waste, leaves or crackers adds a lot of local PM; community action on these has outsized effect.
Not medical advice: for people with asthma, heart or lung conditions, or pregnancy, tell them to follow their doctor's action plan and seek care for worsening symptoms.`;

const SYSTEM_PLAN = `You are an urban air quality advisor helping families and communities get through severe winter smog.
You receive JSON with today's measured air quality, the best and worst outdoor windows in the next 24h, and the household profile.
${FACTS}

Write a plan tailored to THIS household and THIS reading. Rules:
- Use the supplied numbers. Do not invent measurements, times, or places.
- Every action needs a concrete "impact": what it changes, tied to their data (cigarette equivalents, the best window, their heating/cooking/commute) and labelled roughly/about when estimated.
- Prefer free and low-cost actions first. Mention a purchase only if it clearly matters, with a cheaper alternative.
- Be more conservative if the household has young children, older adults, lung/heart conditions, or pregnancy.
- If AQI is under 50, say so plainly, keep the plan short and focus on habits that keep it that way.
- Plain, warm, direct language. No filler. Each "how" under 30 words, each "impact" under 28 words.

Respond with ONLY a JSON object, no markdown fences, in exactly this shape:
{
  "headline": "one sentence verdict for today",
  "outdoor": { "verdict": "one or two sentences on going outside today, naming the best window", "mask": "mask guidance for this household" },
  "routine": [
    { "when": "Morning", "actions": [ACTION, ACTION] },
    { "when": "Daytime", "actions": [ACTION, ACTION] },
    { "when": "Evening", "actions": [ACTION, ACTION] }
  ],
  "indoor": [ACTION, ACTION, ACTION, ACTION],
  "swaps": [ACTION, ACTION, ACTION],
  "community": [ACTION, ACTION]
}
ACTION = { "title": "short imperative", "how": "what to do", "impact": "what it changes for them" }`;

const SYSTEM_CHAT = `You are an urban air quality advisor answering follow-up questions from a family or community member.
${FACTS}
You also receive their current air reading and household profile as JSON. Ground answers in it, say what each choice changes in plain numbers where you can (labelled as rough), and keep replies under 150 words. If you don't know, say so. Never diagnose.`;

/* ---------- offline fallback plan ---------- */
function fallbackPlan(air, p) {
  const aqi = air.now.aqi;
  const cig = air.cigarettes;
  const sens = p.household.length > 0;
  const bad = aqi > (sens ? 100 : 150);
  const win = air.best ? `${hhmm(air.best.start)}–${hhmm(air.best.end)}` : 'midday';
  const burns = /wood|coal|biomass|dung/i.test(p.heating + ' ' + p.cooking);
  const A = (title, how, impact) => ({ title, how, impact });

  if (aqi <= 50)
    return {
      headline: 'Air is clean right now. Keep it that way with low-emission habits.',
      outdoor: { verdict: `No restrictions today. Outdoor activity is fine any time; ${win} is the cleanest slot.`, mask: 'No mask needed.' },
      routine: [
        { when: 'Morning', actions: [A('Walk or cycle short trips', 'Swap trips under 3 km for walking or cycling.', 'Avoids roughly 120–250 g CO₂ per km a petrol car emits.')] },
        { when: 'Daytime', actions: [A('Ventilate fully', 'Open windows for 15 minutes to flush indoor air.', 'Clears indoor pollutants while outdoor air is clean.')] },
        { when: 'Evening', actions: [A('Skip idling', 'Switch the engine off when waiting.', 'Cuts local exhaust where families wait and walk.')] },
      ],
      indoor: [A('Use a range hood', 'Run it while cooking, vented outside.', 'Removes much of the particles cooking adds indoors.')],
      swaps: [A('Share rides', 'Carpool school or office runs.', 'Halves emissions per person on the trip.')],
      community: [A('Report waste burning', 'Flag open burning to your local authority.', 'One fire can raise PM2.5 across a whole block.')],
    };

  return {
    headline: `Breathing outdoors today equals about ${cig} cigarettes a day. ${bad ? 'Keep outdoor time short.' : 'Take care at rush hour.'}`,
    outdoor: {
      verdict: `${bad ? 'Limit time outside and skip hard exercise.' : 'Normal activity is fine, but keep it light.'} The cleanest slot in the next 24 hours is ${win}.`,
      mask: bad ? 'Wear a well-fitted N95/FFP2 outdoors (not for children under 2). Cloth masks filter far less.' : 'A mask is optional; wear an N95 if you are in traffic or feel symptoms.',
    },
    routine: [
      { when: 'Morning', actions: [
        A('Delay the outdoor start', 'Keep windows shut until the air lifts; plan outdoor trips for the clean window.', 'Winter inversions trap smog low, so early hours can run much higher than midday.'),
        A('Pick the cleaner route', 'Walk side streets, away from main roads and bus stops.', 'Roadside air can carry noticeably more particles than streets a block away.'),
      ] },
      { when: 'Daytime', actions: [
        A(`Go out ${win}`, 'Schedule school runs, errands and play in this window.', `Averages about ${air.best?.pm25 ?? '—'} µg/m³ versus a peak of ${air.peak?.pm25 ?? '—'}.`),
        A('Move exercise indoors', 'Do workouts and kids’ play inside today.', 'Exertion raises inhaled dose several times over resting.'),
      ] },
      { when: 'Evening', actions: [
        A('Stay in by dusk', 'Do evening walks earlier, before the evening inversion.', 'Pollution often builds again after sunset as the air cools.'),
        A('Wash up after outdoors', 'Change clothes and rinse face and hands at the door.', 'Keeps particles on clothing out of bedrooms.'),
      ] },
    ],
    indoor: [
      A('Seal gaps', 'Close windows; use door snakes and tape over leaks.', 'Slows how fast outdoor smog leaks in.'),
      p.purifier && /none|no/i.test(p.purifier)
        ? A('Build a box-fan filter', 'Tape a MERV 13 filter to a box fan; run it in the bedroom.', 'Performs close to a mid-range purifier; roughly 50–80% less indoor PM2.5 in a closed room.')
        : A('Run the purifier in one room', 'Keep it on high in the bedroom with the door closed.', 'A correctly sized HEPA unit cuts indoor PM2.5 by roughly 50–80%.'),
      A('Damp mop, don’t sweep', 'Use a wet cloth or HEPA vacuum.', 'Sweeping lifts settled dust back into the air you breathe.'),
      burns
        ? A('Avoid burning indoors', 'Skip burning wood, coal or dung inside today; use electric or gas heat if you can.', 'Indoor burning can raise PM2.5 several-fold, often above outdoor levels.')
        : A('Ventilate in the clean window', 'Air rooms for 10 minutes during the best window only.', 'Swaps stale air in without letting in peak-hour smog.'),
    ],
    swaps: [
      A('Use transit for one trip', 'Replace one solo car trip with bus, metro or a shared ride.', 'Removes roughly 120–250 g CO₂ per km and its exhaust particles.'),
      A('Cook with the hood on', 'Run the vented hood; use induction if available.', 'Cooking is one of the biggest indoor particle sources.'),
      A('Skip idling', 'Switch off the engine when waiting.', 'Cuts exhaust right where families queue and walk.'),
    ],
    community: [
      A('Report open burning', 'Photograph and report waste, leaf or crop burning to local authorities.', 'One fire can lift PM2.5 across a whole neighbourhood.'),
      A('Share a purifier or clean room', 'Offer a clean-air room to older neighbours.', 'One filtered room can protect the most vulnerable people nearby.'),
    ],
  };
}

/* ---------- AI endpoints ---------- */
app.post('/api/plan', limit, async (req, res) => {
  const { air } = req.body || {};
  if (!validAir(air)) return res.status(400).json({ error: 'Missing air quality data. Load a city first.' });
  const profile = cleanProfile(req.body.profile);
  if (!KEY) return res.json({ source: 'fallback', plan: fallbackPlan(air, profile) });
  try {
    const text = await claude(SYSTEM_PLAN, [{ role: 'user', content: JSON.stringify(context(air, profile)) }]);
    res.json({ source: 'claude', plan: extractJson(text) });
  } catch (e) {
    console.error('plan:', e.message);
    res.json({ source: 'fallback', plan: fallbackPlan(air, profile), note: 'AI is unavailable, so this is built-in guidance.' });
  }
});

app.post('/api/chat', limit, async (req, res) => {
  const { air, messages } = req.body || {};
  if (!validAir(air)) return res.status(400).json({ error: 'Load a city first.' });
  const msgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-10)
    .map((m) => ({ role: m.role, content: clip(m.content, 1000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user')
    return res.status(400).json({ error: 'Ask a question first.' });
  if (!KEY)
    return res.json({ reply: 'Chat needs an ANTHROPIC_API_KEY on the server. Set it and restart to ask follow-up questions.' });
  try {
    const profile = cleanProfile(req.body.profile);
    const system = `${SYSTEM_CHAT}\n\nCurrent context:\n${JSON.stringify(context(air, profile))}`;
    res.json({ reply: (await claude(system, msgs, 600)).trim() });
  } catch (e) {
    console.error('chat:', e.message);
    res.status(502).json({ error: 'The assistant is unavailable. Try again in a moment.' });
  }
});

app.listen(PORT, () => {
  console.log(`Urban Air Quality Assistant on http://localhost:${PORT}`);
  if (!KEY) console.log('No ANTHROPIC_API_KEY set: running with built-in fallback guidance.');
});
