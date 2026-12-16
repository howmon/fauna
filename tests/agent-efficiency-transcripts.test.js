import fs from 'fs';
import path from 'path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'url';
import { ActionResultCache } from '../server/lib/action-result-cache.js';
import { createManagedShellProfile } from '../server/lib/managed-shell-profile.js';
import { SessionActionLimiter } from '../server/lib/session-action-limiter.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent-efficiency-transcripts.json'), 'utf8'));
const rendererSource = fs.readFileSync(path.join(root, 'public/js/chat.js'), 'utf8');

describe('agent efficiency transcript gates', () => {
  for (const fixture of fixtures) {
    it(fixture.id, () => {
      if (fixture.kind === 'status') {
        const context = {};
        const end = rendererSource.indexOf('// Keywords that suggest');
        vm.runInNewContext(rendererSource.slice(0, end), context);
        const intent = context.classifyTurnIntent(fixture.message);
        expect(intent).toBe('status');
        expect(context.turnAllowsPlanContinuation(intent)).toBe(false);
        return;
      }

      if (fixture.kind === 'cache') {
        const cache = new ActionResultCache();
        let executions = 0;
        for (let index = 0; index < fixture.calls; index++) {
          const cached = cache.get('fixture-project', fixture.tool, { path: '/tmp/log' });
          if (cached === null) {
            executions++;
            cache.set('fixture-project', fixture.tool, { path: '/tmp/log' }, 'result');
          }
        }
        expect(executions).toBe(fixture.expectedExecutions);
        return;
      }

      if (fixture.kind === 'shell-profile') {
        const profile = createManagedShellProfile({ baseEnv: { PATH: '/usr/bin' }, homeDir: '/tmp/home' });
        expect(profile.verificationEnv.PATH).toBe(profile.env.PATH);
        return;
      }

      let now = 100;
      const limiter = new SessionActionLimiter({ maxActions: fixture.initialLimit || 1, now: () => now });
      if (fixture.kind === 'reservation') {
        limiter.reserve('fixture-session').reservation.release();
        expect(limiter.timestamps.get('fixture-session') || []).toHaveLength(fixture.expectedRecordedActions);
        return;
      }

      for (let index = 0; index < fixture.initialLimit; index++) {
        limiter.reserve('fixture-session').reservation.record();
        now++;
      }
      expect(limiter.reserve('fixture-session').admitted).toBe(false);
      limiter.allowMore('fixture-session');
      for (let index = 0; index < fixture.additionalActions; index++) {
        limiter.reserve('fixture-session').reservation.record();
      }
      expect(limiter.timestamps.get('fixture-session')).toHaveLength(fixture.expectedRecordedActions);
    });
  }
});