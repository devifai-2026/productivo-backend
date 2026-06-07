import DailyLog from '../models/DailyLog.js';
import Task from '../models/Task.js';
import Meeting from '../models/Meeting.js';
import AttendanceEntry from '../models/AttendanceEntry.js';

// Validate a YYYY-MM-DD string and return [startOfDay, endOfDay) Date bounds (server-local).
function dayBounds(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const start = new Date(`${date}T00:00:00`);
  const end = new Date(`${date}T23:59:59.999`);
  if (isNaN(start.getTime())) return null;
  return { start, end };
}

/**
 * GET /api/v1/daily-log/:date  (YYYY-MM-DD)
 * Returns the user's log for that day (creating an empty one on the fly) plus an
 * aggregate of everything else happening that day: tasks due, meetings, attendance.
 */
export const getByDate = async (req, res) => {
  try {
    const { date } = req.params;
    const bounds = dayBounds(date);
    if (!bounds) return res.status(400).json({ success: false, error: 'Invalid date. Use YYYY-MM-DD.' });

    const userId = req.user._id;
    const organizationId = req.user.organizationId || null;

    // Get-or-create the personal log (upsert so the page always has a doc to edit).
    const log = await DailyLog.findOneAndUpdate(
      { userId, date },
      { $setOnInsert: { userId, date, organizationId } },
      { new: true, upsert: true }
    ).lean();

    // ── Aggregate the day ──
    const [tasksDue, meetings, attendance] = await Promise.all([
      // Tasks due that day that are relevant to this user: assigned to them, or
      // unassigned (so a task you created without picking an assignee still surfaces —
      // the Task model has no `createdBy`, so "unassigned" is the only creator signal).
      Task.find({
        organizationId,
        dueDate: { $gte: bounds.start, $lte: bounds.end },
        $or: [
          { assignees: userId },
          { assignees: { $size: 0 } },
        ],
      })
        .select('title status priority dueDate projectId')
        .populate('projectId', 'name')
        .sort({ priority: -1 })
        .lean(),

      // Meetings scheduled that day in the org
      Meeting.find({
        organizationId,
        scheduledAt: { $gte: bounds.start, $lte: bounds.end },
      })
        .select('title scheduledAt status meetLink')
        .sort({ scheduledAt: 1 })
        .lean(),

      // The user's attendance row for that date (string date key)
      AttendanceEntry.findOne({ userId, date }).select('totalDurationMs loginAt sessions').lean(),
    ]);

    // Total time logged = completed sessions (totalDurationMs) + any session
    // currently in progress (loginAt set, not yet clocked out → not in the sum).
    let attendanceMs = 0;
    let firstLoginAt = null;
    if (attendance) {
      attendanceMs = attendance.totalDurationMs || 0;
      if (attendance.loginAt) attendanceMs += Math.max(0, Date.now() - new Date(attendance.loginAt).getTime());
      firstLoginAt =
        attendance.loginAt || attendance.sessions?.[0]?.startAt || null;
    }

    return res.json({
      success: true,
      data: {
        log,
        aggregate: {
          tasksDue,
          meetings,
          attendance: attendance
            ? { durationMs: attendanceMs, loginAt: firstLoginAt }
            : null,
        },
      },
    });
  } catch (error) {
    console.error('getByDate error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to load daily log.' });
  }
};

/**
 * PATCH /api/v1/daily-log/:date
 * Body may contain: journal, mood, highlights (partial update of scalar fields).
 */
export const updateLog = async (req, res) => {
  try {
    const { date } = req.params;
    if (!dayBounds(date)) return res.status(400).json({ success: false, error: 'Invalid date.' });

    const set = {};
    for (const k of ['journal', 'mood', 'highlights']) {
      if (req.body[k] !== undefined) set[k] = req.body[k];
    }

    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $set: set, $setOnInsert: { userId: req.user._id, date, organizationId: req.user.organizationId || null } },
      { new: true, upsert: true }
    ).lean();

    return res.json({ success: true, data: log });
  } catch (error) {
    console.error('updateLog error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to update log.' });
  }
};

// ── Todos ──

export const addTodo = async (req, res) => {
  try {
    const { date } = req.params;
    const text = (req.body.text || '').trim();
    if (!dayBounds(date) || !text) return res.status(400).json({ success: false, error: 'date and text are required.' });

    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $push: { todos: { text, done: false } }, $setOnInsert: { userId: req.user._id, date, organizationId: req.user.organizationId || null } },
      { new: true, upsert: true }
    ).lean();
    return res.status(201).json({ success: true, data: log });
  } catch (error) {
    console.error('addTodo error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to add todo.' });
  }
};

