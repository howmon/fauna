import { describe, expect, it } from 'vitest';
import { createManagedShellProfile } from '../server/lib/managed-shell-profile.js';

describe('managed shell profile', () => {
  it('shares one normalized environment and adds only CI for verification', () => {
    const profile = createManagedShellProfile({
      baseEnv: { PATH: '/usr/bin', BASE: 'yes' },
      augmentedPath: '/custom/bin:/usr/bin:/custom/bin',
      extraEnv: { TOKEN: 'present' },
      homeDir: '/Users/tester',
      username: 'tester',
      isWin: false,
    });

    expect(profile.env.PATH).toBe('/custom/bin:/usr/bin:/Users/tester/.bun/bin');
    expect(profile.env).toMatchObject({ BASE: 'yes', TOKEN: 'present', HOME: '/Users/tester', USER: 'tester' });
    expect(profile.verificationEnv).toEqual({ ...profile.env, CI: '1' });
    expect(Object.isFrozen(profile.env)).toBe(true);
  });
});