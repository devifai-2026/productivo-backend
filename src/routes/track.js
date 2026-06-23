import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { recordVisit } from '../controllers/trackController.js';

const router = Router();

// Public endpoint — cap per IP so it can't be spammed into a write flood.
const visitLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5-minute window
  max: 30, // 30 visit pings per 5 min per IP is plenty for a real browser
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: ipKeyGenerator,
});

router.post('/visit', visitLimiter, recordVisit);

export default router;
