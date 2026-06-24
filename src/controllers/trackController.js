import Visit from '../models/Visit.js';
import Click from '../models/Click.js';
import SignupEvent from '../models/SignupEvent.js';
import { clientIp } from '../lib/clientIp.js';
import { parseUA } from '../lib/parseUA.js';

const SIGNUP_STEPS = ['page_view', 'email_submit', 'otp_requested', 'otp_verified', 'completed', 'error'];

/**
 * POST /api/v1/track/signup-event  (public, no auth)
 * Records a signup-funnel step so we can see where users drop off.
 * Body: { anonId, step, email?, detail? }
 */
export const recordSignupEvent = async (req, res) => {
  try {
    const b = req.body || {};
    const step = String(b.step || '').trim();
    if (!SIGNUP_STEPS.includes(step)) return res.status(400).json({ success: false, error: 'invalid step' });
    await SignupEvent.create({
      anonId: String(b.anonId || '').slice(0, 64),
      step,
      email: String(b.email || '').toLowerCase().slice(0, 120),
      detail: String(b.detail || '').slice(0, 200),
      ip: clientIp(req),
    });
    return res.status(201).json({ success: true });
  } catch (err) {
    console.error('recordSignupEvent error:', err.message);
    return res.status(200).json({ success: false });
  }
};

