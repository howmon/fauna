export const V8_SAFETY_FLAGS = [
  '--jitless',
  '--disable-optimizing-compilers',
  '--no-concurrent-recompilation',
  '--no-concurrent-sparkplug',
  '--no-maglev-build-code-on-background',
  '--no-maglev-deopt-data-on-background',
  '--no-maglev-destroy-on-background',
].join(' ');

export const V8_SAFETY_MODE = 'jitless';

export function installV8SafetyFlags(commandLine) {
  if (!commandLine || typeof commandLine.appendSwitch !== 'function') {
    throw new TypeError('Electron commandLine is required');
  }
  commandLine.appendSwitch('js-flags', V8_SAFETY_FLAGS);
  return V8_SAFETY_MODE;
}