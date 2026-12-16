import { describe, expect, it } from 'vitest';
import {
  installV8SafetyFlags,
  V8_SAFETY_FLAGS,
  V8_SAFETY_MODE,
} from '../lib/v8-runtime-guard.js';
import fs from 'node:fs';

describe('V8 runtime guard', () => {
  it('installs the safe compiler flags without relaunching', () => {
    const calls = [];
    expect(installV8SafetyFlags({ appendSwitch: (...args) => calls.push(args) })).toBe(V8_SAFETY_MODE);
    expect(calls).toEqual([['js-flags', V8_SAFETY_FLAGS]]);
    expect(V8_SAFETY_FLAGS).toContain('--jitless');
    expect(V8_SAFETY_FLAGS).toContain('--disable-optimizing-compilers');
    expect(V8_SAFETY_FLAGS).toContain('--no-concurrent-recompilation');
  });

  it('does not exit or relaunch during packaged startup', () => {
    const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
    expect(main).not.toContain('buildV8SafetyRelaunchArgs');
    expect(main).not.toContain('app.relaunch(');
    expect(main).not.toContain('app.exit(0)');
  });
});