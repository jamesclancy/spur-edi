import { describe, expect, it } from 'vitest';
import { configItemHref, mappingVersionHref } from '../src/lib/config-paths';

describe('WP-520 AC3 per-item config paths', () => {
  it('REQ-WEB-003 Q-140 configItemHref gives the section 14 path for every kind', () => {
    expect(configItemHref('acme', 'partner', 'p1')).toBe('/t/acme/config/partners/p1');
    expect(configItemHref('acme', 'channel', 'c1')).toBe('/t/acme/config/channels/c1');
    expect(configItemHref('acme', 'route', 'r1')).toBe('/t/acme/config/routes/r1');
    expect(configItemHref('acme', 'rule', 't1')).toBe('/t/acme/config/translations/t1');
    expect(configItemHref('acme', 'codeList', 'l1')).toBe('/t/acme/config/code-lists/l1');
    expect(configItemHref('acme', 'grammar', 'g1')).toBe('/t/acme/config/grammars/g1');
    expect(configItemHref('acme', 'mapping', 'm1')).toBe('/t/acme/config/mappings/m1');
  });

  it('REQ-WEB-003 Q-140 configItemHref URI-encodes tenant and id segments', () => {
    expect(configItemHref('ac me', 'route', 'r 1/2?x#y')).toBe(
      '/t/ac%20me/config/routes/r%201%2F2%3Fx%23y',
    );
  });

  it('REQ-WEB-003 CR-020 mappingVersionHref opens one version of a mapping', () => {
    expect(mappingVersionHref('t', 'm1', 3)).toBe('/t/t/config/mappings/m1?version=3');
    expect(mappingVersionHref('acme', 'm/1', 12)).toBe('/t/acme/config/mappings/m%2F1?version=12');
    expect(configItemHref('acme', 'mapping', 'm1', { version: 2 })).toBe(
      '/t/acme/config/mappings/m1?version=2',
    );
  });
});
