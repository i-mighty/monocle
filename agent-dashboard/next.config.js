/** @type {import('next').NextConfig} */

// Sent on every route. frame-ancestors stops other sites from framing the app
// (clickjacking); the dashboard is never meant to be embedded.
// script-src 'self' is production-only: every executable script is a same-origin
// /_next chunk (__NEXT_DATA__ and JSON-LD are data blocks), but `next dev` needs eval.
const csp = [
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  ...(process.env.NODE_ENV === 'production' ? ["script-src 'self'"] : []),
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: csp },
  { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

module.exports = nextConfig;
