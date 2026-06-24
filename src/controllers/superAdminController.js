import mongoose from 'mongoose';
import ActivityLog from '../models/ActivityLog.js';
import User from '../models/User.js';
import Organization from '../models/Organization.js';
import Invoice from '../models/Invoice.js';
import Meeting from '../models/Meeting.js';
import Task from '../models/Task.js';
import Project from '../models/Project.js';
import Client from '../models/Client.js';
import Enquiry from '../models/Enquiry.js';
import Purchase from '../models/Purchase.js';
import Subscription from '../models/Subscription.js';
import Visit from '../models/Visit.js';
import Category from '../models/Category.js';
import WhatsappFeature from '../models/WhatsappFeature.js';
import { getDailyCount } from '../services/whatsappService.js';
import { getLocationUsage } from '../routes/location.js';
import { emitAdmin } from '../lib/socket.js';

/**
 * GET /api/v1/superadmin/users?search=&page=1&limit=20
 * Lists all superadmin accounts (paid clients) platform-wide.
 * product_owner only.
 */
export const getUsers = async (req, res) => {
  try {
    const { search, page = 1, limit = 20 } = req.query;
    const filter = { role: 'superadmin' };

    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const total = await User.countDocuments(filter);
    const usersDocs = await User.find(filter)
      .select('-passwordHash -mpinHash')
      .populate('organizationId', 'name logo')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean();

    // "Master org" lives authoritatively on Organization.superadminId. A user's
    // own organizationId can dangle (point to a deleted org) after migrations,
    // showing "No org". Resolve the real owned org and use it as the fallback.
    const ids = usersDocs.map((u) => u._id);
    const ownedOrgs = await Organization.find({ superadminId: { $in: ids }, parentOrgId: null })
      .select('name logo superadminId')
      .lean();
    const ownedByUser = new Map(ownedOrgs.map((o) => [String(o.superadminId), o]));
    const users = usersDocs.map((u) => {
      // If the populated org is missing/dangling, swap in the owned org.
      if (!u.organizationId || !u.organizationId.name) {
        const owned = ownedByUser.get(String(u._id));
        if (owned) u.organizationId = { _id: owned._id, name: owned.name, logo: owned.logo };
      }
      return u;
    });

    return res.status(200).json({
      success: true,
      data: {
        users,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / parseInt(limit)),
        },
      },
    });
  } catch (error) {
    console.error('SuperAdmin getUsers error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch users.' });
  }
};

/**
 * GET /api/v1/superadmin/all-users?search=&role=&page=1&limit=50
 * Lists ALL users across every role (not just superadmins), with their org
 * name and plan. product_owner only. Built for the PO "All Users" view.
 */
export const getAllUsers = async (req, res) => {
  try {
    const { search, role, page = 1, limit = 50 } = req.query;
    const filter = {};
    if (role) filter.role = role;
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
      ];
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [total, usersDocs, roleCounts] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select('-passwordHash -mpinHash')
        .populate('organizationId', 'name parentOrgId')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      // Always return the full per-role breakdown (ignores search/pagination)
      User.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
    ]);

    // Resolve plan per user: a user's plan comes from their superadmin's
    // Subscription. For a superadmin that's their own; for org members it's
    // their org's superadmin. Cheap approach: map orgId -> superadminId -> plan.
    const orgIds = usersDocs.map((u) => u.organizationId?._id).filter(Boolean);
    const orgs = await Organization.find({ _id: { $in: orgIds } })
      .select('superadminId').lean();
    const orgToSa = new Map(orgs.map((o) => [String(o._id), String(o.superadminId)]));

    const saIds = [
      ...new Set([
        ...usersDocs.filter((u) => u.role === 'superadmin').map((u) => String(u._id)),
        ...orgToSa.values(),
      ]),
    ];
    const subs = await Subscription.find({ userId: { $in: saIds } })
      .select('userId plan status').lean();
    const saToPlan = new Map(subs.map((s) => [String(s.userId), s.plan]));

    const users = usersDocs.map((u) => {
      const saId = u.role === 'superadmin'
        ? String(u._id)
        : orgToSa.get(String(u.organizationId?._id));
      return {
        ...u,
        orgName: u.organizationId?.name || null,
        plan: saId ? (saToPlan.get(saId) || 'free') : null,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        users,
        roleCounts: roleCounts.reduce((acc, r) => ({ ...acc, [r._id || 'unknown']: r.count }), {}),
        pagination: {
          total, page: parseInt(page), limit: parseInt(limit),
          pages: Math.ceil(total / parseInt(limit)),
        },
      },
    });
  } catch (error) {
    console.error('SuperAdmin getAllUsers error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch users.' });
  }
};

/**
 * GET /api/v1/superadmin/visitor/:anonId
 * One visitor's session: their visits (with duration/geo/device) + their clicks
 * (for a per-lead heatmap). product_owner only.
 */
