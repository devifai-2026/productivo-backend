import WaMessage from '../models/WaMessage.js';
import ConversationStatus from '../models/ConversationStatus.js';
import Client from '../models/Client.js';
import {
  sendMessage,
  sendDocument,
  sendTemplate,
  exchangeToken,
  markMessageRead,
  getDailyCount,
  downloadMedia,
  downloadMediaBuffer,
} from '../services/whatsappService.js';
import { isWhatsappEnabledForOrg } from '../services/whatsappFeatureService.js';
import * as wabridge from '../services/wabridgeService.js';
import { uploadFile } from '../services/storageService.js';
import env from '../config/env.js';

/**
 * Find a Client by phone number, tolerant of country-code/format differences.
 * Inbound `from` is full E.164 digits (e.g. 918777468277); clients are often stored
 * without the country code (8777468277) or with a leading 0. Matches whatsappNumber
 * OR phoneNumber in any of these forms.
 * @param {string} phone digits (with or without country code)
 * @returns {Promise<object|null>} lean Client doc
 */
export const findClientByPhone = async (phone) => {
  if (!phone) return null;
  const digits = String(phone).replace(/[^0-9]/g, '');
  const candidates = new Set([digits, `+${digits}`]);
  const local = digits.replace(/^91/, ''); // strip India country code
  if (local !== digits) {
    candidates.add(local);
    candidates.add(`+${local}`);
    candidates.add(`0${local}`);
    candidates.add(`91${local}`);
  } else {
    // stored without CC but lookup might be local → also try with CC
    candidates.add(`91${digits}`);
  }
  const list = [...candidates];
  return Client.findOne({
    $or: [{ whatsappNumber: { $in: list } }, { phoneNumber: { $in: list } }],
  }).lean();
};

// Download a WhatsApp media id and persist it to Google Drive; returns a public URL (or '' on failure).
const MEDIA_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'application/pdf': 'pdf' };
async function persistMedia(mediaId, kind = 'file', filenameHint = '') {
  try {
    const { buffer, mimeType } = await downloadMediaBuffer(mediaId);
    const ext = MEDIA_EXT[mimeType] || (mimeType.split('/')[1] || 'bin').split(';')[0];
    const name = filenameHint || `wa-${kind}-${mediaId}.${ext}`;
    const { url } = await uploadFile(buffer, name, mimeType, 'whatsapp-media');
    return { url, mimeType };
  } catch (e) {
    console.error(`persistMedia(${mediaId}) failed:`, e.response?.data?.error?.message || e.message);
    return { url: '', mimeType: '' };
  }
}

/**
 * Shared guard for all WhatsApp tab operations.
 * Returns 403 with a clear message if feature is locked or expired.
 */
async function guardWhatsappAccess(req, res) {
  const { enabled, reason } = await isWhatsappEnabledForOrg(req.user.organizationId);
  if (!enabled) {
    res.status(403).json({
      success: false,
      error: reason,
      code: 'WHATSAPP_FEATURE_LOCKED',
    });
    return false;
  }
  return true;
}

// Socket.io instance — set from server.js after startup
let _io = null;
export const setSocketIo = (io) => { _io = io; };

function emitToOrg(orgId, event, payload) {
  if (_io) _io.to(String(orgId)).emit(event, payload);
}

/**
 * Record an outbound WhatsApp message into the conversation thread and push it live.
 * Reusable from anywhere that sends (invoice/meeting addons, etc.) so the send shows
 * up in the chat UI. Safe to call after a successful WABridge/Meta send.
 *
 * @param {object} p
 * @param {string} p.organizationId
 * @param {string} p.phone           digits-only or +digits
 * @param {string} [p.text]          preview/body text shown in the bubble
 * @param {string} [p.type]          'text' | 'template' | 'document' | ...
 * @param {string} [p.waMessageId]
 * @param {object} [p.content]       full content override (else { text })
 */
