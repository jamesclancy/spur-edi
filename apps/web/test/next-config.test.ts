import { describe, expect, it } from 'vitest';
import nextConfig, { devOrigins } from '../next.config';

// `next dev` refuses its HMR socket to origins it does not know; a page that cannot open it never
// hydrates, so a console opened through Tailscale or a LAN address showed every form empty.
describe('next dev allowed origins', () => {
  it('REQ-WEB-001 allows the APP_URL host so a console opened through it hydrates', () => {
    expect(devOrigins({ APP_URL: 'https://spur-dev.tail1234.ts.net' })).toEqual([
      'spur-dev.tail1234.ts.net',
    ]);
    expect(devOrigins({ APP_URL: 'http://127.0.0.1:3100' })).toEqual(['127.0.0.1']);
  });

  it('REQ-WEB-001 adds nothing for localhost, which next dev always allows, or no APP_URL', () => {
    expect(devOrigins({ APP_URL: 'http://localhost:3000' })).toEqual([]);
    expect(devOrigins({})).toEqual([]);
    expect(devOrigins({ APP_URL: 'not a url' })).toEqual([]);
  });

  it('REQ-WEB-001 the console config passes the list to next dev', () => {
    expect(nextConfig.allowedDevOrigins).toEqual(devOrigins());
  });
});
