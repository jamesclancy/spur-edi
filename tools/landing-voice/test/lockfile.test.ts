import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// WP-1006 AC5 and AC6 (CR-178 section 9, Q-1257): the voice runtime is the only new dependency.
// No eSpeak NG or phonemizer package, no FFmpeg build and no Kokoro, StyleTTS 2, Piper or misaki
// package reaches the lockfile; FFmpeg stays the developer's system binary.
const lockfile = readFileSync(
  fileURLToPath(new URL('../../../pnpm-lock.yaml', import.meta.url)),
  'utf8',
);
const packages = [...lockfile.matchAll(/^ {2}'?(@?[^@\s'][^@\s']*)@[^:\s]+'?:$/gm)].map(
  (m) => m[1] ?? '',
);

describe('the lockfile', () => {
  it('WP-1006 AC5 AC6 holds no phonemizer, eSpeak, FFmpeg or TTS inference package', () => {
    expect(packages.length).toBeGreaterThan(100);
    const banned = packages.filter((name) =>
      /espeak|phonemi[sz]er|ffmpeg|kokoro|styletts|piper|misaki/i.test(name),
    );
    expect(banned).toEqual([]);
  });

  it('WP-1006 AC6 holds onnxruntime-web, the voice runtime', () => {
    expect(packages).toContain('onnxruntime-web');
  });
});