// Primary geo provider: ip-api.com (free, ~45 req/min, no monthly cap).
async function lookupIpApi(ip) {
  try {
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,lat,lon,isp,mobile,proxy,hosting`, { signal: AbortSignal.timeout(4000) });
    const g = await res.json();
    if (g?.status !== 'success') return null;
    return {
      city: g.city || '', region: g.regionName || '', country: g.country || '',
      lat: typeof g.lat === 'number' ? g.lat : null,
      lon: typeof g.lon === 'number' ? g.lon : null,
      isp: g.isp || '', isMobile: !!g.mobile, isProxy: !!g.proxy, isHosting: !!g.hosting,
    };
  } catch { return null; }
}

// Fallback: ipwho.is (free, no key, no documented limit) — used if ip-api fails.
async function lookupIpWho(ip) {
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: AbortSignal.timeout(4000) });
    const g = await res.json();
    if (!g?.success) return null;
    const conn = g.connection || {};
    return {
      city: g.city || '', region: g.region || '', country: g.country || '',
      lat: typeof g.latitude === 'number' ? g.latitude : null,
      lon: typeof g.longitude === 'number' ? g.longitude : null,
      isp: conn.isp || conn.org || '',
    };
  } catch { return null; }
}

/**
 * Best-effort geo-IP resolution. Runs AFTER the visit is saved so it never
 * delays the response. ip-api primary, ipwho.is fallback. Skips private IPs.
 */
async function geolocateVisit(visitId, ip) {
  if (!ip || ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.')) return;
  try {
    let geo = await lookupIpApi(ip);
    if (!geo) geo = await lookupIpWho(ip); // free, no-key fallback if ip-api fails/rate-limits
    if (geo) {
      await Visit.updateOne({ _id: visitId }, { $set: geo });
    }
  } catch {
    /* geo failures are non-fatal */
  }
}

/**
 * POST /api/v1/track/visit  (public, no auth)
 * Records an anonymous landing-page visit for funnel/ad attribution.
 * Body: { anonId, utm_source?, utm_medium?, utm_campaign?, utm_content?, utm_term?, landingPath?, referrer? }
 * Never throws to the client — tracking must never break the landing page.
 */
export const recordVisit = async (req, res) => {
  try {
    const b = req.body || {};
    const anonId = String(b.anonId || '').trim().slice(0, 64);
    if (!anonId) {
      return res.status(400).json({ success: false, error: 'anonId required.' });
    }

    const clip = (v, n = 200) => String(v || '').trim().slice(0, n);
    const ip = clientIp(req); // real client IP from X-Forwarded-For, not the proxy hop
    const ua = clip(req.headers['user-agent'], 300);
    const { device, os } = parseUA(ua);

    const visit = await Visit.create({
      anonId,
      utmSource: clip(b.utm_source, 100),
      utmMedium: clip(b.utm_medium, 100),
      utmCampaign: clip(b.utm_campaign, 150),
      utmContent: clip(b.utm_content, 150),
      utmTerm: clip(b.utm_term, 150),
      landingPath: clip(b.landingPath, 300) || '/',
      referrer: clip(b.referrer, 300),
      userAgent: ua,
      device,
      os,
      ip,
    });

    // Resolve location in the background — don't block the response.
    geolocateVisit(visit._id, ip);

    return res.status(201).json({ success: true });
  } catch (err) {
    // Swallow errors — tracking failures must not surface to visitors.
    console.error('recordVisit error:', err.message);
    return res.status(200).json({ success: false });
  }
};

/**
 * POST /api/v1/track/duration  (public, no auth)
 * Records time-on-page for a visitor's most recent visit (sent on page leave).
 * Body: { anonId, seconds }
 */
export const recordDuration = async (req, res) => {
  try {
    const b = req.body || {};
    const anonId = String(b.anonId || '').trim().slice(0, 64);
    const seconds = Math.min(parseInt(b.seconds) || 0, 86400); // cap 24h
    if (!anonId || seconds <= 0) return res.status(200).json({ success: true });
    // Update the visitor's most recent visit (keep the longer value if re-sent).
    const latest = await Visit.findOne({ anonId }).sort({ createdAt: -1 }).select('_id durationSec');
    if (latest && seconds > (latest.durationSec || 0)) {
      await Visit.updateOne({ _id: latest._id }, { $set: { durationSec: seconds } });
    }
    return res.status(201).json({ success: true });
  } catch (err) {
    console.error('recordDuration error:', err.message);
    return res.status(200).json({ success: false });
  }
};

/**
 * POST /api/v1/track/click  (public, no auth)
 * Batched click ingestion for the first-party heatmap.
 * Body: { anonId?, clicks: [{ x, y, vw, path }] }  where x/y are 0–100 percentages.
 * Never throws to the client.
 */
export const recordClicks = async (req, res) => {
  try {
    const b = req.body || {};
    const anonId = String(b.anonId || '').trim().slice(0, 64);
    const arr = Array.isArray(b.clicks) ? b.clicks.slice(0, 100) : [];
    if (!arr.length) return res.status(200).json({ success: true });

    const num = (v, lo, hi) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0;
    };
    const ua = String(req.headers['user-agent'] || '');
    const { device } = parseUA(ua);

    const docs = arr.map((c) => ({
      anonId,
      path: String(c.path || '/').slice(0, 200),
      xPct: num(c.x, 0, 100),
      yPct: num(c.y, 0, 100),
      viewportW: num(c.vw, 0, 10000),
      device,
      label: String(c.label || '').slice(0, 60),
      createdAt: new Date(),
    }));
    await Click.insertMany(docs, { ordered: false });

    return res.status(201).json({ success: true });
  } catch (err) {
    console.error('recordClicks error:', err.message);
    return res.status(200).json({ success: false });
  }
};

/**
 * Internal helper: stitch an anonymous visitor to the user they became.
 * Called from the signup / payment-provisioning flows. Best-effort, never throws.
 * @param {string} anonId
 * @param {ObjectId|string} userId
 * @param {'signup'|'paid'} type
 */
export async function attributeConversion(anonId, userId, type) {
  if (!anonId || !userId) return;
  try {
    // Mark this visitor's visits as converted (only the ones not already stitched).
    await Visit.updateMany(
      { anonId: String(anonId), convertedUserId: null },
      { $set: { convertedUserId: userId, convertedAt: new Date(), conversionType: type } }
    );
  } catch (err) {
    console.error('attributeConversion error:', err.message);
  }
}

export default { recordVisit, attributeConversion };
