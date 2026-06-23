import Visit from '../models/Visit.js';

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

    await Visit.create({
      anonId,
      utmSource: clip(b.utm_source, 100),
      utmMedium: clip(b.utm_medium, 100),
      utmCampaign: clip(b.utm_campaign, 150),
      utmContent: clip(b.utm_content, 150),
      utmTerm: clip(b.utm_term, 150),
      landingPath: clip(b.landingPath, 300) || '/',
      referrer: clip(b.referrer, 300),
      userAgent: clip(req.headers['user-agent'], 300),
      ip: req.ip,
    });

    return res.status(201).json({ success: true });
  } catch (err) {
    // Swallow errors — tracking failures must not surface to visitors.
    console.error('recordVisit error:', err.message);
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
