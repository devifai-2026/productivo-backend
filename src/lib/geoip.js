/**
 * Reusable IP → geo lookup (city-level), shared by visit tracking and enquiries.
 * Primary: ip-api.com (free, ~45 req/min, no monthly cap).
 * Fallback: ipwho.is (free, no key) when ip-api fails or rate-limits.
 * Best-effort — returns null on any failure; callers must handle that.
 */

async function lookupIpApi(ip) {
  try {
    const res = await fetch(
      `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,lat,lon,isp,mobile,proxy,hosting`,
      { signal: AbortSignal.timeout(4000) }
    );
    const g = await res.json();
    if (g?.status !== 'success') return null;
    return {
      city: g.city || '', region: g.regionName || '', country: g.country || '',
      lat: typeof g.lat === 'number' ? g.lat : null,
      lon: typeof g.lon === 'number' ? g.lon : null,
      isp: g.isp || '', isMobile: !!g.mobile, isProxy: !!g.proxy, isHosting: !!g.hosting,
    };
  } catch {
    return null;
  }
}

async function lookupIpWho(ip) {
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, { signal: AbortSignal.timeout(4000) });
    const g = await res.json();
    if (!g || g.success === false) return null;
    return {
      city: g.city || '', region: g.region || '', country: g.country || '',
      lat: typeof g.latitude === 'number' ? g.latitude : null,
      lon: typeof g.longitude === 'number' ? g.longitude : null,
      isp: g.connection?.isp || g.connection?.org || '',
      isMobile: false, isProxy: false, isHosting: false,
    };
  } catch {
    return null;
  }
}

/**
 * Look up geo for an IP. Skips private/empty IPs. Returns the geo object or null.
 */
export async function geoLookup(ip) {
  if (!ip || ip === '::1' || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.')) {
    return null;
  }
  let geo = await lookupIpApi(ip);
  if (!geo) geo = await lookupIpWho(ip);
  return geo;
}

export default geoLookup;
