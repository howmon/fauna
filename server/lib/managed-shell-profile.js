import os from 'os';
import path from 'path';

function uniquePathEntries(value) {
  const seen = new Set();
  return String(value || '')
    .split(path.delimiter)
    .filter(entry => entry && !seen.has(entry) && seen.add(entry));
}

export function createManagedShellProfile({
  baseEnv = process.env,
  augmentedPath = null,
  extraEnv = {},
  homeDir = os.homedir(),
  username = os.userInfo().username,
  isWin = false,
} = {}) {
  const pathValue = uniquePathEntries([
    augmentedPath || baseEnv.PATH,
    path.join(homeDir, '.bun', 'bin'),
  ].filter(Boolean).join(path.delimiter)).join(path.delimiter);

  const env = Object.freeze({
    ...baseEnv,
    ...extraEnv,
    ...(pathValue ? { PATH: pathValue } : {}),
    HOME: homeDir,
    USER: username,
    ...(isWin ? {} : { SHELL: '/bin/zsh', TERM: 'xterm-256color' }),
  });

  return Object.freeze({
    env,
    verificationEnv: Object.freeze({ ...env, CI: '1' }),
  });
}
