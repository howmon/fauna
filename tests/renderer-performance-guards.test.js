import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

const chatSource = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
const appSource = fs.readFileSync(path.join(process.cwd(), 'public/js/app.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8');

function streamingHarness(size, domCost = 0) {
  let renderClock = 0;
  const bodyEl = { classList: { add() {} } };
  Object.defineProperty(bodyEl, 'innerHTML', { set() { renderClock += domCost; } });
  const context = {
    buffer: 'x'.repeat(size), bodyEl, renderTimer: null,
    _lastLiveRenderMs: 0, _lastLiveRenderAt: 0, _lastLiveRenderHtml: '',
    _lastRenderTraceAt: 0, lastScrolled: 0, Date, setTimeout, performance: { now: () => renderClock },
    _ensureLiveMessageAttached() {}, isActive: () => true,
    _ensureStreamingStatus() {}, scrollBottom() {}, dbg() {},
    renderStreamingActivity: vi.fn(value => { renderClock += 2; return value; }),
  };
  const start = chatSource.indexOf('  function scheduleRender() {');
  const end = chatSource.indexOf('\n  function _updateReasoningPanel', start);
  vm.runInNewContext(chatSource.slice(start, end), context);
  return context;
}

describe('renderer performance guards', () => {
  afterEach(() => vi.useRealTimers());

  it.each([{ size: 9325, maxRenders: 33 }, { size: 70000, maxRenders: 8 }])(
    'coalesces 200 chunks/second into bounded actual renders for $size characters',
    ({ size, maxRenders }) => {
      vi.useFakeTimers();
      vi.setSystemTime(100000);
      const context = streamingHarness(size);
      for (let i = 0; i < 200; i++) {
        context.buffer += 'x';
        context.scheduleRender();
        context.scheduleRender();
        expect(vi.getTimerCount()).toBeLessThanOrEqual(1);
        vi.advanceTimersByTime(5);
      }
      vi.runOnlyPendingTimers();
      expect(context.renderStreamingActivity.mock.calls.length).toBeGreaterThan(1);
      expect(context.renderStreamingActivity.mock.calls.length).toBeLessThanOrEqual(maxRenders);
      expect(context.renderStreamingActivity).toHaveBeenLastCalledWith(context.buffer);
    }
  );

  it('includes DOM replacement cost when yielding between expensive renders', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100000);
    const context = streamingHarness(9325, 60);
    context.scheduleRender();
    vi.advanceTimersByTime(0);
    expect(context.renderStreamingActivity).toHaveBeenCalledOnce();
    context.buffer += 'next';
    context.scheduleRender();
    vi.advanceTimersByTime(100);
    expect(context.renderStreamingActivity).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(150);
    expect(context.renderStreamingActivity).toHaveBeenCalledTimes(2);
  });

  it('uses pushed SSE records instead of full hydration for upserts', () => {
    expect(appSource).toContain("msg.type === 'upsert' && msg.conversation");
    expect(appSource).toContain('_hydrateServerConvs([msg.conversation])');
    expect(appSource).toContain("window.addEventListener('focus', function() { _hydrateChangedServerConvs(); })");
    expect(appSource).toContain("fetch('/api/conversations/' + encodeURIComponent(changed[i].id))");
    expect(appSource).toContain('if (_changedHydrationInFlight) return _changedHydrationInFlight');
  });

  it('bounds completed-stream logging and debounces widget preference writes', () => {
    expect(chatSource).toContain("buffer.length > 2000 ? buffer.slice(0, 2000)");
    expect(mainSource).toContain('savePosTimer = setTimeout(savePos, 200)');
    expect(mainSource).toContain("widgetWindow.on('moved', scheduleSavePos)");
  });
});