export const getVisitor = async (req, res) => {
  try {
    const Click = (await import('../models/Click.js')).default;
    const anonId = String(req.params.anonId || '').slice(0, 64);
    if (!anonId) return res.status(400).json({ success: false, error: 'anonId required.' });

    const [visits, clicks] = await Promise.all([
      Visit.find({ anonId }).sort({ createdAt: -1 }).limit(50)
        .select('city region country isp device os lat lon durationSec utmCampaign utmSource conversionType createdAt').lean(),
      Click.aggregate([
        { $match: { anonId } },
        { $group: { _id: { x: { $round: ['$xPct', 0] }, y: { $round: ['$yPct', 0] } }, value: { $sum: 1 }, label: { $first: '$label' } } },
        { $project: { _id: 0, x: '$_id.x', y: '$_id.y', value: 1, label: 1 } },
        { $limit: 2000 },
      ]),
    ]);

    const totalDuration = visits.reduce((s, v) => s + (v.durationSec || 0), 0);
    const latest = visits[0] || {};
    return res.status(200).json({
      success: true,
      data: {
        anonId,
        visitCount: visits.length,
        totalDurationSec: totalDuration,
        location: [latest.city, latest.country].filter(Boolean).join(', ') || '',
        isp: latest.isp || '', device: latest.device || '', os: latest.os || '',
        converted: visits.find((v) => v.conversionType)?.conversionType || '',
        visits, clicks,
      },
    });
  } catch (error) {
    console.error('SuperAdmin getVisitor error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch visitor.' });
  }
};

/**
 * GET /api/v1/superadmin/signup-funnel?days=30
 * Signup-page drop-off: how many reached each step. product_owner only.
 */
export const getSignupFunnel = async (req, res) => {
  try {
    const SignupEvent = (await import('../models/SignupEvent.js')).default;
    const days = Math.min(parseInt(req.query.days) || 30, 365);
    const since = new Date(Date.now() - days * 864e5);

    // Count DISTINCT visitors who reached each step (so reloads don't inflate).
    const agg = await SignupEvent.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { step: '$step', anonId: '$anonId' } } },
      { $group: { _id: '$_id.step', visitors: { $sum: 1 } } },
    ]);
    const counts = agg.reduce((a, s) => ({ ...a, [s._id]: s.visitors }), {});

    const order = ['page_view', 'email_submit', 'otp_requested', 'otp_verified', 'completed'];
    const labels = {
      page_view: 'Reached signup page', email_submit: 'Entered email',
      otp_requested: 'OTP requested', otp_verified: 'OTP verified', completed: 'Account created',
    };
    const top = counts.page_view || 0;
    const steps = order.map((k) => ({
      step: k, label: labels[k], count: counts[k] || 0,
      pctOfTop: top ? +(((counts[k] || 0) / top) * 100).toFixed(1) : 0,
    }));

    return res.status(200).json({
      success: true,
      data: { steps, errors: counts.error || 0, days },
    });
  } catch (error) {
    console.error('SuperAdmin signup-funnel error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch signup funnel.' });
  }
};

/**
 * GET /api/v1/superadmin/heatmap?device=desktop&path=/&days=30
 * Aggregated click points for the first-party heatmap. product_owner only.
 * Returns { points: [{ x, y, value }], total } where x/y are 0–100 percentages.
 */
export const getHeatmap = async (req, res) => {
  try {
    const Click = (await import('../models/Click.js')).default;
    const days = Math.min(parseInt(req.query.days) || 30, 365);
    const since = new Date(Date.now() - days * 864e5);
    const match = { createdAt: { $gte: since } };
    if (req.query.device) match.device = req.query.device;
    if (req.query.path) match.path = req.query.path;

    // Bucket clicks into a grid (round % to nearest 1) and count density,
    // so the payload stays small even with many clicks.
    const [grid, byLabel, byDevice] = await Promise.all([
      Click.aggregate([
        { $match: match },
        { $group: {
          _id: { x: { $round: ['$xPct', 0] }, y: { $round: ['$yPct', 0] } },
          value: { $sum: 1 },
        } },
        { $project: { _id: 0, x: '$_id.x', y: '$_id.y', value: 1 } },
        { $limit: 5000 },
      ]),
      // Top-clicked elements by label (the actionable "which CTA" view)
      Click.aggregate([
        { $match: { ...match, label: { $nin: ['', null] } } },
        { $group: { _id: '$label', value: { $sum: 1 } } },
        { $sort: { value: -1 } },
        { $limit: 20 },
      ]),
      // Device split (ignores the device filter so the donut shows the mix)
      Click.aggregate([
        { $match: { createdAt: { $gte: since }, ...(req.query.path ? { path: req.query.path } : {}) } },
        { $group: { _id: { $ifNull: ['$device', ''] }, value: { $sum: 1 } } },
      ]),
    ]);

    const total = grid.reduce((a, p) => a + p.value, 0);
    return res.status(200).json({
      success: true,
      data: {
        points: grid,
        total,
        byLabel: byLabel.map((l) => ({ label: l._id, value: l.value })),
        byDevice: byDevice.map((d) => ({ name: d._id || 'unknown', value: d.value })),
      },
    });
  } catch (error) {
    console.error('SuperAdmin heatmap error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch heatmap.' });
  }
};

