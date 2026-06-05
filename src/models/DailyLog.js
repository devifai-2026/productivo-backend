import mongoose from 'mongoose';

// A personal, private day-wise log: one document per user per calendar day.
// `date` is a local YYYY-MM-DD string (same convention as AttendanceEntry) so a
// day is unambiguous regardless of timezone math.

const todoSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 500 },
    done: { type: Boolean, default: false },
    doneAt: { type: Date, default: null },
    // True when auto-carried from a previous day by the 7am cron — shown as priority.
    carriedOver: { type: Boolean, default: false },
    carriedFrom: { type: String, default: null }, // original YYYY-MM-DD
  },
  { timestamps: true }
);

const noteSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, trim: true, maxlength: 5000 },
  },
  { timestamps: true }
);

const dailyLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    date: { type: String, required: true }, // YYYY-MM-DD (local)

    journal: { type: String, default: '', maxlength: 20000 }, // free-form day entry
    mood: { type: String, default: '' },        // optional emoji/word
    highlights: { type: String, default: '' },  // optional one-line "win of the day"

    todos: { type: [todoSchema], default: [] },
    notes: { type: [noteSchema], default: [] },
  },
  { timestamps: true }
);

// One log per user per day.
dailyLogSchema.index({ userId: 1, date: 1 }, { unique: true });

const DailyLog = mongoose.model('DailyLog', dailyLogSchema);
export default DailyLog;
