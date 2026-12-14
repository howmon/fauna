import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectTaskStream } from '../mobile/src/lib/task-stream.ts';

class FakeXHR {
  static requests = [];
  status = 200;
  responseText = '';
  headers = {};
  constructor() { FakeXHR.requests.push(this); }
  open(method, url) { this.method = method; this.url = url; }
  setRequestHeader(key, value) { this.headers[key] = value; }
  send() {}
  abort() { this.aborted = true; }
  progress(text) { this.responseText += text; this.onprogress(); }
}

describe('mobile task streaming', () => {
  let stop;
  beforeEach(() => {
    vi.useFakeTimers();
    FakeXHR.requests = [];
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
  });
  afterEach(() => { stop?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('uses authenticated XHR and parses partial CRLF frames and heartbeats', () => {
    const events = [];
    stop = connectTaskStream('https://example.test/api/tasks/stream', 'paired-token', evt => events.push(evt));
    const xhr = FakeXHR.requests[0];
    expect(xhr.headers['X-Fauna-Token']).toBe('paired-token');
    xhr.progress('data: {"event":"rea');
    expect(events).toEqual([]);
    xhr.progress('dy"}\r\n\r\n: heartbeat\r\n\r\ndata: {"event":"completed","taskId":"t"}\n\n');
    expect(events.map(e => e.event)).toEqual(['ready', 'completed']);
  });

  it('reconnects after network loss and emits ready again for snapshot recovery', () => {
    const events = [];
    stop = connectTaskStream('url', 'token', evt => events.push(evt));
    FakeXHR.requests[0].progress('data: {"event":"ready"}\n\n');
    FakeXHR.requests[0].onerror();
    expect(events.at(-1)).toMatchObject({ event: 'connection_error', retrying: true });
    vi.advanceTimersByTime(1000);
    FakeXHR.requests[1].progress('data: {"event":"ready"}\n\n');
    expect(events.filter(e => e.event === 'ready')).toHaveLength(2);
    stop();
    vi.advanceTimersByTime(60000);
    expect(FakeXHR.requests).toHaveLength(2);
    expect(FakeXHR.requests[1].aborted).toBe(true);
  });

  it.each([401, 403, 404])('does not endlessly retry HTTP %i', status => {
    const events = [];
    stop = connectTaskStream('url', 'token', evt => events.push(evt));
    const xhr = FakeXHR.requests[0];
    xhr.status = status;
    xhr.onload();
    vi.advanceTimersByTime(60000);
    expect(events.at(-1)).toMatchObject({ event: 'connection_error', retrying: false });
    expect(FakeXHR.requests).toHaveLength(1);
  });

  it('recovers half-open connections and aborts all retry/watchdog work on cleanup', () => {
    const events = [];
    stop = connectTaskStream('url', 'token', evt => events.push(evt));
    vi.advanceTimersByTime(45000);
    expect(events.at(-1).error).toContain('timed out');
    stop();
    vi.advanceTimersByTime(60000);
    expect(FakeXHR.requests).toHaveLength(1);
  });

  it('reports malformed events and backs off repeated connection failures', () => {
    const events = [];
    stop = connectTaskStream('url', 'token', evt => events.push(evt));
    FakeXHR.requests[0].progress('data: not json\n\n');
    expect(events.at(-1).error).toContain('invalid task event');
    vi.advanceTimersByTime(1000);
    FakeXHR.requests[1].onerror();
    vi.advanceTimersByTime(1999);
    expect(FakeXHR.requests).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeXHR.requests).toHaveLength(3);
  });

  it('allows cancellation from an event callback without emitting buffered events', () => {
    const events = [];
    stop = connectTaskStream('url', 'token', evt => { events.push(evt); stop(); });
    FakeXHR.requests[0].progress('data: {"event":"ready"}\n\ndata: {"event":"completed"}\n\n');
    vi.advanceTimersByTime(60000);
    expect(events).toHaveLength(1);
    expect(FakeXHR.requests).toHaveLength(1);
  });

  it('caps retry backoff at 30 seconds and rotates oversized response buffers', () => {
    stop = connectTaskStream('url', 'token', () => {});
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const count = FakeXHR.requests.length;
      FakeXHR.requests.at(-1).onerror();
      vi.advanceTimersByTime(delay - 1);
      expect(FakeXHR.requests).toHaveLength(count);
      vi.advanceTimersByTime(1);
      expect(FakeXHR.requests).toHaveLength(count + 1);
    }
    const xhr = FakeXHR.requests.at(-1);
    xhr.progress('data: {"event":"ready"}\n\n');
    xhr.progress(': ' + 'x'.repeat(2 * 1024 * 1024) + '\n\n');
    expect(xhr.aborted).toBe(true);
    const count = FakeXHR.requests.length;
    vi.advanceTimersByTime(1000);
    expect(FakeXHR.requests).toHaveLength(count + 1);
  });
});