/**
 * GET /api/v1/superadmin/phone-requests?status=pending
 * Platform-wide phone-change requests (all orgs). product_owner only.
 */
export const getPhoneRequests = async (req, res) => {
  try {
    const PhoneChangeRequest = (await import('../models/PhoneChangeRequest.js')).default;
    const { status } = req.query;
    const filter = {};
    if (status) filter.status = status;

    const requests = await PhoneChangeRequest.find(filter)
      .populate('userId', 'name email phoneNumber role')
      .populate('superadminId', 'name email')
      .populate('organizationId', 'name')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const counts = await PhoneChangeRequest.aggregate([
      { $group: { _id: '$status', n: { $sum: 1 } } },
    ]);

    return res.status(200).json({
      success: true,
      data: {
        requests,
        counts: counts.reduce((a, c) => ({ ...a, [c._id]: c.n }), {}),
      },
    });
  } catch (error) {
    console.error('SuperAdmin phone-requests error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch phone requests.' });
  }
};

/**
 * GET /api/v1/superadmin/revenue
 * MRR / revenue dashboard: active Pro subs, ARR/MRR, renewals due, churn,
 * recent paid purchases. product_owner only.
 */
export const getRevenue = async (req, res) => {
  try {
    const PRO_ANNUAL = 1499; // ₹/year for Pro
    const now = new Date();
    const in30 = new Date(now.getTime() + 30 * 864e5);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [activePro, expiredPro, cancelledPro, renewalsDue, paidPurchases, addonPurchases, recentPaid] = await Promise.all([
      Subscription.countDocuments({ plan: { $in: ['pro', 'enterprise'] }, status: 'active' }),
      Subscription.countDocuments({ plan: { $in: ['pro', 'enterprise'] }, status: 'expired' }),
      Subscription.countDocuments({ plan: { $in: ['pro', 'enterprise'] }, status: 'cancelled' }),
      Subscription.find({ plan: { $in: ['pro', 'enterprise'] }, status: 'active', expiresAt: { $gte: now, $lte: in30 } })
        .populate('userId', 'name email').sort({ expiresAt: 1 }).limit(50).lean(),
      Purchase.aggregate([
        { $match: { status: 'paid', type: { $ne: 'whatsapp_addon' } } },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$amount' } } },
      ]),
      Purchase.aggregate([
        { $match: { status: 'paid', type: 'whatsapp_addon' } },
        { $group: { _id: null, count: { $sum: 1 }, total: { $sum: '$amount' } } },
      ]),
      Purchase.find({ status: 'paid' }).sort({ updatedAt: -1 }).limit(20)
        .select('name email amount type plan updatedAt').lean(),
    ]);

    // Revenue this month (paid purchases updated this month)
    const monthRevenueAgg = await Purchase.aggregate([
      { $match: { status: 'paid', updatedAt: { $gte: startOfMonth } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);

    const subscriptionRevenue = paidPurchases[0]?.total || 0;
    const addonRevenue = addonPurchases[0]?.total || 0;
    const arr = activePro * PRO_ANNUAL;          // annual recurring revenue (Pro is yearly)
    const mrr = Math.round(arr / 12);            // normalised monthly
    const totalPaid = activePro + expiredPro + cancelledPro;
    const churnRate = totalPaid ? Math.round(((expiredPro + cancelledPro) / totalPaid) * 100) : 0;

    return res.status(200).json({
      success: true,
      data: {
        mrr,
        arr,
        activePro,
        expiredPro,
        cancelledPro,
        churnRate,
        revenue: {
          subscriptions: subscriptionRevenue,
          addons: addonRevenue,
          total: subscriptionRevenue + addonRevenue,
          thisMonth: monthRevenueAgg[0]?.total || 0,
        },
        renewalsDue: renewalsDue.map((s) => ({
          name: s.userId?.name, email: s.userId?.email, plan: s.plan, expiresAt: s.expiresAt,
        })),
        recentPaid,
      },
    });
  } catch (error) {
    console.error('SuperAdmin revenue error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch revenue.' });
  }
};

/**
 * GET /api/v1/superadmin/funnel?days=30
 * Acquisition funnel: visits → signups → paid, with per-campaign attribution.
 * product_owner only.
 */
export const getFunnel = async (req, res) => {
  try {
    // Time window: prefer `minutes` (for 30m/12h/24h slots), else `days`.
    let windowMs;
    if (req.query.minutes) {
      windowMs = Math.min(parseInt(req.query.minutes) || 0, 525600) * 60000; // cap 1yr
    } else {
      const days = Math.min(parseInt(req.query.days) || 30, 365);
      windowMs = days * 864e5;
    }
    const since = new Date(Date.now() - windowMs);
    const days = Math.max(1, Math.round(windowMs / 864e5)); // kept for the daily-series bucketing
    // Optional location search — matches city/region/country/ISP on recent visits.
    const loc = (req.query.loc || '').toString().trim();
    const locRe = loc ? new RegExp(loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    const recentMatch = { createdAt: { $gte: since } };
    if (locRe) recentMatch.$or = [{ city: locRe }, { region: locRe }, { country: locRe }, { isp: locRe }];

    const [visits, uniqueVisitorsAgg, signups, paidConversions, byCampaign, enquiries, recentVisits, byDevice, byOs, daily, byGeo, timeline] = await Promise.all([
      Visit.countDocuments({ createdAt: { $gte: since } }),
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: '$anonId' } },
        { $count: 'n' },
      ]),
      Visit.countDocuments({ createdAt: { $gte: since }, conversionType: 'signup' }),
      Visit.countDocuments({ createdAt: { $gte: since }, conversionType: 'paid' }),
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: {
          _id: { $ifNull: ['$utmCampaign', ''] },
          visits: { $sum: 1 },
          signups: { $sum: { $cond: [{ $eq: ['$conversionType', 'signup'] }, 1, 0] } },
          paid: { $sum: { $cond: [{ $eq: ['$conversionType', 'paid'] }, 1, 0] } },
          source: { $first: '$utmSource' },
        } },
        { $sort: { visits: -1 } },
        { $limit: 25 },
      ]),
      Enquiry.countDocuments({ createdAt: { $gte: since } }),
      // Group repeat visits by the same visitor (anonId) so reloads collapse
      // into one row with a visit count + their latest details.
      Visit.aggregate([
        { $match: recentMatch },
        { $sort: { createdAt: -1 } },
        { $group: {
          _id: '$anonId',
          count: { $sum: 1 },
          firstSeen: { $min: '$createdAt' },
          lastSeen: { $max: '$createdAt' },
          ip: { $first: '$ip' }, city: { $first: '$city' }, country: { $first: '$country' },
          isp: { $first: '$isp' }, isMobile: { $first: '$isMobile' }, isProxy: { $first: '$isProxy' },
          isHosting: { $first: '$isHosting' }, device: { $first: '$device' }, os: { $first: '$os' },
          utmCampaign: { $first: '$utmCampaign' }, utmSource: { $first: '$utmSource' },
          conversionType: { $max: '$conversionType' },
          durationSec: { $sum: '$durationSec' },
        } },
        { $sort: { lastSeen: -1 } },
        { $limit: 100 },
      ]),
      // device split (mobile/tablet/desktop)
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: { $ifNull: ['$device', ''] }, n: { $sum: 1 } } },
      ]),
      // OS split (Android/iOS/Windows/macOS/…)
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: { _id: { $ifNull: ['$os', ''] }, n: { $sum: 1 } } },
      ]),
      // daily visits + conversions time-series (for the line chart)
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
          visits: { $sum: 1 },
          signups: { $sum: { $cond: [{ $eq: ['$conversionType', 'signup'] }, 1, 0] } },
          paid: { $sum: { $cond: [{ $eq: ['$conversionType', 'paid'] }, 1, 0] } },
        } },
        { $sort: { _id: 1 } },
      ]),
      // geo split — top regions (city, country) by visits + conversions, with
      // averaged lat/lon so the map can plot a dot per city.
      Visit.aggregate([
        { $match: { createdAt: { $gte: since }, country: { $nin: ['', null] } } },
        { $group: {
          _id: { city: { $ifNull: ['$city', ''] }, country: { $ifNull: ['$country', ''] } },
          visits: { $sum: 1 },
          signups: { $sum: { $cond: [{ $eq: ['$conversionType', 'signup'] }, 1, 0] } },
          paid: { $sum: { $cond: [{ $eq: ['$conversionType', 'paid'] }, 1, 0] } },
          lat: { $avg: '$lat' },
          lon: { $avg: '$lon' },
        } },
        { $sort: { visits: -1 } },
        { $limit: 50 },
      ]),
      // timeline for the "requests over time" area chart — bucket granularity
      // adapts to the window: per-minute for <=24h, else per-hour.
      Visit.aggregate([
        { $match: { createdAt: { $gte: since } } },
        { $group: {
          _id: { $dateToString: {
            format: windowMs <= 24 * 36e5 ? '%H:%M' : '%m-%d %H:00',
            date: '$createdAt', timezone: 'Asia/Kolkata',
          } },
          visits: { $sum: 1 },
        } },
        { $sort: { _id: 1 } },
        { $limit: 500 },
      ]),
    ]);

    const uniqueVisitors = uniqueVisitorsAgg[0]?.n || 0;
    const conversions = signups + paidConversions;

    return res.status(200).json({
      success: true,
      data: {
        days,
        stages: {
          visits,
          uniqueVisitors,
          enquiries,
          signups,
          paid: paidConversions,
        },
        rates: {
          visitToSignup: uniqueVisitors ? +((signups / uniqueVisitors) * 100).toFixed(1) : 0,
          signupToPaid: signups ? +((paidConversions / signups) * 100).toFixed(1) : 0,
          visitToPaid: uniqueVisitors ? +((paidConversions / uniqueVisitors) * 100).toFixed(2) : 0,
        },
        byCampaign: byCampaign.map((c) => ({
          campaign: c._id || '(direct / none)',
          source: c.source || '',
          visits: c.visits,
          signups: c.signups,
          paid: c.paid,
        })),
        totalConversions: conversions,
        recentVisits: recentVisits.map((v) => ({
          ip: v.ip || '',
          location: [v.city, v.country].filter(Boolean).join(', ') || '',
          isp: v.isp || '',
          isMobile: !!v.isMobile,
          isProxy: !!v.isProxy,
          isHosting: !!v.isHosting,
          device: v.device || '',
          os: v.os || '',
          campaign: v.utmCampaign || '(direct)',
          source: v.utmSource || '',
          converted: v.conversionType || '',
          count: v.count || 1,        // how many times this visitor loaded the page
          at: v.lastSeen,             // most recent visit
          firstAt: v.firstSeen,
          anonId: v._id || '',        // for the per-lead drill-down
          durationSec: v.durationSec || 0,
        })),
        byDevice: byDevice.map((d) => ({ name: d._id || 'unknown', value: d.n })),
        byOs: byOs.map((o) => ({ name: o._id || 'unknown', value: o.n })),
        daily: daily.map((d) => ({ date: d._id, visits: d.visits, signups: d.signups, paid: d.paid })),
        byGeo: byGeo.map((g) => ({
          location: [g._id.city, g._id.country].filter(Boolean).join(', ') || g._id.country || 'Unknown',
          city: g._id.city || '',
          country: g._id.country || '',
          visits: g.visits, signups: g.signups, paid: g.paid,
          lat: (typeof g.lat === 'number') ? g.lat : null,
          lon: (typeof g.lon === 'number') ? g.lon : null,
        })),
        timeline: timeline.map((t) => ({ t: t._id, visits: t.visits })),
      },
    });
  } catch (error) {
    console.error('SuperAdmin funnel error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch funnel.' });
  }
};