export const recordOutbound = async ({ organizationId, phone, text = '', type = 'template', waMessageId = null, content = null }) => {
  try {
    // Normalize to full E.164 (add India CC for bare 10-digit) so conversations don't fork by format.
    let cleanPhone = String(phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length === 10) cleanPhone = `91${cleanPhone}`;
    const client = await findClientByPhone(cleanPhone);

    const waMsg = await WaMessage.create({
      waMessageId,
      organizationId: organizationId || client?.organizationId || env.whatsappOrgId || null,
      clientId: client?._id || null,
      phone: cleanPhone,
      senderName: 'You',
      direction: 'outbound',
      type,
      content: content || { text },
      status: 'sent',
      isRead: true,
      timestamp: new Date(),
    });

    const orgForRoom = waMsg.organizationId;
    await ConversationStatus.findOneAndUpdate(
      { phone: cleanPhone, organizationId: orgForRoom },
      {
        $set: {
          clientId: client?._id || null,
          organizationId: orgForRoom,
          displayName: client?.name || cleanPhone,
          lastMessageAt: new Date(),
          lastMessagePreview: text || `[${type}]`,
          lastMessageDirection: 'outbound',
        },
      },
      { upsert: true }
    );

    emitToOrg(orgForRoom, 'message:new', waMsg.toObject());
    return waMsg;
  } catch (e) {
    console.error('recordOutbound error:', e.message);
    return null;
  }
};

// ────────────────────────────────────────────────────────────
// WEBHOOK
// ────────────────────────────────────────────────────────────

/** GET /api/v1/whatsapp/webhook  — Meta verification handshake */
export const verifyWebhook = (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === env.waWebhookVerifyToken) {
    console.log('[WA Webhook] Verified ✓');
    return res.status(200).send(challenge);
  }
  console.warn('[WA Webhook] Verification failed — wrong token');
  return res.status(403).json({ error: 'Webhook verification failed' });
};

/** POST /api/v1/whatsapp/webhook  — Receive messages & status updates from Meta */
export const receiveWebhook = async (req, res) => {
  // Respond immediately — Meta expects < 20 s
  res.sendStatus(200);

  try {
    const body = req.body;
    if (body.object !== 'whatsapp_business_account') return;

    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field !== 'messages') continue;
        const value = change.value;
        const waPhoneId = value.metadata?.phone_number_id;

        // ── Delivery / read status updates ──
        for (const statusUpdate of value.statuses || []) {
          const updated = await WaMessage.findOneAndUpdate(
            { waMessageId: statusUpdate.id },
            { status: statusUpdate.status, updatedAt: new Date() },
            { new: true }
          );
          if (updated && _io) {
            emitToOrg(updated.organizationId, 'message:status', {
              waMessageId: statusUpdate.id,
              status: statusUpdate.status,
            });
          }
        }

        // ── Incoming messages ──
        for (const msg of value.messages || []) {
          const from        = msg.from; // digits-only phone (E.164 without +)
          const waMessageId = msg.id;
          const timestamp   = new Date(parseInt(msg.timestamp, 10) * 1000);
          const senderName  = value.contacts?.[0]?.profile?.name || from;

          let type    = msg.type || 'unknown';
          const content = {};

          switch (type) {
            case 'text':
              content.text = msg.text?.body || '';
              break;
            case 'document': {
              const id = msg.document?.id || '';
              const filename = msg.document?.filename || 'document';
              const { url } = id ? await persistMedia(id, 'doc', filename) : { url: '' };
              content.document = {
                id,
                url,
                filename,
                mimeType: msg.document?.mime_type || '',
                caption:  msg.document?.caption || '',
              };
              break;
            }
            case 'image': {
              const id = msg.image?.id || '';
              const { url } = id ? await persistMedia(id, 'image') : { url: '' };
              content.image = { id, url, caption: msg.image?.caption || '' };
              break;
            }
            case 'video':
            case 'audio':
            case 'voice':
            case 'sticker': {
              const node = msg[type] || {};
              const id = node.id || '';
              const { url, mimeType } = id ? await persistMedia(id, type) : { url: '', mimeType: '' };
              content.media = {
                id,
                url,
                mimeType: node.mime_type || mimeType || '',
                caption: node.caption || '',
                voice: type === 'voice' || node.voice === true,
              };
              break;
            }
            default:
              content.text = `[${type} message]`;
              type = 'unknown';
          }

          // Country-code-agnostic client match (whatsappNumber or phoneNumber).
          const client = await findClientByPhone(from);

          const clientId = client?._id || null;
          // Known client → their org. Unknown sender → the fixed WhatsApp org, so EVERY
          // conversation (known or not) is stored with an org and shows up in the UI.
          const organizationId = client?.organizationId || env.whatsappOrgId || null;

          // Save message
          const waMsg = await WaMessage.create({
            waMessageId,
            organizationId,
            clientId,
            phone: from,
            senderName,
            direction: 'inbound',
            type,
            content,
            status: 'delivered',
            isRead: false,
            timestamp,
          });

          // Upsert conversation status
          const preview = content.text || `[${type}]`;
          await ConversationStatus.findOneAndUpdate(
            { phone: from, organizationId },
            {
              $inc: { unreadCount: 1 },
              $set: {
                clientId,
                organizationId,
                displayName: senderName,
                lastMessageAt: timestamp,
                lastMessagePreview: preview,
                lastMessageDirection: 'inbound',
              },
            },
            { upsert: true, new: true }
          );

          // Send read receipt back to WhatsApp
          markMessageRead(waMessageId).catch(() => {});

          // Real-time push
          emitToOrg(organizationId, 'message:new', {
            ...waMsg.toObject(),
            senderName,
          });

          console.log(`[WA Webhook] Inbound from ${from}: "${preview.substring(0, 50)}"`);
        }
      }
    }
  } catch (err) {
    console.error('[WA Webhook] Processing error:', err.message);
  }
};

