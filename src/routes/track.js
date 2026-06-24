import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { recordVisit, recordClicks, recordSignupEvent, recordDuration } from '../controllers/trackController.js';

const router = Router();

// Public endpoint — cap per IP so it can't be spammed into a write flood.
const visitLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5-minute window
  max: 30, // 30 visit pings per 5 min per IP is plenty for a real browser
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKeyGenerator,
});

// Clicks are batched, so allow a higher cap than visits.
const clickLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 120, // batches of clicks; generous for an active session
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKeyGenerator,
});

router.post('/visit', visitLimiter, recordVisit);
router.post('/click', clickLimiter, recordClicks);
router.post('/signup-event', clickLimiter, recordSignupEvent);
router.post('/duration', clickLimiter, recordDuration);

export default router;