/**
 * GET /api/v1/superadmin/overview
 * Full platform overview: API logs, email/WA usage, DB stats.
 * Superadmin only.
 */
export const getOverview = async (req, res) => {
  try {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59);

    // ── DB Collection Stats ──────────────────────────────────────────────────
    const [
      totalUsers, totalOrgs, totalInvoices, totalMeetings,
      totalTasks, totalProjects, totalClients, totalActivityLogs,
      totalEnquiries, newEnquiries, premiumEnquiries,
    ] = await Promise.all([
      User.countDocuments(),
      Organization.countDocuments(),
      Invoice.countDocuments(),
      Meeting.countDocuments(),
      Task.countDocuments(),
      Project.countDocuments(),
      Client.countDocuments(),
      ActivityLog.countDocuments(),
      Enquiry.countDocuments(),
      Enquiry.countDocuments({ status: 'new' }),
      Enquiry.countDocuments({ source: 'premium_feature' }),
    ]);

    // ── MongoDB native DB + collection stats ─────────────────────────────────
    const db = mongoose.connection.db;
    const [dbStats, collectionNames] = await Promise.all([
      db.command({ dbStats: 1, scale: 1024 }), // sizes in KB
      db.listCollections().toArray(),
    ]);

    const collectionStats = await Promise.all(
      collectionNames.map(async (col) => {
        try {
          const stats = await db.command({ collStats: col.name, scale: 1024 });
          return {
            name: col.name,
            count: stats.count,
            sizeKB: Math.round(stats.size),
            avgObjSizeBytes: Math.round(stats.avgObjSize || 0),
            totalIndexSizeKB: Math.round(stats.totalIndexSize),
            indexes: stats.nindexes,
          };
        } catch {
          return { name: col.name, count: 0, sizeKB: 0, avgObjSizeBytes: 0, totalIndexSizeKB: 0, indexes: 0 };
        }
      })
    );
    collectionStats.sort((a, b) => b.sizeKB - a.sizeKB);

    // ── Email Usage ──────────────────────────────────────────────────────────
    const [emailToday, emailThisMonth, emailLastMonth, emailFailed] = await Promise.all([
      ActivityLog.countDocuments({ type: 'email', success: true, createdAt: { $gte: startOfDay } }),
      ActivityLog.countDocuments({ type: 'email', success: true, createdAt: { $gte: startOfMonth } }),
      ActivityLog.countDocuments({ type: 'email', success: true, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } }),
      ActivityLog.countDocuments({ type: 'email', success: false, createdAt: { $gte: startOfMonth } }),
    ]);

    // ── WhatsApp Usage ───────────────────────────────────────────────────────
    const waDaily = getDailyCount(); // in-memory: { date, count, limit }
    const [waThisMonth, waLastMonth, waFailed] = await Promise.all([
      ActivityLog.countDocuments({ type: 'whatsapp', success: true, createdAt: { $gte: startOfMonth } }),
      ActivityLog.countDocuments({ type: 'whatsapp', success: true, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } }),
      ActivityLog.countDocuments({ type: 'whatsapp', success: false, createdAt: { $gte: startOfMonth } }),
    ]);

    // ── API Activity (last 24h) ──────────────────────────────────────────────
    const [apiToday, apiErrors, recentLogs] = await Promise.all([
      ActivityLog.countDocuments({ type: 'api', createdAt: { $gte: startOfDay } }),
      ActivityLog.countDocuments({ type: 'api', success: false, createdAt: { $gte: startOfDay } }),
      ActivityLog.find({ type: 'api' })
        .sort({ createdAt: -1 })
        .limit(50)
        .select('method path statusCode userEmail userRole ip durationMs createdAt success'),
    ]);

    // ── Monthly API volume (last 6 months) ───────────────────────────────────
    const monthlyApi = [];
    for (let i = 5; i >= 0; i--) {
      const mStart = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const mEnd = new Date(now.getFullYear(), now.getMonth() - i + 1, 0, 23, 59, 59);
      const [apiCount, emailCount, waCount] = await Promise.all([
        ActivityLog.countDocuments({ type: 'api', createdAt: { $gte: mStart, $lte: mEnd } }),
        ActivityLog.countDocuments({ type: 'email', success: true, createdAt: { $gte: mStart, $lte: mEnd } }),
        ActivityLog.countDocuments({ type: 'whatsapp', success: true, createdAt: { $gte: mStart, $lte: mEnd } }),
      ]);
      monthlyApi.push({
        month: mStart.toLocaleString('en-IN', { month: 'short', year: '2-digit' }),
        api: apiCount,
        emails: emailCount,
        whatsapp: waCount,
      });
    }

    // ── Top endpoints (today) ─────────────────────────────────────────────────
    const topEndpoints = await ActivityLog.aggregate([
      { $match: { type: 'api', createdAt: { $gte: startOfDay } } },
      { $group: { _id: { method: '$method', path: '$path' }, count: { $sum: 1 }, avgMs: { $avg: '$durationMs' } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]);

    // ── Recent enquiries (all sources) ──────────────────────────────────────
    const recentEnquiries = await Enquiry.find()
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    // ── Per-superadmin breakdown (paid clients) ───────────────────────────────
    // Group all orgs by their owning superadmin
    const orgs = await Organization.find()
      .select('name superadminId parentOrgId')
      .populate('superadminId', 'name email')
      .lean();

    // Build map: superadminId → list of orgIds
    const saOrgMap = {}; // key: superadminId string
    for (const org of orgs) {
      const key = org.superadminId?._id?.toString() || 'unassigned';
      if (!saOrgMap[key]) {
        saOrgMap[key] = {
          superadmin: org.superadminId
            ? { id: org.superadminId._id, name: org.superadminId.name, email: org.superadminId.email }
            : null,
          orgIds: [],
          orgs: [],
        };
      }
      saOrgMap[key].orgIds.push(org._id);
      saOrgMap[key].orgs.push({ orgId: org._id, name: org.name, isMaster: !org.parentOrgId });
    }

    // For each superadmin group: fetch DB counts + API activity across all their orgIds
    const superadminBreakdown = await Promise.all(
      Object.values(saOrgMap).map(async (group) => {
        const orgIds = group.orgIds;

        // DB record counts across all orgs of this superadmin
        const [users, meetings, invoices, tasks, projects, clients] = await Promise.all([
          User.countDocuments({ organizationId: { $in: orgIds } }),
          Meeting.countDocuments({ organizationId: { $in: orgIds } }),
          Invoice.countDocuments({ organizationId: { $in: orgIds } }),
          Task.countDocuments({ organizationId: { $in: orgIds } }),
          Project.countDocuments({ organizationId: { $in: orgIds } }),
          Client.countDocuments({ organizationId: { $in: orgIds } }),
        ]);

        // API activity: today + this month + this month errors
        const [apiToday, apiThisMonth, apiErrors] = await Promise.all([
          ActivityLog.countDocuments({ type: 'api', organizationId: { $in: orgIds }, createdAt: { $gte: startOfDay } }),
          ActivityLog.countDocuments({ type: 'api', organizationId: { $in: orgIds }, createdAt: { $gte: startOfMonth } }),
          ActivityLog.countDocuments({ type: 'api', success: false, organizationId: { $in: orgIds }, createdAt: { $gte: startOfMonth } }),
        ]);

        // Email + WhatsApp usage this month
        const [emailsThisMonth, waThisMonth] = await Promise.all([
          ActivityLog.countDocuments({ type: 'email', success: true, organizationId: { $in: orgIds }, createdAt: { $gte: startOfMonth } }),
          ActivityLog.countDocuments({ type: 'whatsapp', success: true, organizationId: { $in: orgIds }, createdAt: { $gte: startOfMonth } }),
        ]);

        return {
          superadmin: group.superadmin,
          orgs: group.orgs,
          db: { users, meetings, invoices, tasks, projects, clients },
          api: { today: apiToday, thisMonth: apiThisMonth, errorsThisMonth: apiErrors },
          email: { thisMonth: emailsThisMonth },
          whatsapp: { thisMonth: waThisMonth },
        };
      })
    );

    return res.status(200).json({
      success: true,
      data: {
        db: {
          users: totalUsers,
          organizations: totalOrgs,
          invoices: totalInvoices,
          meetings: totalMeetings,
          tasks: totalTasks,
          projects: totalProjects,
          clients: totalClients,
          activityLogs: totalActivityLogs,
          enquiries: totalEnquiries,
          // MongoDB native stats
          native: {
            totalCollections: dbStats.collections,
            totalDocuments: dbStats.objects,
            dataSizeKB: Math.round(dbStats.dataSize),
            storageSizeKB: Math.round(dbStats.storageSize),
            indexSizeKB: Math.round(dbStats.indexSize),
            avgObjSizeBytes: Math.round(dbStats.avgObjSize || 0),
          },
          collections: collectionStats,
        },
        email: {
          today: emailToday,
          thisMonth: emailThisMonth,
          lastMonth: emailLastMonth,
          failedThisMonth: emailFailed,
          // Brevo free tier: 300/day, 9000/month
          dailyLimit: 300,
          monthlyLimit: 9000,
        },
        whatsapp: {
          today: waDaily.count,
          dailyLimit: waDaily.limit,
          thisMonth: waThisMonth,
          lastMonth: waLastMonth,
          failedThisMonth: waFailed,
        },
        api: {
          today: apiToday,
          errorsToday: apiErrors,
          recentLogs,
          monthly: monthlyApi,
          topEndpoints: topEndpoints.map((e) => ({
            method: e._id.method,
            path: e._id.path,
            count: e.count,
            avgMs: Math.round(e.avgMs || 0),
          })),
        },
        superadminBreakdown,
        enquiries: {
          total: totalEnquiries,
          new: newEnquiries,
          premium: premiumEnquiries,
          recent: recentEnquiries,
        },
        location: getLocationUsage(),
      },
    });
  } catch (error) {
    console.error('SuperAdmin overview error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch overview.' });
  }
};

