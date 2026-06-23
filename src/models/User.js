import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      maxlength: 100,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: {
      type: String,
      required: [true, 'Password is required'],
    },
    mpinHash: {
      type: String,
      default: null,
    },
    role: {
      type: String,
      enum: ['product_owner', 'superadmin', 'org_admin', 'employee'],
      default: 'employee',
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      default: null,
    },
    avatar: {
      type: String,
      default: null,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    whatsapp: {
      type: String,
      default: null,
    },
    // Profile phone number — set once by user, further changes require superadmin approval
    phoneNumber: {
      type: String,
      default: null,
      trim: true,
    },
    // Once the superadmin approves a change request, this is set to (now + 24h);
    // the user can update phoneNumber while this is in the future.
    phoneEditUntil: {
      type: Date,
      default: null,
    },
    biometricEnabled: {
      type: Boolean,
      default: false,
    },
    mpinEnabled: {
      type: Boolean,
      default: false,
    },
    resetOtp: {
      type: String,
      default: null,
    },
    resetOtpExpiry: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

userSchema.index({ organizationId: 1 });
// Unique phone number across all users — but only among users who actually have
// one. A plain `sparse` index still indexes explicitly-stored `null`s (our default
// is null), so the 2nd phone-less user collided with E11000. A PARTIAL index keyed
// on `$type: string` indexes real phone numbers only and ignores null/absent.
userSchema.index(
  { phoneNumber: 1 },
  { unique: true, partialFilterExpression: { phoneNumber: { $type: 'string' } } }
);

const User = mongoose.model('User', userSchema);

export default User;
