import mongoose from 'mongoose';

/**
 * Anonymous landing-page visit, used for ad/funnel attribution.
 *
 * Flow:
 *  - Landing page generates a persistent `anonId` (first-party cookie) and POSTs
 *    a visit on load with UTM params + referrer.
 *  - When that visitor later signs up (free) or pays, we stitch their User /
 *    Purchase back to the originating visit by `anonId`, so we can attribute
 *    signups & revenue to the ad campaign that produced them.
 *
 * No PII is collected at visit time — purely anonymous until they convert.
 */
const visitSchema = new mongoose.Schema(
  {
    // Persistent first-party id from the landing page cookie (groups a visitor's
    // repeat visits + later links to their signup).
    anonId: { type: String, required: true, index: true },

    // Ad attribution (from URL query string on the landing page)
    utmSource: { type: String, default: '' },   // e.g. 'facebook', 'google'
    utmMedium: { type: String, default: '' },    // e.g. 'cpc', 'lead_ad'
    utmCampaign: { type: String, default: '' },   // e.g. 'launch_jun26'
    utmContent: { type: String, default: '' },
    utmTerm: { type: String, default: '' },

    // Context
    landingPath: { type: String, default: '/' },
    referrer: { type: String, default: '' },
    durationSec: { type: Number, default: 0 }, // time on page (sent on leave)
    userAgent: { type: String, default: '' },
    // Derived from userAgent at record time (no extra lookup)
    device: { type: String, default: '' },   // 'mobile' | 'tablet' | 'desktop'
    os: { type: String, default: '' },         // 'Android' | 'iOS' | 'Windows' | 'macOS' | 'Linux' | ''
    ip: { type: String, default: '' },
    // Geo (resolved from IP, best-effort, async after the visit is recorded)
    city: { type: String, default: '' },
    region: { type: String, default: '' },
    country: { type: String, default: '' },
    lat: { type: Number, default: null },
    lon: { type: Number, default: null },
    isp: { type: String, default: '' },
    isMobile: { type: Boolean, default: false },  // true = mobile carrier (real user signal)
    isProxy: { type: Boolean, default: false },   // true = known VPN/proxy
    isHosting: { type: Boolean, default: false },  // true = datacenter IP (noise/bot signal)

    // Conversion stitching — set when this anonId later converts.
    convertedUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    convertedAt: { type: Date, default: null },
    // 'signup' (free) | 'paid'
    conversionType: { type: String, default: '' },
  },
  { timestamps: true }
);

// Fast funnel queries by campaign + time
visitSchema.index({ utmCampaign: 1, createdAt: -1 });
visitSchema.index({ createdAt: -1 });

export default mongoose.model('Visit', visitSchema);