/**
 * PATCH /api/v1/superadmin/accounts/:id/block
 * Toggle block/unblock a superadmin account.
 * Blocking sets isActive=false on the superadmin AND all users in their org tree.
 * Unblocking restores isActive=true for all of them.
 * product_owner only.
 */
export const blockSuperadmin = async (req, res) => {
  try {
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found.' });
    if (target.role !== 'superadmin') return res.status(400).json({ success: false, error: 'Target must be a superadmin account.' });

    const newActive = !target.isActive;

    // Find all orgs owned by this superadmin
    const orgs = await Organization.find({ superadminId: target._id }).select('_id').lean();
    const orgIds = orgs.map((o) => o._id);

    // Toggle superadmin + all members across their org tree
    await User.updateMany(
      { $or: [{ _id: target._id }, { organizationId: { $in: orgIds } }] },
      { isActive: newActive }
    );

    return res.status(200).json({
      success: true,
      data: { isActive: newActive },
      message: newActive ? 'Account unblocked.' : 'Account blocked. All users in this org tree cannot log in.',
    });
  } catch (error) {
    console.error('blockSuperadmin error:', error);
    return res.status(500).json({ success: false, error: 'Failed to update account status.' });
  }
};

/**
 * DELETE /api/v1/superadmin/accounts/:id
 * Permanently delete a superadmin and ALL data belonging to their org tree.
 * Deletes: Users, Organizations, Clients, Projects, Tasks, Invoices, Meetings,
 *          ActivityLogs, Categories, Subscription, WhatsappFeature, Purchase records.
 * product_owner only. Cannot delete product_owner accounts.
 */
