import mongoose from 'mongoose';

/**
 * Signup-funnel step events for the CRM signup page. Lets us see where people
 * drop off: page loaded -> email submitted -> OTP requested -> OTP verified
 * -> org setup -> completed.
 *
 * Capped collection so it stays bounded.
 */
const signupEventSchema = new mongoose.Schema(
  {
    anonId: { type: String, default: '', index: true },
    step: { type: String, default: '', index: true }, // page_view | email_submit | otp_requested | otp_verified | completed | error
    email: { type: String, default: '' },              // optional, once known
    detail: { type: String, default: '' },             // e.g. error message
    ip: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
  },
  {
    capped: { size: 20 * 1024 * 1024, max: 100000 },
    versionKey: false,
  }
);

signupEventSchema.index({ step: 1, createdAt: -1 });

export default mongoose.model('SignupEvent', signupEventSchema);
