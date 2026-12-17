const ALLOWED_HOSTS = new Set([
  'caffeloja.com',
  'www.caffeloja.com',
  'localhost:3000',
  '127.0.0.1:3000',
]);

/**
 * Returns a trusted base URL for building email verification, password reset,
 * and Stripe return URLs, preventing Origin-header phishing injection.
 */
export function getTrustedAppUrl(request) {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');

  const originHeader = request?.headers?.get?.('origin');
  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        (ALLOWED_HOSTS.has(parsed.host.toLowerCase()) ||
          parsed.host.toLowerCase().endsWith('.vercel.app'))
      ) {
        return `${parsed.protocol}//${parsed.host}`;
      }
    } catch {
      // Ignore malformed origin header
    }
  }

  return configured || 'https://caffeloja.com';
}