export const deleteSuperadminAccount = async (req, res) => {
  try {
    const target = await User.findById(req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'User not found.' });
    if (target.role !== 'superadmin') return res.status(400).json({ success: false, error: 'Target must be a superadmin account.' });

    // Find all orgs owned by this superadmin
    const orgs = await Organization.find({ superadminId: target._id }).select('_id').lean();
    const orgIds = orgs.map((o) => o._id);

    // Delete all org-scoped data in parallel
    await Promise.all([
      User.deleteMany({ $or: [{ _id: target._id }, { organizationId: { $in: orgIds } }] }),
      Organization.deleteMany({ superadminId: target._id }),
      Client.deleteMany({ organizationId: { $in: orgIds } }),
      Project.deleteMany({ organizationId: { $in: orgIds } }),
      Task.deleteMany({ organizationId: { $in: orgIds } }),
      Invoice.deleteMany({ organizationId: { $in: orgIds } }),
      Meeting.deleteMany({ organizationId: { $in: orgIds } }),
      ActivityLog.deleteMany({ organizationId: { $in: orgIds } }),
      Category.deleteMany({ organizationId: { $in: orgIds } }),
      Subscription.deleteMany({ userId: target._id }),
      WhatsappFeature.deleteMany({ superadminId: target._id }),
      Purchase.deleteMany({ userId: target._id }),
    ]);

    return res.status(200).json({
      success: true,
      message: 'Superadmin account and all associated data permanently deleted.',
    });
  } catch (error) {
    console.error('deleteSuperadminAccount error:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete account.' });
  }
};

