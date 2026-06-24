/**
 * Lightweight User-Agent parser — derives device type + OS without a dependency.
 * Returns { device: 'mobile'|'tablet'|'desktop', os: 'Android'|'iOS'|'Windows'|'macOS'|'Linux'|'' }.
 */
export function parseUA(ua = '') {
  const s = String(ua);

  // OS
  let os = '';
  if (/iPhone|iPad|iPod/i.test(s)) os = 'iOS';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Windows NT/i.test(s)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(s)) os = 'macOS';
  else if (/Linux/i.test(s)) os = 'Linux';

  // Device type
  let device = 'desktop';
  if (/iPad/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s)) || /Tablet/i.test(s)) {
    device = 'tablet';
  } else if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(s)) {
    device = 'mobile';
  }

  return { device, os };
}

export default parseUA;
