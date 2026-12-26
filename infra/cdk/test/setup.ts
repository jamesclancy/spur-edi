import { afterAll } from 'vitest';
import { removeSynthDirs } from './synth.ts';

// Each test file synthesizes into temp directories; they go when the file is done.
afterAll(removeSynthDirs);
