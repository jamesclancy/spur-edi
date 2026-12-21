import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MARKDOWN_MAX_LENGTH, Markdown, parseMarkdown, safeHref } from '../src/markdown.tsx';

afterEach(cleanup);

describe('REQ-GRM-015 sanitised Markdown', () => {
  it('REQ-GRM-015 renders paragraphs, emphasis, code, lists and safe links', () => {
    const { container } = render(
      <Markdown
        source={
          'A **subset** of *ORDERS* with `BGM`.\n\n- one\n- two\n\n1. first\n\nSee [UNECE](https://unece.org/x).'
        }
      />,
    );
    expect(container.querySelector('strong')?.textContent).toBe('subset');
    expect(container.querySelector('em')?.textContent).toBe('ORDERS');
    expect(container.querySelector('code')?.textContent).toBe('BGM');
    expect(container.querySelectorAll('ul li')).toHaveLength(2);
    expect(container.querySelectorAll('ol li')).toHaveLength(1);
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://unece.org/x');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('REQ-GRM-015 a <script> in a description is shown as text, never executed', () => {
    const hostile = 'Hi <script>window.__pwned = 1</script> <img src=x onerror="alert(1)">';
    const { container } = render(<Markdown source={hostile} />);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('<script>');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('REQ-GRM-015 a javascript: link is not linked', () => {
    const { container } = render(
      <Markdown
        source={'[click](javascript:alert(1)) and [d](data:text/html,x) and <javascript:x>'}
      />,
    );
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('click');
  });

  it('REQ-GRM-015 only http, https and mailto links are allowed', () => {
    expect(safeHref('https://a.test/x')).toBe('https://a.test/x');
    expect(safeHref('mailto:ops@a.test')).toBe('mailto:ops@a.test');
    expect(safeHref(' JavaScript:alert(1)')).toBeNull();
    expect(safeHref('java\tscript:alert(1)')).toBeNull();
    expect(safeHref('/relative')).toBeNull();
    expect(safeHref('vbscript:x')).toBeNull();
  });

  it('REQ-GRM-015 descriptions are cut at 4,000 characters', () => {
    const blocks = parseMarkdown('x'.repeat(MARKDOWN_MAX_LENGTH + 50));
    const text = JSON.stringify(blocks);
    expect(text).not.toContain('x'.repeat(MARKDOWN_MAX_LENGTH + 1));
    expect(text).toContain('…');
  });

  it('REQ-GRM-015 fenced code keeps its text verbatim', () => {
    const { container } = render(<Markdown source={'```\n**not bold** <b>\n```'} />);
    expect(container.querySelector('pre')?.textContent).toBe('**not bold** <b>');
    expect(container.querySelector('strong')).toBeNull();
  });
});
