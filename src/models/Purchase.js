import mongoose from 'mongoose';

const purchaseSchema = new mongoose.Schema({
  name:            { type: String, required: true, trim: true },
  email:           { type: String, required: true, trim: true, lowercase: true },
  phone:           { type: String, required: true, trim: true },
  plan:            { type: String, default: 'Pro' },
  amount:          { type: Number, default: 1499 },
  currency:        { type: String, default: 'INR' },
  // 'new_lead' = landing page upgrade, 'whatsapp_addon' = WA feature addon purchase
  type:            { type: String, default: 'new_lead' },
  // For addon purchases: which features this purchase unlocks
  addonFeatures:   { type: [String], default: [] },
  addonBundle:     { type: Boolean, default: false },
  status:          { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending' },
  // Linked user (superadmin) for in-app upgrade flow
  userId:          { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // Cashfree fields (Orders API — POST /orders)
  cashfreeOrderId:          { type: String, default: '', index: true }, // our order_id (unique per Purchase)
  cashfreePaymentSessionId: { type: String, default: '' },              // session id for the Checkout SDK
  cashfreePaymentId:        { type: String, default: '' },              // cf_payment_id from webhook
  cashfreeOrderStatus:      { type: String, default: '' },              // ACTIVE / PAID / EXPIRED / TERMINATED
  // Legacy Payment-Link fields (kept for historical purchases; no longer written)
  cashfreeLinkId:    { type: String, default: '', index: true },
  cashfreeLinkStatus:{ type: String, default: '' },
  paymentUrl:        { type: String, default: '' },
  // Email
  invoiceEmailSent:  { type: Boolean, default: false },
  addonActivated:    { type: Boolean, default: false },
  // Ad attribution: the landing-page visitor cookie that initiated this purchase
  anonId:            { type: String, default: '' },
}, { timestamps: true });

export default mongoose.model('Purchase', purchaseSchema);
