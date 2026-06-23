import axios from 'axios';
import crypto from 'crypto';
import env from '../config/env.js';

function requireConfig() {
  if (!env.cashfreeAppId || !env.cashfreeSecretKey) {
    throw new Error('Cashfree not configured. Set CASHFREE_APP_ID and CASHFREE_SECRET_KEY.');
  }
}

function headers() {
  return {
    'x-api-version': env.cashfreeApiVersion,
    'x-client-id': env.cashfreeAppId,
    'x-client-secret': env.cashfreeSecretKey,
    'Content-Type': 'application/json',
  };
}

// Normalize to a Cashfree-accepted format.
// Accepts: 10 bare digits, OR 12 digits starting with "91" (drops the prefix).
// Rejects everything else with a clear message — never silently truncate.
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) throw new Error('Phone number is required.');
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  throw new Error(
    `Phone must be 10 digits (or +91 followed by 10 digits). You entered ${digits.length} digits.`
  );
}

/**
 * Create an Order (Cashfree Orders API — POST /orders).
 * This is the core PG product (no special approval needed, unlike Payment Links).
 * Returns { orderId, paymentSessionId, status, raw }.
 *
 * The frontend uses `paymentSessionId` with the Cashfree Checkout JS SDK
 * (cashfree.checkout({ paymentSessionId })) to open the hosted checkout.
 */
export async function createOrder({
  orderId,
  amount,
  note,
  customerId,
  customerName,
  customerEmail,
  customerPhone,
  returnUrl,
  notifyUrl,
}) {
  requireConfig();

  const body = {
    order_id: orderId,
    order_amount: Number(amount),
    order_currency: 'INR',
    customer_details: {
      customer_id: String(customerId),
      customer_name: customerName,
      customer_email: customerEmail,
      customer_phone: normalizePhone(customerPhone),
    },
    order_meta: {
      // return_url: customer lands here after payment (we append order_id for context).
      return_url: returnUrl,
      notify_url: notifyUrl,
    },
    order_note: note,
  };

  const { data } = await axios.post(`${env.cashfreeBaseUrl}/orders`, body, {
    headers: headers(),
    timeout: 15000,
  });

  return {
    orderId: data.order_id,
    paymentSessionId: data.payment_session_id,
    status: data.order_status, // ACTIVE / PAID / EXPIRED / ...
    raw: data,
  };
}

/**
 * Fetch the current state of an Order (status + amount).
 * GET /orders/{order_id}
 */
export async function getOrder(orderId) {
  requireConfig();
  const { data } = await axios.get(
    `${env.cashfreeBaseUrl}/orders/${encodeURIComponent(orderId)}`,
    { headers: headers(), timeout: 15000 }
  );
  return data; // includes order_status: ACTIVE | PAID | EXPIRED | ...
}

/**
 * Fetch payments made against an Order (to grab cf_payment_id + payment_status).
 * GET /orders/{order_id}/payments
 */
export async function getOrderPayments(orderId) {
  requireConfig();
  const { data } = await axios.get(
    `${env.cashfreeBaseUrl}/orders/${encodeURIComponent(orderId)}/payments`,
    { headers: headers(), timeout: 15000 }
  );
  return Array.isArray(data) ? data : [];
}

/**
 * Verify a Cashfree webhook signature.
 * Signature = base64(HMAC-SHA256(secret, timestamp + rawBody))
 */
export function verifyWebhookSignature({ rawBody, timestamp, signature }) {
  if (!rawBody || !timestamp || !signature) return false;
  try {
    const payload = `${timestamp}${rawBody}`;
    const expected = crypto
      .createHmac('sha256', env.cashfreeSecretKey)
      .update(payload)
      .digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export default {
  createOrder,
  getOrder,
  getOrderPayments,
  verifyWebhookSignature,
};
