import type { NextConfig } from 'next';

/**
 * Host names `next dev` serves its dev resources to besides localhost. It refuses its HMR socket
 * to any other origin, and a page whose socket is refused never hydrates: every form stays as the
 * server rendered it. A console opened through another host name (Tailscale, a LAN address) sets
 * APP_URL to that origin for sign-in, so its host is allowed here. Production ignores the list.
 */
export function devOrigins(env: Record<string, string | undefined> = process.env): string[] {
  if (!env.APP_URL || !URL.canParse(env.APP_URL)) return [];
  const { hostname } = new URL(env.APP_URL);
  return hostname === 'localhost' ? [] : [hostname];
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  allowedDevOrigins: devOrigins(),
  // No next/image optimiser: sharp is not installed (pnpm-workspace.yaml), and the OpenNext build
  // deploys no image function (WP-603).
  images: { unoptimized: true },
};

export default nextConfig;