/**
 * GET /api/v1/superadmin/logs?type=api|email|whatsapp&page=1&limit=50
 */
export const getLogs = async (req, res) => {
  try {
    const { type, page = 1, limit = 50, success, startDate, endDate } = req.query;
    const filter = {};
    if (type) filter.type = type;
    if (success !== undefined) filter.success = success === 'true';

    // Never surface the product owner's own activity in this table — the PO is
    // the one reading it, so their dashboard polling (/superadmin/*) is noise.
    // Filtered here too (not just at write time) so existing historical rows
    // are hidden as well.
    filter.userRole = { $ne: 'product_owner' };
    filter.path = { $not: /^\/api\/v1\/superadmin/ };

    // Optional date-range filter on createdAt. Omitting both = ALL TIME.
    const createdAt = {};
    if (startDate) {
      const start = new Date(startDate);
      if (!isNaN(start)) createdAt.$gte = start;
    }
    if (endDate) {
      const end = new Date(endDate);
      if (!isNaN(end)) createdAt.$lte = end;
    }
    if (Object.keys(createdAt).length) filter.createdAt = createdAt;

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [logs, total] = await Promise.all([
      ActivityLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      ActivityLog.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        logs,
        pagination: {
          total,
          page: parseInt(page),
          pages: Math.ceil(total / parseInt(limit)),
          limit: parseInt(limit),
        },
      },
    });
  } catch (error) {
    console.error('SuperAdmin logs error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch logs.' });
  }
};

