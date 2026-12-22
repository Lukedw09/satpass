/* Web Push alert rules, including the optional cloud-cover skip. No network
   and no secrets in this file. The Worker fetches the Open-Meteo forecast and
   passes in the cover for the hour nearest the pass's highest point. When
   skipCloudy is true, cover above CLOUD_SKIP_PCT skips that push and must not
   be marked sent. A missing skipCloudy field still sends. A missing cover
   still sends, with " (no cloud forecast)" added to the body. Known cover
   adds the percent, for example " · 40% cloud". */
const LEADS = new Set([5, 10, 15]);
const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const CRON_WINDOW_MS = 5 * 60 * 1000;
export const MAX_LOOKBACK_MS = 30 * 60 * 1000;

/**
 * Look back from the previous cron run to now, and never more than 30 minutes.
 * A missing or future timestamp uses the cap so a cold start stays bounded.
 */
export function dueWindowMs(lastRun, now, maxBack = MAX_LOOKBACK_MS) {
  const last = Number(lastRun);
  if (!Number.isFinite(last) || last <= 0 || last > now) return maxBack;
  return Math.min(now - last, maxBack);
}

export function compass16(azDeg) {
  return COMPASS[Math.round((((azDeg % 360) + 360) % 360) / 22.5) % 16];
}

function b64urlOk(s) {
  return typeof s === 'string' && s.length >= 8 && s.length < 400 && /^[A-Za-z0-9_-]+$/.test(s);
}

/** Round to 0.01° (~1 km) and check the push subscription body. */
export function validateSubscription(body) {
  if (!body || typeof body !== 'object') return { error: 'Missing body' };
  const sub = body.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//i.test(sub.endpoint)) return { error: 'Subscription endpoint must be an https URL' };
  if (sub.endpoint.length > 2000) return { error: 'Endpoint is too long' };
  const keys = sub.keys || {};
  if (!b64urlOk(keys.p256dh) || !b64urlOk(keys.auth)) return { error: 'Subscription keys are missing' };
  const lat = Number(body.lat), lon = Number(body.lon);
  if (!(lat >= -90 && lat <= 90) || !(lon >= -180 && lon <= 180)) return { error: 'Location is out of range' };
  const norads = [...new Set((Array.isArray(body.norads) ? body.norads : []).map(n => +n).filter(n => Number.isInteger(n) && n > 0 && n < 1e9))].slice(0, 12);
  if (!norads.length) return { error: 'Choose at least one satellite' };
  const leadMin = +body.leadMin;
  if (!LEADS.has(leadMin)) return { error: 'Lead time must be 5, 10, or 15 minutes' };
  let minMag = null;
  if (body.minMag != null && body.minMag !== '') {
    minMag = Number(body.minMag);
    if (!Number.isFinite(minMag) || minMag < -6 || minMag > 12) return { error: 'Minimum magnitude is out of range' };
  }
  return {
    value: {
      endpoint: sub.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      lat: Math.round(lat * 100) / 100,
      lon: Math.round(lon * 100) / 100,
      norads,
      leadMin,
      visOnly: body.visOnly !== false,
      minMag,
      skipCloudy: body.skipCloudy === true
    }
  };
}

/** Cloud skip is opt-in. A missing field on a record stored before the toggle still sends. */
export function cloudSkipEnabled(rec) {
  return !!(rec && rec.skipCloudy === true);
}

export async function subscriptionId(endpoint) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/**
 * A pass is due when (start − lead) is inside (now − window, now].
 * The cron sets window from the previous run (capped at 30 minutes) so a
 * skipped tick is still covered. visOnly keeps naked-eye passes. minMag
 * matches the page filter: the one-decimal magnitude must be brighter than
 * that limit. Unknown magnitudes do not pass a magnitude limit.
 */
export function duePasses(passes, { now, leadMin, windowMs = CRON_WINDOW_MS, sent, visOnly, minMag }) {
  const out = [];
  for (const p of passes) {
    if (visOnly && !p.visible) continue;
    if (minMag != null) {
      if (p.peakMag == null) continue;
      const shown = Math.round(p.peakMag * 10) / 10;
      if (!(shown < minMag)) continue;
    }
    const eventT = p.visible ? p.visible.start.t : p.rise.t;
    const fireAt = eventT - leadMin * 60000;
    if (!(fireAt <= now && fireAt > now - windowMs)) continue;
    const key = `${p.norad}:${Math.round(eventT / 60000)}`;
    if (sent && sent[key]) continue;
    out.push({ pass: p, eventT, key });
  }
  return out;
}

export function pruneSent(sent, now) {
  const keep = {};
  const cutoff = now - 2 * 86400000;
  for (const [k, t] of Object.entries(sent || {})) if (t > cutoff) keep[k] = t;
  return keep;
}

function shortName(name) {
  return String(name || 'Satellite').replace(/\s*\([^)]*\)\s*$/, '').trim() || 'Satellite';
}

function magText(peakMag) {
  if (peakMag == null || Number.isNaN(+peakMag)) return '';
  const n = Math.round(+peakMag * 10) / 10;
  return `, mag ${n.toFixed(1)}`;
}

/** 'ISS in 10 min, rises NW 6:42 PM, max 54 deg, mag -3.1' */
export function formatAlertText({ name, leadMin, az, eventT, maxEl, peakMag }) {
  const when = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit'
  }).format(new Date(eventT));
  return `${shortName(name)} in ${leadMin} min, rises ${compass16(az)} ${when}, max ${Math.round(maxEl)} deg${magText(peakMag)}`;
}

/** A notice that cannot be mistaken for a real pass. */
export function testAlertPayload() {
  return {
    title: 'SatPass test',
    body: 'This is a test alert from SatPass. No satellite pass is due.',
    url: '/',
    tag: 'test'
  };
}

export function alertPayload(item, leadMin) {
  const p = item.pass;
  const az = p.visible ? p.visible.start.az : p.rise.az;
  const maxEl = p.visible ? p.visible.max.el : p.max.el;
  const text = formatAlertText({
    name: p.name, leadMin, az, eventT: item.eventT, maxEl, peakMag: p.peakMag
  });
  const url = `/?norad=${p.norad}&rise=${Math.round(item.eventT / 60000)}`;
  return { title: shortName(p.name), body: text, url, tag: item.key };
}

/** Solid overcast. Skip a push only when cover is strictly above this. */
export const CLOUD_SKIP_PCT = 90;

/**
 * Alert to send for this cover, or null when the pass should be skipped.
 * null cover means the forecast is missing: still send, and say so.
 * Skip only when skipCloudy is true and cover is strictly above the threshold.
 * A missing skip flag still sends, including for subscriptions stored before
 * the weather toggle existed. The caller must not mark a null return as sent.
 */
export function cloudAlertPayload(item, leadMin, cover, skipCloudy = false) {
  const payload = alertPayload(item, leadMin);
  if (cover == null || !Number.isFinite(+cover)) {
    payload.body += ' (no cloud forecast)';
    return payload;
  }
  if (skipCloudy === true && +cover > CLOUD_SKIP_PCT) return null;
  payload.body += ` · ${Math.round(+cover)}% cloud`;
  return payload;
}