// ────────────────────────────────────────────────────────────
// CONVERSATIONS
// ────────────────────────────────────────────────────────────

/** GET /api/v1/whatsapp/conversations */
export const getConversations = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const { organizationId } = req.user;
    const conversations = await ConversationStatus.find({ organizationId })
      .populate('clientId', 'name email whatsappNumber phoneNumber countryCode')
      .sort({ lastMessageAt: -1 })
      .lean();

    // Safety net: for any conversation not yet linked to a client, try to match one
    // from the Client collection by phone (country-code-agnostic) and backfill it,
    // so saved contacts always show their name — even for fresh conversations.
    await Promise.all(
      conversations.map(async (c) => {
        if (c.clientId) return;
        const client = await findClientByPhone(c.phone);
        if (client) {
          c.clientId = { _id: client._id, name: client.name, email: client.email, whatsappNumber: client.whatsappNumber, phoneNumber: client.phoneNumber };
          if (!c.displayName || c.displayName === c.phone) c.displayName = client.name;
          // Persist so it sticks (don't await — fire and forget)
          ConversationStatus.updateOne({ _id: c._id }, { $set: { clientId: client._id, displayName: client.name } }).catch(() => {});
        }
      })
    );

    return res.json({ success: true, data: conversations });
  } catch (error) {
    console.error('getConversations error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch conversations.' });
  }
};

/** GET /api/v1/whatsapp/conversations/:phone/messages?page=1&limit=50 */
export const getMessages = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const { phone } = req.params;
    const page  = Math.max(1, parseInt(req.query.page  || '1',  10));
    const limit = Math.min(100, parseInt(req.query.limit || '50', 10));

    // Org-scope so one org can't read another org's messages for the same phone.
    const messages = await WaMessage.find({ phone, organizationId: req.user.organizationId })
      .sort({ timestamp: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    return res.json({ success: true, data: messages.reverse() });
  } catch (error) {
    console.error('getMessages error:', error);
    return res.status(500).json({ success: false, error: 'Failed to fetch messages.' });
  }
};

/** PATCH /api/v1/whatsapp/conversations/:phone/mark-read */
export const markConversationRead = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const { phone } = req.params;
    await WaMessage.updateMany(
      { phone, isRead: false, direction: 'inbound' },
      { $set: { isRead: true } }
    );
    await ConversationStatus.findOneAndUpdate(
      { phone, organizationId: req.user.organizationId },
      { $set: { unreadCount: 0, lastSeen: new Date() } }
    );
    return res.json({ success: true });
  } catch (error) {
    console.error('markConversationRead error:', error);
    return res.status(500).json({ success: false, error: 'Failed to mark as read.' });
  }
};

// ────────────────────────────────────────────────────────────
// SEND MESSAGES
// ────────────────────────────────────────────────────────────