export const toggleTodo = async (req, res) => {
  try {
    const { date, todoId } = req.params;
    const log = await DailyLog.findOne({ userId: req.user._id, date });
    if (!log) return res.status(404).json({ success: false, error: 'Log not found.' });
    const todo = log.todos.id(todoId);
    if (!todo) return res.status(404).json({ success: false, error: 'Todo not found.' });
    todo.done = !todo.done;
    todo.doneAt = todo.done ? new Date() : null;
    await log.save();
    return res.json({ success: true, data: log.toObject() });
  } catch (error) {
    console.error('toggleTodo error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to toggle todo.' });
  }
};

export const deleteTodo = async (req, res) => {
  try {
    const { date, todoId } = req.params;
    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $pull: { todos: { _id: todoId } } },
      { new: true }
    ).lean();
    return res.json({ success: true, data: log });
  } catch (error) {
    console.error('deleteTodo error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to delete todo.' });
  }
};

// ── Notes ──

export const addNote = async (req, res) => {
  try {
    const { date } = req.params;
    const text = (req.body.text || '').trim();
    if (!dayBounds(date) || !text) return res.status(400).json({ success: false, error: 'date and text are required.' });
    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $push: { notes: { text } }, $setOnInsert: { userId: req.user._id, date, organizationId: req.user.organizationId || null } },
      { new: true, upsert: true }
    ).lean();
    return res.status(201).json({ success: true, data: log });
  } catch (error) {
    console.error('addNote error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to add note.' });
  }
};

export const deleteNote = async (req, res) => {
  try {
    const { date, noteId } = req.params;
    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $pull: { notes: { _id: noteId } } },
      { new: true }
    ).lean();
    return res.json({ success: true, data: log });
  } catch (error) {
    console.error('deleteNote error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to delete note.' });
  }
};

/**
 * GET /api/v1/daily-log/:date/carry-over-preview
 * Returns unfinished todos from the most recent PRIOR day that had any, so the UI
 * can offer to carry them forward.
 */
export const carryOverPreview = async (req, res) => {
  try {
    const { date } = req.params;
    if (!dayBounds(date)) return res.status(400).json({ success: false, error: 'Invalid date.' });
    const prev = await DailyLog.findOne({
      userId: req.user._id,
      date: { $lt: date },
      'todos.done': false,
    })
      .sort({ date: -1 })
      .lean();
    const pending = (prev?.todos || []).filter((t) => !t.done);
    return res.json({ success: true, data: { fromDate: prev?.date || null, todos: pending.map((t) => t.text) } });
  } catch (error) {
    console.error('carryOverPreview error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to load carry-over.' });
  }
};

/**
 * POST /api/v1/daily-log/:date/carry-over
 * Copies the given todo texts into the day's log (deduped against existing).
 * Body: { texts: string[] }
 */
export const carryOver = async (req, res) => {
  try {
    const { date } = req.params;
    if (!dayBounds(date)) return res.status(400).json({ success: false, error: 'Invalid date.' });
    const texts = Array.isArray(req.body.texts) ? req.body.texts.map((t) => String(t).trim()).filter(Boolean) : [];
    if (!texts.length) return res.status(400).json({ success: false, error: 'No todos to carry over.' });

    const log = await DailyLog.findOneAndUpdate(
      { userId: req.user._id, date },
      { $setOnInsert: { userId: req.user._id, date, organizationId: req.user.organizationId || null } },
      { new: true, upsert: true }
    );
    const existing = new Set(log.todos.map((t) => t.text.toLowerCase()));
    for (const text of texts) {
      if (!existing.has(text.toLowerCase())) log.todos.push({ text, done: false });
    }
    await log.save();
    return res.json({ success: true, data: log.toObject() });
  } catch (error) {
    console.error('carryOver error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to carry over todos.' });
  }
};

/**
 * GET /api/v1/daily-log?from=YYYY-MM-DD&to=YYYY-MM-DD
 * List the user's logs in a date range (for a calendar/streak view).
 */
export const listRange = async (req, res) => {
  try {
    const { from, to } = req.query;
    const filter = { userId: req.user._id };
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = from;
      if (to) filter.date.$lte = to;
    }
    // One small doc per day, so even multi-year ranges (summary "last year" /
    // "lifetime") are cheap. Allow an optional ?limit override, capped for safety.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 2000, 1), 5000);
    const logs = await DailyLog.find(filter).select('date journal todos notes mood highlights updatedAt').sort({ date: -1 }).limit(limit).lean();
    return res.json({ success: true, data: logs });
  } catch (error) {
    console.error('listRange error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to list logs.' });
  }
};
