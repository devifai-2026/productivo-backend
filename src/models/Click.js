import mongoose from 'mongoose';

/**
 * A single click on a tracked page, for the first-party heatmap.
 * Coordinates are stored as PERCENTAGES of the viewport (0–100), not raw pixels,
 * so they align across screen sizes when bucketed by device width.
 *
 * Capped collection: bounded size so click volume can never grow unbounded.
 * (~200k recent clicks; oldest roll off automatically.)
 */
const clickSchema = new mongoose.Schema(
  {
    anonId: { type: String, default: '', index: true },
    path: { type: String, default: '/', index: true },
    xPct: { type: Number, default: 0 },   // 0–100, horizontal % of viewport
    yPct: { type: Number, default: 0 },   // 0–100, vertical % of document
    viewportW: { type: Number, default: 0 },
    device: { type: String, default: '' }, // mobile | tablet | desktop
    label: { type: String, default: '' },  // text/label of the clicked element (e.g. "Get Started")
    createdAt: { type: Date, default: Date.now },
  },
  {
    capped: { size: 50 * 1024 * 1024, max: 200000 }, // ~50MB / 200k docs
    versionKey: false,
  }
);

clickSchema.index({ path: 1, device: 1, createdAt: -1 });

export default mongoose.model('Click', clickSchema);
