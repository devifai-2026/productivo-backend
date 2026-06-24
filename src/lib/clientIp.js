/**
 * Resolve the REAL client IP behind a CDN + nginx/CloudPanel stack.
 *
 * `req.ip` with `trust proxy: 1` only strips ONE hop, so with multiple proxies
 * in front it returns a datacenter/proxy IP, not the visitor. The original
 * client is the FIRST public address in the X-Forwarded-For chain
 * (client, proxy1, proxy2, ...).
 */

function isPrivate(ip) {
  if (!ip) return true;
  return (
    ip === '::1' ||
    ip.startsWith('10.') ||
    ip.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    ip.startsWith('127.') ||
    ip.startsWith('fc') || ip.startsWith('fd') || // IPv6 unique-local
    ip.startsWith('fe80') // IPv6 link-local
  );
}

export function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) {
    const chain = String(xff).split(',').map((s) => s.trim()).filter(Boolean);
    // First public IP in the chain = the original client.
    const real = chain.find((ip) => !isPrivate(ip));
    if (real) return real;
    if (chain[0]) return chain[0];
  }
  return req.ip || req.socket?.remoteAddress || '';
}

export default clientIp;
