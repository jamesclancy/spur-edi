import { themeScript } from '@spur/ui';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { ZodJitless } from '../components/zod-jitless';
import './globals.css';

export const metadata: Metadata = { title: { default: 'Spur', template: '%s · Spur' } };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // proxy.ts puts the CSP script nonce on every request (R-06); reading it renders per request.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Applies the stored or system theme before first paint (REQ-WEB-007). */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="antialiased">
        <ZodJitless />
        {children}
      </body>
    </html>
  );
}