/**
 * GET /api/v1/superadmin/payments?status=paid|pending|failed&page=1&limit=20
 * Returns Purchase records (payments from landing page). Product owner only.
 */
export const getPayments = async (req, res) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const filter = {};
    if (status) filter.status = status;

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [purchases, total] = await Promise.all([
      Purchase.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)).lean(),
      Purchase.countDocuments(filter),
    ]);

    const [totalRevenue, paidCount, pendingCount, failedCount] = await Promise.all([
      Purchase.aggregate([{ $match: { status: 'paid' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
      Purchase.countDocuments({ status: 'paid' }),
      Purchase.countDocuments({ status: 'pending' }),
      Purchase.countDocuments({ status: 'failed' }),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        purchases,
        summary: {
          totalRevenue: totalRevenue[0]?.total || 0,
          paid: paidCount,
          pending: pendingCount,
          failed: failedCount,
        },
        pagination: {
          total,
          page: parseInt(page),
          pages: Math.ceil(total / parseInt(limit)),
          limit: parseInt(limit),
        },
      },
    });
  } catch (error) {
    console.error('SuperAdmin payments error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch payment records.' });
  }
};

/**
 * DELETE /api/v1/superadmin/payments
 * Bulk-delete Purchase records by status. Product owner only.
 *   ?status=pending,failed   → delete those statuses (default: pending,failed)
 *   ?id=<purchaseId>         → delete a single purchase
 * Refuses to delete 'paid' records unless explicitly listed (guards against
 * wiping real revenue by accident).
 */
export const deletePayments = async (req, res) => {
  try {
    const { id } = req.query;

    if (id) {
      const doc = await Purchase.findByIdAndDelete(id).lean();
      if (!doc) return res.status(404).json({ success: false, error: 'Purchase not found.' });
      const summary = await purchaseSummary();
      emitAdmin('admin:payments', summary);
      return res.status(200).json({ success: true, data: { deletedCount: 1, summary } });
    }

    const requested = String(req.query.status || 'pending,failed')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => ['pending', 'failed', 'paid'].includes(s));
    if (!requested.length) {
      return res.status(400).json({ success: false, error: 'No valid status to delete. Use pending,failed,paid.' });
    }

    const result = await Purchase.deleteMany({ status: { $in: requested } });
    const summary = await purchaseSummary();
    emitAdmin('admin:payments', summary);
    return res.status(200).json({ success: true, data: { deletedCount: result.deletedCount, statuses: requested, summary } });
  } catch (error) {
    console.error('SuperAdmin deletePayments error:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete payment records.' });
  }
};

// Shared payment-summary aggregate (used by delete + socket pushes).
async function purchaseSummary() {
  const [totalRevenue, paid, pending, failed, total] = await Promise.all([
    Purchase.aggregate([{ $match: { status: 'paid' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
    Purchase.countDocuments({ status: 'paid' }),
    Purchase.countDocuments({ status: 'pending' }),
    Purchase.countDocuments({ status: 'failed' }),
    Purchase.countDocuments({}),
  ]);
  return { totalRevenue: totalRevenue[0]?.total || 0, paid, pending, failed, total };
}
