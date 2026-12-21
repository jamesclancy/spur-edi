import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusBadge, type StatusTone } from '../src/status-badge.tsx';

afterEach(cleanup);

describe('REQ-WEB-007 StatusBadge', () => {
  it.each<StatusTone>(['neutral', 'info', 'success', 'warning', 'danger'])(
    'REQ-WEB-007 StatusBadge %s shows the status as text, not colour alone',
    (tone) => {
      render(<StatusBadge tone={tone}>Status {tone}</StatusBadge>);
      const badge = screen.getByText(`Status ${tone}`);
      expect(badge.getAttribute('data-tone')).toBe(tone);
      expect(badge.querySelector('[aria-hidden="true"]')?.textContent).not.toBe('');
    },
  );
});