/** POST /api/v1/whatsapp/conversations/:phone/send */
export const sendToPhone = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    let { phone } = req.params;
    phone = String(phone).replace(/[^0-9]/g, '');
    if (phone.length === 10) phone = `91${phone}`;
    const { type = 'text', message, documentUrl, caption, filename, templateName, languageCode, components } = req.body;

    let result;
    const content = {};

    switch (type) {
      case 'text':
        if (!message) return res.status(400).json({ success: false, error: 'message is required for text type.' });
        // Outbound goes through WABridge (our number lives in WABridge's WABA, not our Meta app).
        // Free-text only works inside the 24h customer-service window; otherwise WABridge errors
        // and the user should use a template instead.
        try {
          const out = await wabridge.sendText({ to: phone, message });
          result = { success: true, data: { messages: [{ id: out.messageId }] } };
        } catch (sendErr) {
          result = { success: false, error: sendErr.message };
        }
        content.text = message;
        break;

      case 'document':
        if (!documentUrl) return res.status(400).json({ success: false, error: 'documentUrl is required.' });
        result  = await sendDocument(phone, documentUrl, caption || '', filename || 'document.pdf');
        content.document = { url: documentUrl, caption: caption || '', filename: filename || 'document.pdf' };
        break;

      case 'template':
        if (!templateName) return res.status(400).json({ success: false, error: 'templateName is required.' });
        result  = await sendTemplate(phone, templateName, languageCode || 'en_US', components || []);
        content.template = { name: templateName, language: languageCode || 'en_US' };
        break;

      default:
        return res.status(400).json({ success: false, error: `Unsupported message type: ${type}` });
    }

    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }

    // Resolve client (country-code-agnostic)
    const client = await findClientByPhone(phone);

    const waMessageId = result.data?.messages?.[0]?.id || null;

    const waMsg = await WaMessage.create({
      waMessageId,
      organizationId: req.user.organizationId,
      clientId: client?._id || null,
      phone,
      senderName: 'You',
      direction: 'outbound',
      type,
      content,
      status: 'sent',
      isRead: true,
      timestamp: new Date(),
    });

    const preview = content.text || `[${type}]`;
    await ConversationStatus.findOneAndUpdate(
      { phone, organizationId: req.user.organizationId },
      {
        $set: {
          clientId: client?._id || null,
          organizationId: req.user.organizationId,
          displayName: client?.name || phone,
          lastMessageAt: new Date(),
          lastMessagePreview: preview,
          lastMessageDirection: 'outbound',
        },
      },
      { upsert: true }
    );

    emitToOrg(req.user.organizationId, 'message:new', waMsg.toObject());

    return res.status(201).json({ success: true, data: waMsg });
  } catch (error) {
    console.error('sendToPhone error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send message.' });
  }
};

// ────────────────────────────────────────────────────────────
// TOKEN MANAGEMENT
// ────────────────────────────────────────────────────────────

/** POST /api/v1/whatsapp/token/exchange  — exchange short-lived for long-lived token */
export const exchangeAccessToken = async (req, res) => {
  try {
    const { shortLivedToken } = req.body;
    if (!shortLivedToken) {
      return res.status(400).json({ success: false, error: 'shortLivedToken is required.' });
    }
    const result = await exchangeToken(shortLivedToken);
    if (!result.success) {
      return res.status(400).json({ success: false, error: result.error });
    }
    return res.json({ success: true, data: result.data });
  } catch (error) {
    console.error('exchangeAccessToken error:', error);
    return res.status(500).json({ success: false, error: 'Token exchange failed.' });
  }
};

/** GET /api/v1/whatsapp/stats — daily rate-limit status */
export const getStats = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const daily = getDailyCount();
    return res.json({ success: true, data: daily });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Failed to get stats.' });
  }
};

/**
 * GET /api/v1/whatsapp/media/:mediaId
 * Streams WhatsApp media (image/video/audio/voice/document) to the browser.
 * No JWT auth — <img>/<audio>/<video> tags can't send headers; media IDs are
 * opaque and only resolvable with our server-side token (same model as the Drive proxy).
 */
export const streamMedia = async (req, res) => {
  try {
    const { mediaId } = req.params;
    if (!/^\d+$/.test(mediaId)) {
      return res.status(400).json({ success: false, error: 'Invalid media id.' });
    }
    const { stream, mimeType } = await downloadMedia(mediaId);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=86400'); // media is immutable; cache a day
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); // allow <img>/<video>/<audio> cross-origin
    stream.on('error', (e) => {
      console.error('streamMedia pipe error:', e.message);
      if (!res.headersSent) res.status(502).end();
    });
    stream.pipe(res);
  } catch (error) {
    const msg = error.response?.data?.error?.message || error.message;
    console.error('streamMedia error:', msg);
    return res.status(502).json({ success: false, error: 'Failed to fetch media.' });
  }
};

