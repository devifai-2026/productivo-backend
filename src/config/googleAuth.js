import { google } from 'googleapis';
import env from './env.js';
import GoogleToken from '../models/GoogleToken.js';

let oauth2Client = null;

// In-memory cache of the latest token, kept in sync with Mongo. Used so the
// synchronous getGoogleAuthClient() can seed credentials without awaiting.
let cachedToken = null;

/**
 * Load the shared Google token from Mongo (source of truth across all processes).
 * Falls back to the env refresh_token if nothing is stored yet.
 */
export async function loadTokenFromDb() {
  try {
    const doc = await GoogleToken.findOne({ key: 'default' }).lean();
    if (doc && doc.refresh_token) {
      cachedToken = {
        access_token: doc.access_token || undefined,
        refresh_token: doc.refresh_token,
        scope: doc.scope || undefined,
        token_type: doc.token_type || undefined,
        expiry_date: doc.expiry_date || undefined,
      };
      if (oauth2Client) oauth2Client.setCredentials(cachedToken);
      return cachedToken;
    }
  } catch (e) {
    console.error('[Google Auth] loadTokenFromDb failed:', e.message);
  }
  return null;
}

/**
 * Persist the token to Mongo (shared + durable) and update the in-memory cache.
 * Never lets a refresh-less update wipe the stored refresh_token.
 */
async function saveTokenToDb(tokens) {
  try {
    const existing = await GoogleToken.findOne({ key: 'default' }).lean();
    const refresh_token = tokens.refresh_token || existing?.refresh_token || env.googleRefreshToken || '';
    const merged = {
      key: 'default',
      access_token: tokens.access_token ?? existing?.access_token ?? '',
      refresh_token,
      scope: tokens.scope ?? existing?.scope ?? '',
      token_type: tokens.token_type ?? existing?.token_type ?? '',
      expiry_date: tokens.expiry_date ?? existing?.expiry_date ?? 0,
    };
    await GoogleToken.findOneAndUpdate({ key: 'default' }, { $set: merged }, { upsert: true });
    cachedToken = {
      access_token: merged.access_token || undefined,
      refresh_token: merged.refresh_token,
      scope: merged.scope || undefined,
      token_type: merged.token_type || undefined,
      expiry_date: merged.expiry_date || undefined,
    };
    if (oauth2Client) oauth2Client.setCredentials(cachedToken);
  } catch (error) {
    console.error('[Google Auth] Failed to save tokens to DB:', error.message);
  }
}

/**
 * Get or create the shared OAuth2 client. Synchronous — seeds from the in-memory
 * cache (or env refresh_token) immediately. Call loadTokenFromDb() at startup to
 * hydrate the cache from Mongo.
 */
export const getGoogleAuthClient = () => {
  if (oauth2Client) return oauth2Client;

  oauth2Client = new google.auth.OAuth2(
    env.googleClientId,
    env.googleClientSecret,
    env.googleRedirectUri
  );

  oauth2Client.setCredentials(cachedToken || { refresh_token: env.googleRefreshToken });

  // When googleapis auto-refreshes, persist the new tokens to Mongo.
  oauth2Client.on('tokens', (tokens) => {
    saveTokenToDb(tokens).catch(() => {});
  });

  return oauth2Client;
};

/**
 * Persist tokens obtained from the OAuth callback (exchange of `code`).
 * Exported so the callback route can store the fresh refresh_token in Mongo.
 */
export const persistTokens = async (tokens) => {
  await saveTokenToDb(tokens);
  getGoogleAuthClient().setCredentials(cachedToken);
};

/**
 * Proactively refresh the access token. Always reloads the latest refresh_token
 * from Mongo first, so every process uses the same live credential (no flapping).
 */
export const refreshAccessToken = async () => {
  try {
    await loadTokenFromDb();              // pull the newest refresh_token from the shared store
    const client = getGoogleAuthClient();
    if (cachedToken) client.setCredentials(cachedToken);

    const { credentials } = await client.refreshAccessToken();
    await saveTokenToDb(credentials);

    console.log('[Google Auth] Access token refreshed successfully');
    return { success: true };
  } catch (error) {
    console.error('[Google Auth] Token refresh failed:', error.message);
    if (error.message.includes('invalid_grant') || error.message.includes('expired or revoked')) {
      console.error('GOOGLE REFRESH TOKEN INVALID — re-authorize via /api/v1/auth/google');
    }
    return { success: false, error: error.message.includes('invalid_grant') ? 'invalid_grant' : error.message };
  }
};

/** Check token health (refreshes if needed). */
export const checkTokenHealth = async () => {
  return refreshAccessToken();
};

export default { getGoogleAuthClient, refreshAccessToken, checkTokenHealth, loadTokenFromDb, persistTokens };
