import mongoose from 'mongoose';

// Single shared Google OAuth token, persisted in Mongo so it survives restarts/redeploys
// and is consistent across all server processes (Hostinger runs multiple workers — a
// per-process .google-tokens.json file caused flapping). Keyed by a fixed `key`.
const googleTokenSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    access_token: { type: String, default: '' },
    refresh_token: { type: String, default: '' },
    scope: { type: String, default: '' },
    token_type: { type: String, default: '' },
    expiry_date: { type: Number, default: 0 },
  },
  { timestamps: true }
);

const GoogleToken = mongoose.model('GoogleToken', googleTokenSchema);
export default GoogleToken;