/**
 * GET /api/v1/whatsapp/message-logs?direction=&status=&q=&page=&limit=
 * Full WaMessage log for the org — both directions, with delivery status.
 * Powers the "Webhook Logs" tab.
 */
export const getMessageLogs = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const { organizationId } = req.user;
    const page  = Math.max(1, parseInt(req.query.page  || '1',  10));
    const limit = Math.min(100, parseInt(req.query.limit || '30', 10));

    const filter = { organizationId };
    if (req.query.direction && ['inbound', 'outbound'].includes(req.query.direction)) {
      filter.direction = req.query.direction;
    }
    if (req.query.status) filter.status = req.query.status;
    if (req.query.q) {
      const rx = new RegExp(req.query.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ phone: rx }, { senderName: rx }, { 'content.text': rx }];
    }

    const [rows, total] = await Promise.all([
      WaMessage.find(filter)
        .populate('clientId', 'name')
        .sort({ timestamp: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      WaMessage.countDocuments(filter),
    ]);

    return res.json({ success: true, data: rows, total, page, limit });
  } catch (error) {
    console.error('getMessageLogs error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch message logs.' });
  }
};

// ────────────────────────────────────────────────────────────
// TEMPLATES (WABridge — used to start/re-open conversations)
// ────────────────────────────────────────────────────────────

/** GET /api/v1/whatsapp/templates — list approved WABridge templates for the picker */
export const getTemplates = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    const templates = await wabridge.listTemplates();
    // Only surface APPROVED templates — others can't be sent.
    const approved = templates.filter((t) => String(t.status).toUpperCase() === 'APPROVED');
    return res.json({ success: true, data: approved });
  } catch (error) {
    console.error('getTemplates error:', error.message);
    return res.status(500).json({ success: false, error: 'Failed to fetch templates.' });
  }
};

/**
 * POST /api/v1/whatsapp/conversations/:phone/send-template
 * Body: { templateId, variables?: string[] }
 * Sends a WABridge template and records it as an outbound message in the thread.
 */
export const sendTemplateToPhone = async (req, res) => {
  try {
    if (!(await guardWhatsappAccess(req, res))) return;
    let { phone } = req.params;
    phone = String(phone).replace(/[^0-9]/g, '');
    if (phone.length === 10) phone = `91${phone}`;
    const { templateId, variables = [] } = req.body;
    if (!templateId) {
      return res.status(400).json({ success: false, error: 'templateId is required.' });
    }

    let result;
    try {
      result = await wabridge.sendTemplate({ to: phone, templateId, variables });
    } catch (sendErr) {
      return res.status(400).json({ success: false, error: sendErr.message });
    }

    // Build a readable preview from the variables (the template body lives in WABridge).
    const preview = variables.length ? `[template] ${variables.join(' · ')}` : '[template]';

    const client = await findClientByPhone(phone);

    const waMsg = await WaMessage.create({
      waMessageId: result.messageId || null,
      organizationId: req.user.organizationId,
      clientId: client?._id || null,
      phone,
      senderName: 'You',
      direction: 'outbound',
      type: 'template',
      content: { text: preview, template: { name: String(templateId), language: '' } },
      status: 'sent',
      isRead: true,
      timestamp: new Date(),
    });

    await ConversationStatus.findOneAndUpdate(
      { phone, organizationId: req.user.organizationId },
      {
        $set: {
          clientId: client?._id || null,
          organizationId: req.user.organizationId,
          displayName: client?.name || phone,
          lastMessageAt: new Date(),
          lastMessagePreview: preview,
          lastMessageDirection: 'outbound',
        },
      },
      { upsert: true }
    );

    emitToOrg(req.user.organizationId, 'message:new', waMsg.toObject());

    return res.status(201).json({ success: true, data: waMsg });
  } catch (error) {
    console.error('sendTemplateToPhone error:', error);
    return res.status(500).json({ success: false, error: 'Failed to send template.' });
  }
};
