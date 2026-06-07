import mongoose from 'mongoose';

/**
 * Idempotency lock for scheduled jobs. A job acquires a lock keyed by
 * `${jobName}:${window}` (window = the time bucket it runs in, e.g. a date or
 * hour). The unique index means only ONE process can insert a given key — so
 * even if two server instances run the scheduler, a job fires its side effects
 * (emails, WhatsApp) exactly once per window.
 *
 * `expiresAt` + a TTL index auto-cleans old locks so the collection stays tiny.
 */
const cronLockSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    acquiredBy: { type: String, default: '' }, // pid/host for debugging
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// TTL: Mongo removes the doc shortly after expiresAt.
cronLockSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const CronLock = mongoose.model('CronLock', cronLockSchema);

/**
 * Try to acquire a one-shot lock. Returns true if THIS caller won the race
 * (and should do the work), false if another instance already holds it.
 * @param {string} key      unique per job+window, e.g. 'overdue-reminders:2026-06-07'
 * @param {number} ttlMs    how long the lock lives (default 23h — long enough that
 *                          a same-day rerun is blocked, short enough to self-clean)
 */
export async function acquireCronLock(key, ttlMs = 23 * 60 * 60 * 1000) {
  try {
    await CronLock.create({
      key,
      acquiredBy: `${process.pid}@${process.env.HOSTNAME || 'host'}`,
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false; // duplicate key → someone else holds it
    throw err;
  }
}

export default CronLock;
