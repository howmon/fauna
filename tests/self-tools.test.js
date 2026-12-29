import { afterAll, describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { executeSelfTool, isSelfTool, SELF_TOOL_DEFS } from '../self-tools.js';

it('describes substeps as milestone updates rather than per-action narration', () => {
  const substep = SELF_TOOL_DEFS.find(tool => tool.function.name === 'fauna_substep');
  expect(substep.function.description).toContain('milestone changes');
  expect(substep.function.description).toContain('do not call this before individual reads');
});
import { readEvents } from '../lib/run-ledger.js';

// Mock memory-store
vi.mock('../memory-store.js', () => ({
  remember: vi.fn(() => ({ ok: true, id: 'mock-id' })),
  recall: vi.fn(() => [{ id: '1', text: 'recalled fact', category: 'fact' }]),
  forget: vi.fn(() => ({ ok: true })),
}));

// Mock project-manager
vi.mock('../project-manager.js', () => ({
  createProject: vi.fn(() => ({ id: 'proj-1', name: 'Test Project' })),
  getProjectList: vi.fn(() => [{ id: 'proj-1', name: 'Test Project' }]),
}));

describe('self-tools', () => {
  it('preserves dependencies across updates and refuses premature progress before changing coverage', async () => {
    const context = { sendSse: vi.fn(), updateTaskCoverage: vi.fn(() => ({ ok: true })) };
    const plan = async (items, extra = {}) => JSON.parse(await executeSelfTool('fauna_plan', { items, ...extra }, context));
    const initial = [
      { id: 1, title: 'Read input', status: 'in-progress' },
      { id: 2, title: 'Verify output', status: 'not-started', dependsOn: [1] },
      { id: 3, title: 'Review references', status: 'not-started' },
    ];
    expect(await plan(initial)).toMatchObject({ ok: true, ready: [1, 3], blocked: [{ id: 2, waitingFor: [1] }] });
    const previous = context._activePlanState;
    const premature = [{ ...initial[0], status: 'not-started' }, { id: 2, title: 'Verify output', status: 'completed' }, initial[2]];
    expect(await plan(premature, { workItems: [] })).toMatchObject({ ok: false, error: expect.stringContaining('prerequisite') });
    expect(await plan([initial[0], { ...initial[1], dependsOn: [] }, initial[2]])).toMatchObject({ ok: false });
    expect(await plan([initial[0], initial[2]])).toMatchObject({ ok: false });
    expect(context._activePlanState).toBe(previous);
    expect(context.updateTaskCoverage).not.toHaveBeenCalled();
    expect(context.sendSse).toHaveBeenCalledTimes(1);
    const advanced = await plan([{ ...initial[0], status: 'completed' }, { ...premature[1], status: 'in-progress' }, initial[2]]);
    expect(advanced).toMatchObject({ ok: true, ready: [2, 3], blocked: [] });
    expect(advanced.items[1].dependsOn).toEqual([1]);
  });

  it.each([
    [[2], [1], 'cycle'],
    [[9], [], 'unknown'],
    [[1], [], 'itself'],
    [[2, 2], [], 'duplicate'],
  ])('rejects an invalid dependency graph (%j, %j)', async (first, second, reason) => {
    const result = JSON.parse(await executeSelfTool('fauna_plan', { items: [
      { id: 1, title: 'Read', status: 'not-started', dependsOn: first },
      { id: 2, title: 'Verify', status: 'not-started', dependsOn: second },
    ] }, {}));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(reason) });
  });

  it('allows the next workflow stage to create its plan after the restored prior stage is complete', async () => {
    const context = { _activePlanState: { items: [
      { id: 1, title: 'Verify local review fixes', status: 'completed' },
    ] } };
    const result = JSON.parse(await executeSelfTool('fauna_plan', { items: [
      { id: 1, title: 'Publish the authorized fixes', status: 'in-progress' },
      { id: 2, title: 'Verify remote state', status: 'not-started' },
    ] }, context));
    expect(result).toMatchObject({ ok: true });
    expect(context._activePlanState.items[0].title).toBe('Publish the authorized fixes');
  });

  it('uses the task working directory consistently for relative writes, reads, search and grep in canonical temporary paths', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-scoped-files-')));
    try {
      const context = { cwd: root };
      const write = JSON.parse(await executeSelfTool('fauna_write_file', { path: 'scoped.txt', content: 'task-specific marker' }, context));
      expect(write.ok).toBe(true);
      expect(write.result.path).toBe(path.join(root, 'scoped.txt'));
      const read = JSON.parse(await executeSelfTool('fauna_read_file', { path: 'scoped.txt' }, context));
      expect(read).toMatchObject({ ok: true, content: 'task-specific marker' });
      const files = JSON.parse(await executeSelfTool('fauna_file_search', { pattern: '**/*.txt' }, context));
      expect(files).toMatchObject({ ok: true, root, files: ['scoped.txt'] });
      const grep = JSON.parse(await executeSelfTool('fauna_grep', { query: 'task-specific', include: '*.txt' }, context));
      expect(grep).toMatchObject({ ok: true, root, count: 1 });
      const nested = path.join(root, 'explicit');
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, 'other.txt'), 'explicit scope');
      const override = JSON.parse(await executeSelfTool('fauna_file_search', { pattern: '*.txt', scope: nested }, context));
      expect(override).toMatchObject({ ok: true, root: nested, files: ['other.txt'] });
      const relative = JSON.parse(await executeSelfTool('fauna_file_search', { pattern: '*.txt', scope: 'explicit' }, context));
      expect(relative).toMatchObject({ ok: true, root: nested, files: ['other.txt'] });
      const explicitCwd = JSON.parse(await executeSelfTool('fauna_read_file', { path: 'scoped.txt', cwd: '.' }, context));
      expect(explicitCwd).toMatchObject({ ok: true, path: path.join(root, 'scoped.txt') });
      const runShell = vi.fn().mockResolvedValue('{"ok":true}');
      await executeSelfTool('fauna_shell_exec', { command: 'pwd', cwd: '.' }, { ...context, runShell });
      expect(runShell).toHaveBeenCalledWith(expect.objectContaining({ cwd: root }));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  const routingEvidenceFile = path.join(os.tmpdir(), `fauna-self-tools-routing-${process.pid}.jsonl`);
  const mockContext = {
    getModels: () => [{ id: 'gpt-4.1', name: 'GPT-4.1' }],
    getSettings: () => ({ model: 'gpt-4.1', thinkingBudget: 'medium' }),
    sendToRenderer: vi.fn(),
    sendNotification: vi.fn(),
    runId: 'self-tools-test-run',
    routingEvidenceFile,
  };

  afterAll(() => {
    try { fs.rmSync(routingEvidenceFile, { force: true }); } catch (_) {}
  });

  describe('isSelfTool()', () => {
    it('recognizes valid self-tool names', () => {
      expect(isSelfTool('fauna_remember')).toBe(true);
      expect(isSelfTool('fauna_recall')).toBe(true);
      expect(isSelfTool('fauna_forget')).toBe(true);
      expect(isSelfTool('fauna_list_models')).toBe(true);
      expect(isSelfTool('fauna_switch_model')).toBe(true);
      expect(isSelfTool('fauna_send_notification')).toBe(true);
    });

    it('rejects non-self-tool names', () => {
      expect(isSelfTool('unknown_tool')).toBe(false);
      expect(isSelfTool('shell_exec')).toBe(false);
      expect(isSelfTool('')).toBe(false);
    });
  });

  describe('SELF_TOOL_DEFS', () => {
    it('exports the expected number of tool definitions', () => {
      // Bumped from 17 → 22 after adding fauna_shell_exec, fauna_read_file,
      // fauna_replace_string, fauna_apply_patch, fauna_browser (Codex-style
      // native tool migration, Phases 2–4). Bumped to 24 after adding
      // fauna_list_windows and fauna_arrange_windows. Bumped to 28 after
      // adding fauna_feature_request_create, fauna_backlog_list,
      // fauna_backlog_prioritize, fauna_consult_debate (autonomous agent
      // platform — backlog + chain-of-debate phases). Bumped to 29 after
      // adding fauna_plan (Codex-style TODO tool with invariants).
      // Bumped to 30 after adding fauna_mouse (cursor control via Quartz/PowerShell).
      // Bumped to 33 after adding fauna_mouse_position, fauna_keyboard, fauna_ui_tree
      // (full desktop-agent toolkit via cached Swift helper / UIAutomation).
      // Bumped to 34 after adding fauna_screen_context (Clippy-style one-call
      // snapshot — frontmost app + window + AX clickable nodes).
      // Bumped to 45 after adding Kokoro fauna_speak + fauna_podcast.
      // Bumped to 48 after adding fauna_lesson_create + fauna_lesson_get + fauna_list_lesson_kinds.
      // Bumped to 50 after adding fauna_db_migration + fauna_verify_build (opinionated app-build mode).
      // Bumped to 59 — Phase 3 adds 4 context tools (search/ingest/list/delete).
      // Bumped to 62 after adding AI image generation (fauna_image_generate +
      // fauna_image_edit + fauna_image_gen_status).
      // Bumped to 63 after adding fauna_retrieve_output (reversible tool-output offload).
      // Bumped to 64 after adding fauna_doctor (aggregated capability self-diagnostic).
      // Bumped to 69 after adding the PCB toolset: fauna_list_footprints,
      // fauna_layout_pcb, fauna_render_pcb, fauna_check_board, fauna_build_guide.
      // Bumped to 71 after adding fauna_file_search + fauna_grep (Copilot-style
      // first-class retrieval — replace shelling out to find/grep).
      // Bumped to 76 after adding the Kanban work-item toolset:
      // fauna_workitem_move, fauna_workitem_claim, fauna_workitem_comment,
      // fauna_workitem_update, fauna_board_scan (Phase 3 — AI drives the board).
      // Bumped to 77 after adding fauna_project_audit (Phase 6 — architecture-aware
      // feature generation).
      // Bumped to 78 after adding fauna_workitem_verify (Phase 7 — verification gate).
      // Bumped to 80 after adding fauna_list_references + fauna_get_reference
      // (Phase 5 — references split from skills).
      // Bumped to 81 after adding fauna_write_offloaded (write the FULL
      // offloaded original directly to disk without round-tripping bytes
      // through the model context — fixes Figma CSV export thrash).
      // Bumped to 96 after adding the super-intelligence toolset:
      // fauna_route_skill (semantic skill router), fauna_interview,
      // fauna_create_seed, fauna_list_seeds, fauna_get_seed (spec-first loop),
      // fauna_unstuck (lateral personas), fauna_audit_prompt (prompt patterns).
      // Bumped to 112: +fauna_render_diagram, +fauna_check_diagram (editorial SVG wrapper),
      // +fauna_inspect_watermarks, +fauna_clean_watermarks (AI watermark removal).
      // Bumped to 113 after adding deterministic engineering lifecycle routing.
      // Bumped to 114 after adding approval-gated ticket-plan authoring.
      // Bumped to 115 after adding structured two-axis review recording.
      // Bumped to 116 after adding feedback-loop diagnosis recording.
      // Bumped to 117 after adding repository engineering-contract setup.
      // Bumped to 118 after adding worktree-parallel evaluation.
      // Bumped to 124 for deferred tool discovery and native research.
      expect(SELF_TOOL_DEFS).toHaveLength(126);
      expect(SELF_TOOL_DEFS.map(def => def.function.name)).toEqual(expect.arrayContaining([
        'fauna_tool_search', 'fauna_web_search', 'fauna_fetch_web', 'fauna_research_sources',
        'fauna_experiment', 'fauna_write_document',
      ]));
    });

    it('each tool has required OpenAI function format', () => {
      SELF_TOOL_DEFS.forEach((def) => {
        expect(def.type).toBe('function');
        expect(def.function.name).toBeDefined();
        expect(def.function.description).toBeDefined();
      });
    });
  });

  describe('executeSelfTool()', () => {
    it('fauna_route_engineering_flow returns an actionable lifecycle phase', async () => {
      const result = JSON.parse(await executeSelfTool(
        'fauna_route_engineering_flow',
        { situation: 'The production app crashes intermittently with a regression' },
        mockContext,
      ));
      expect(result.ok).toBe(true);
      expect(result.flow.id).toBe('bug-recovery');
      expect(result.phase.id).toBe('diagnose');
      expect(result.phase.skills).toContain('diagnosing-bugs');
      expect(result.contextRecommendation).toMatchObject({ action: 'none', triggered: false });
      expect(readEvents(routingEvidenceFile).at(-1)).toMatchObject({
        type: 'routing.decision',
        runId: 'self-tools-test-run',
      });
    });

    it('fauna_route_engineering_flow uses live budget and task state at phase boundaries', async () => {
      const result = JSON.parse(await executeSelfTool(
        'fauna_route_engineering_flow',
        { flow: 'feature-delivery', phase: 'clarify', taskState: 'phase-complete' },
        {
          ...mockContext,
          contextBudget: { model: 'gpt-5', usedTokens: 90_000, bodyTokenLimit: 100_000 },
        },
      ));
      expect(result.contextRecommendation).toMatchObject({
        action: 'compact',
        triggered: true,
        contextPressure: { approachingLimit: true, ratio: 0.9 },
      });
    });

    it('fauna_route_engineering_flow requires a situation or named flow', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_route_engineering_flow', {}, mockContext));
      expect(result).toEqual({ ok: false, error: 'situation or flow required' });
    });

    it('fauna_remember stores a fact', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_remember', { text: 'Test fact' }, mockContext));
      expect(result.ok).toBe(true);
    });

    it('fauna_recall returns facts', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_recall', { keywords: 'test' }, mockContext));
      expect(Array.isArray(result)).toBe(true);
    });

    it('fauna_forget removes a fact', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_forget', { id: 'mock-id' }, mockContext));
      expect(result.ok).toBe(true);
    });

    it('fauna_list_models returns models from context', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_list_models', {}, mockContext));
      expect(Array.isArray(result)).toBe(true);
      expect(result[0].id).toBe('gpt-4.1');
    });

    it('fauna_switch_model sends event to renderer', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_switch_model', { model: 'gpt-4.1' }, mockContext));
      expect(result.ok).toBe(true);
      expect(mockContext.sendToRenderer).toHaveBeenCalled();
    });

    it('fauna_get_settings returns settings', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_get_settings', {}, mockContext));
      expect(result.model).toBe('gpt-4.1');
    });

    it('fauna_send_notification calls notifier', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_send_notification', { title: 'Test', body: 'Hello' }, mockContext));
      expect(result.ok).toBe(true);
      expect(mockContext.sendNotification).toHaveBeenCalledWith('Test', 'Hello');
    });

    it('returns error for unknown tool', async () => {
      const result = JSON.parse(await executeSelfTool('unknown_tool', {}, mockContext));
      expect(result.error).toBeDefined();
    });
  });

  describe('Codex-style native tools', () => {
    it('registers all 5 new native tools', () => {
      const names = SELF_TOOL_DEFS.map((d) => d.function.name);
      ['fauna_shell_exec', 'fauna_terminal', 'fauna_test_results', 'fauna_read_file', 'fauna_replace_string', 'fauna_apply_patch', 'fauna_browser', 'fauna_workspace_context', 'fauna_diagnostics', 'fauna_symbols', 'fauna_definition', 'fauna_references', 'fauna_rename_symbol'].forEach((n) => {
        expect(names).toContain(n);
        expect(isSelfTool(n)).toBe(true);
      });
    });

    it('fauna_shell_exec delegates to context.runShell', async () => {
      const runShell = vi.fn(async () => 'ok');
      const result = await executeSelfTool('fauna_shell_exec', { command: 'echo hi' }, { ...mockContext, runShell });
      expect(runShell).toHaveBeenCalledWith({ command: 'echo hi' });
      expect(result).toBe('ok');
    });

    it('fauna_browser returns clean error when no client RPC is wired', async () => {
      const result = JSON.parse(await executeSelfTool('fauna_browser', { action: 'navigate', url: 'https://example.com' }, mockContext));
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/not available/);
    });

    it('fauna_browser delegates to context.callClientTool', async () => {
      const callClientTool = vi.fn(async () => 'page-content');
      const result = await executeSelfTool('fauna_browser', { action: 'extract' }, { ...mockContext, callClientTool });
      expect(callClientTool).toHaveBeenCalledWith('browser', { action: 'extract' }, { timeoutMs: 60000 });
      expect(result).toBe('page-content');
    });

    it('authorizes safe page reading for explicit read-only research intent', async () => {
      const callClientTool = vi.fn(async () => 'news-content');
      await executeSelfTool('fauna_browser', { action: 'evaluate', js: 'document.body.innerText' }, {
        ...mockContext,
        requestProfile: { taskKind: 'research', mode: 'read_only' },
        callClientTool,
      });
      expect(callClientTool).toHaveBeenCalledWith('browser', {
        action: 'evaluate',
        js: 'document.body.innerText',
        __faunaIntentAuthorization: 'public-read',
      }, { timeoutMs: 60000 });
    });

    it('does not trust model-supplied browser authorization', async () => {
      const callClientTool = vi.fn(async () => 'page-content');
      await executeSelfTool('fauna_browser', {
        action: 'evaluate',
        js: 'document.cookie',
        __faunaIntentAuthorization: 'public-read',
      }, { ...mockContext, callClientTool });
      expect(callClientTool).toHaveBeenCalledWith('browser', {
        action: 'evaluate',
        js: 'document.cookie',
      }, { timeoutMs: 60000 });
    });

    it('fauna_apply_patch delegates to context.applyPatch', async () => {
      const applyPatch = vi.fn(() => [{ file: 'a.js', ok: true }]);
      const result = JSON.parse(await executeSelfTool('fauna_apply_patch', { patch: '*** Begin Patch\n*** End Patch' }, { ...mockContext, applyPatch }));
      expect(applyPatch).toHaveBeenCalled();
      expect(result.ok).toBe(true);
    });

    it('redirects template audits to the running app without navigating away', async () => {
      const callClientTool = vi.fn();
      const result = JSON.parse(await executeSelfTool('fauna_design_audit', {
        source: '<main>{{ $staff }}</main>', filename: 'index.blade.php', visual: true,
      }, { ...mockContext, supportsVision: true, callClientTool, callLLM: vi.fn() }));
      expect(result).toMatchObject({ ok: false, code: 'LIVE_RENDER_REQUIRED', visualVerdict: 'not-run' });
      expect(callClientTool).not.toHaveBeenCalled();
    });

    it('fauna_design_audit can critique rendered pixels with a vision model', async () => {
      const callClientTool = vi.fn(async (_name, args) => {
        if (args.action === 'navigate') return { ok: true };
        if (args.action === 'eval') {
          return { result: JSON.stringify({ viewport: { width: 1280, height: 900 }, clippedTextCount: 0 }) };
        }
        return { screenshot: 'cG5n', mime: 'image/png' };
      });
      const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-visual-audit-'));
      const htmlPath = path.join(auditRoot, 'report.html');
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Report</h1></body></html>');
      const callLLM = vi.fn(async () => JSON.stringify({
        verdict: 'pass',
        score: 88,
        findings: [],
        assetAssessment: 'No required asset.',
      }));
      const result = JSON.parse(await executeSelfTool('fauna_design_audit', {
        path: htmlPath,
        visual: true,
        brief: 'A clear executive report',
      }, { ...mockContext, supportsVision: true, callClientTool, callLLM }));

      expect(result.ok).toBe(true);
      expect(result.visualMetrics.clippedTextCount).toBe(0);
      expect(result.visualVerdict).toBe('pass');
      expect(result.visualScore).toBe(88);
      expect(fs.existsSync(result.screenshotPath)).toBe(true);
      expect(callClientTool).toHaveBeenCalledTimes(3);
      expect(callLLM).toHaveBeenCalledWith(expect.objectContaining({
        images: [{ base64: 'cG5n', mime: 'image/png' }],
      }));
      fs.rmSync(auditRoot, { recursive: true, force: true });
    });

    it('fauna_design_audit fails when a required main portrait is missing', async () => {
      const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-missing-portrait-'));
      const htmlPath = path.join(auditRoot, 'poster.html');
      const assetPath = path.join(auditRoot, 'portrait.png');
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><main class="poster">Poster</main></body></html>');
      fs.writeFileSync(assetPath, 'portrait');
      const callClientTool = vi.fn(async (_name, args) => {
        if (args.action === 'navigate') return { ok: true };
        if (args.action === 'eval') return { result: JSON.stringify({ outsideViewportCount: 0, clippedTextCount: 0, images: [] }) };
        return { screenshot: 'cG5n', mime: 'image/png' };
      });
      const callLLM = vi.fn(async () => JSON.stringify({ verdict: 'pass', score: 95, findings: [], assetAssessment: 'Looks good.' }));

      const result = JSON.parse(await executeSelfTool('fauna_design_audit', {
        path: htmlPath,
        visual: true,
        assetRole: 'main',
      }, {
        ...mockContext,
        supportsVision: true,
        imageAssets: [{ name: 'portrait.png', absolutePath: assetPath, mime: 'image/png' }],
        callClientTool,
        callLLM,
      }));

      expect(result.visualVerdict).toBe('fail');
      expect(result.ok).toBe(false);
      expect(result.requiredAction).toBe('revise-and-rerun-visual-audit');
      expect(result.assetChecks[0].pass).toBe(false);
      expect(result.visualCritique.deterministicFailures).toContain('required image asset failed geometry or presence checks');
      fs.rmSync(auditRoot, { recursive: true, force: true });
    });

    it('fauna_design_audit fails when a loaded main portrait is crushed into a strip', async () => {
      const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-crushed-portrait-'));
      const htmlPath = path.join(auditRoot, 'poster.html');
      const assetPath = path.join(auditRoot, 'portrait.png');
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><main class="poster"><img src="portrait.png"></main></body></html>');
      fs.writeFileSync(assetPath, 'portrait');
      const callClientTool = vi.fn(async (_name, args) => {
        if (args.action === 'navigate') return { ok: true };
        if (args.action === 'eval') {
          return { result: JSON.stringify({
            outsideViewportCount: 0,
            clippedTextCount: 0,
            images: [{
              src: `file://${assetPath}`,
              loaded: true,
              posterCoverage: 0.04,
              rect: { x: 0, y: 0, width: 42, height: 900 },
            }],
          }) };
        }
        return { screenshot: 'cG5n', mime: 'image/png' };
      });
      const callLLM = vi.fn(async () => JSON.stringify({ verdict: 'pass', score: 99, findings: [], assetAssessment: 'Portrait is present.' }));

      const result = JSON.parse(await executeSelfTool('fauna_design_audit', {
        path: htmlPath,
        visual: true,
        assetRole: 'main',
      }, {
        ...mockContext,
        supportsVision: true,
        imageAssets: [{ name: 'portrait.png', absolutePath: assetPath, mime: 'image/png' }],
        callClientTool,
        callLLM,
      }));

      expect(result.visualVerdict).toBe('fail');
      expect(result.ok).toBe(false);
      expect(result.assetChecks[0]).toMatchObject({ found: true, loaded: true, pass: false });
      expect(result.assetChecks[0].reasons.join(' ')).toMatch(/covers only|rect is only/);
      fs.rmSync(auditRoot, { recursive: true, force: true });
    });

    it('fauna_design_audit hard-fails content clipped by the poster bounds', async () => {
      const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-clipped-poster-'));
      const htmlPath = path.join(auditRoot, 'poster.html');
      fs.writeFileSync(htmlPath, '<!doctype html><html><body><main class="poster">Poster</main></body></html>');
      const callClientTool = vi.fn(async (_name, args) => {
        if (args.action === 'navigate') return { ok: true };
        if (args.action === 'eval') {
          return { result: JSON.stringify({
            outsideViewportCount: 0,
            clippedTextCount: 0,
            outsideArtifactCount: 2,
            clippedByAncestorCount: 2,
            outsideArtifact: [{ tag: 'h2', text: 'Solomon Abey' }],
            clippedByAncestor: [{ tag: 'h2', text: 'Solomon Abey' }],
            images: [],
          }) };
        }
        return { screenshot: 'cG5n', mime: 'image/png' };
      });
      const callLLM = vi.fn(async () => JSON.stringify({ verdict: 'pass', score: 98, findings: [], assetAssessment: 'No asset.' }));

      const result = JSON.parse(await executeSelfTool('fauna_design_audit', {
        path: htmlPath,
        visual: true,
      }, { ...mockContext, supportsVision: true, callClientTool, callLLM }));

      expect(result.ok).toBe(false);
      expect(result.visualVerdict).toBe('fail');
      expect(result.error).toContain('Do not claim this artifact is validated');
      expect(result.visualCritique.deterministicFailures).toEqual(expect.arrayContaining([
        'content extends outside the artifact bounds',
        'content is hidden by an overflow-clipping ancestor',
      ]));
      fs.rmSync(auditRoot, { recursive: true, force: true });
    });
  });

  describe('PCB / board tools', () => {
    const rc = {
      title: 'RC',
      components: [
        { id: 'vcc', type: 'vcc', x: 0, y: 0, value: '5' },
        { id: 'r1', type: 'resistor', x: 2, y: 0, value: '1k' },
        { id: 'c1', type: 'capacitor', x: 4, y: 0, value: '1u' },
        { id: 'gnd', type: 'gnd', x: 4, y: 2 },
      ],
      wires: [
        { from: 'vcc.p', to: 'r1.p1' },
        { from: 'r1.p2', to: 'c1.p1' },
        { from: 'c1.p2', to: 'gnd.p' },
      ],
    };

    it('registers the 5 PCB tools', () => {
      const names = SELF_TOOL_DEFS.map((d) => d.function.name);
      ['fauna_list_footprints', 'fauna_layout_pcb', 'fauna_render_pcb', 'fauna_check_board', 'fauna_build_guide'].forEach((n) => {
        expect(names).toContain(n);
        expect(isSelfTool(n)).toBe(true);
      });
    });

    it('fauna_list_footprints returns the footprint catalog', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_list_footprints', {}, mockContext));
      expect(r.ok).toBe(true);
      expect(r.footprints.length).toBeGreaterThan(0);
    });

    it('fauna_layout_pcb places parts and auto-routes copper', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_layout_pcb', { doc: rc }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.components).toHaveLength(4);
      expect(r.traces.length).toBeGreaterThan(0); // routed
    });

    it('fauna_render_pcb produces board SVG', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_render_pcb', { doc: rc }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.svg).toContain('<svg');
    });

    it('fauna_check_board runs DRC', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_check_board', { doc: rc }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.stats.pads).toBeGreaterThan(0);
    });

    it('fauna_build_guide returns a BOM + markdown', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_build_guide', { doc: rc, analysis: { type: 'op' } }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.bom.length).toBeGreaterThan(0);
      expect(r.markdown).toMatch(/Build Guide/);
    });
  });

  describe('fauna_file_search + fauna_grep', () => {
    // Uses the actual repo workspace as the search root. These tools are
    // pure file-system scanners with built-in skip lists, so running them
    // against the real tree is the most honest test we can write.
    const repoRoot = process.cwd();

    it('fauna_file_search finds files by glob', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_file_search', {
        pattern: '**/self-tools.js',
        cwd: repoRoot,
        maxResults: 10,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.files).toContain('self-tools.js');
    });

    it('fauna_file_search skips node_modules', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_file_search', {
        pattern: '**/package.json',
        cwd: repoRoot,
        maxResults: 200,
      }, mockContext));
      expect(r.ok).toBe(true);
      // node_modules has thousands of package.json files; we should only
      // find a handful from the actual project workspaces (root + mobile +
      // fauna-bot + relay + etc.) — never more than ~30.
      expect(r.files.length).toBeLessThan(50);
      expect(r.files.every(f => !f.includes('node_modules'))).toBe(true);
    });

    it('fauna_file_search returns ok:false on missing pattern', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_file_search', { cwd: repoRoot }, mockContext));
      expect(r.ok).toBe(false);
    });

    it('fauna_grep finds literal substrings with line numbers', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_grep', {
        query: 'PARALLEL_SAFE_TOOLS',
        include: '**/chat.js',
        cwd: repoRoot,
        maxResults: 20,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.count).toBeGreaterThan(0);
      // Each match should have path + line + text
      const first = r.matches[0];
      expect(first.path).toMatch(/chat\.js$/);
      expect(typeof first.line).toBe('number');
      expect(first.text).toContain('PARALLEL_SAFE_TOOLS');
    });

    it('fauna_workspace_search ranks conceptual implementation snippets', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_workspace_search', {
        query: 'workspace symbols definitions references',
        cwd: repoRoot,
        maxResults: 5,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.engine).toBe('workspace-index-ranked');
      expect(r.results.length).toBeGreaterThan(0);
      expect(r.results[0]).toMatchObject({ path: expect.any(String), line: expect.any(Number), score: expect.any(Number) });
    });

    it('executes anchored definitions and language diagnostics through public tools', async () => {
      const dir = fs.mkdtempSync('/tmp/fauna-semantic-tools-');
      try {
        fs.writeFileSync(path.join(dir, 'app.ts'), [
          'const amount: number = 1;',
          'console.log(amount);',
          'const broken: number = "text";',
        ].join('\n'), 'utf8');
        const definition = JSON.parse(await executeSelfTool('fauna_definition', {
          cwd: dir, path: 'app.ts', line: 2, column: 13, symbol: 'amount',
        }, mockContext));
        expect(definition.engine).toBe('typescript-language-service');
        expect(definition.definitions[0]).toMatchObject({ path: 'app.ts', line: 1 });

        const diagnostics = JSON.parse(await executeSelfTool('fauna_language_diagnostics', {
          cwd: dir, path: 'app.ts',
        }, mockContext));
        expect(diagnostics.engine).toBe('typescript-language-service');
        expect(diagnostics.diagnostics.some(item => item.code === 2322)).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fauna_grep supports regex with alternation', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_grep', {
        query: 'PARALLEL_SAFE_TOOLS|STALE_SHRINK_EXEMPT',
        isRegex: true,
        include: '**/chat.js',
        cwd: repoRoot,
        maxResults: 20,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.count).toBeGreaterThan(1);
    });

    it('fauna_grep accepts VS Code-style regex option names', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_grep', {
        query: 'PARALLEL_SAFE_TOOLS|STALE_SHRINK_EXEMPT',
        isRegexp: true,
        includePattern: '**/chat.js',
        cwd: repoRoot,
        maxResults: 20,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.isRegex).toBe(true);
      expect(r.count).toBeGreaterThan(1);
      expect(r.matches.every(m => /chat\.js$/.test(m.path))).toBe(true);
    });

    it('fauna_grep can opt into normally ignored directories', async () => {
      // fauna_grep only allows cwd under HOME or /tmp; macOS os.tmpdir() is
      // /var/folders/... which the guard rejects, so use /tmp explicitly.
      const dir = fs.mkdtempSync('/tmp/fauna-grep-');
      try {
        const ignoredDir = path.join(dir, 'node_modules');
        fs.mkdirSync(ignoredDir, { recursive: true });
        fs.writeFileSync(path.join(ignoredDir, 'pkg.js'), 'const token = "FAUNA_IGNORED_REGEX_SENTINEL";\n', 'utf8');

        const skipped = JSON.parse(await executeSelfTool('fauna_grep', {
          query: 'FAUNA_IGNORED_REGEX_SENTINEL',
          cwd: dir,
        }, mockContext));
        expect(skipped.ok).toBe(true);
        expect(skipped.count).toBe(0);

        const included = JSON.parse(await executeSelfTool('fauna_grep', {
          query: 'FAUNA_IGNORED_REGEX_SENTINEL',
          cwd: dir,
          includeIgnoredFiles: true,
        }, mockContext));
        expect(included.ok).toBe(true);
        expect(included.count).toBe(1);
        expect(included.matches[0].path).toBe(path.join('node_modules', 'pkg.js'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fauna_grep refuses invalid regex with a clear error', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_grep', {
        query: '(',
        isRegex: true,
        cwd: repoRoot,
      }, mockContext));
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/invalid regex/);
    });

    it('fauna_grep caps results at maxResults and reports truncated', async () => {
      const r = JSON.parse(await executeSelfTool('fauna_grep', {
        query: 'function',
        cwd: repoRoot,
        maxResults: 5,
      }, mockContext));
      expect(r.ok).toBe(true);
      expect(r.matches.length).toBeLessThanOrEqual(5);
      // 'function' appears thousands of times so truncation should kick in.
      expect(r.truncated).toBe(true);
    });
  });

  // Regression guard: the "case-study" transcript spammed the same 7-item
  // plan five times because fauna_plan re-emitted plan_update on every turn
  // even when the items + statuses were identical. Dedup must skip the
  // second emit and only fire when something actually changed.
  describe('fauna_plan plan_update SSE dedup', () => {
    it('emits plan_update once for identical successive calls, then again on status change', async () => {
      const sse = vi.fn();
      const ctx = {
        ...mockContext,
        convId: 'dedup-test-' + Date.now(),
        sendSse: sse,
      };
      const items = [
        { id: 1, title: 'Research', status: 'in-progress' },
        { id: 2, title: 'Implement', status: 'not-started' },
        { id: 3, title: 'Verify build', status: 'not-started' },
      ];
      await executeSelfTool('fauna_plan', { items }, ctx);
      await executeSelfTool('fauna_plan', { items }, ctx); // identical → suppressed
      await executeSelfTool('fauna_plan', { items }, ctx); // identical → suppressed
      const planEmits = sse.mock.calls.filter(([ev]) => ev?.type === 'plan_update').length;
      expect(planEmits).toBe(1);

      // Flipping a status counts as a real change → emit again.
      const advanced = [
        { id: 1, title: 'Research', status: 'completed' },
        { id: 2, title: 'Implement', status: 'in-progress' },
        { id: 3, title: 'Verify build', status: 'not-started' },
      ];
      await executeSelfTool('fauna_plan', { items: advanced }, ctx);
      const planEmits2 = sse.mock.calls.filter(([ev]) => ev?.type === 'plan_update').length;
      expect(planEmits2).toBe(2);
    });
  });
});

