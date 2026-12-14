export interface TaskEvent {
  event: string;
  taskId?: string;
  error?: string;
  retrying?: boolean;
  [key: string]: unknown;
}

// React Native's fetch does not consistently expose a streaming body on Android.
export function connectTaskStream(url: string, token: string, onEvent: (event: TaskEvent) => void): () => void {
  let closed = false;
  let request: XMLHttpRequest | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let watchdog: ReturnType<typeof setTimeout> | null = null;

  function connect() {
    if (closed) return;
    const xhr = new XMLHttpRequest();
    request = xhr;
    let consumed = 0;
    let buffer = '';
    let finished = false;
    function finish(error: string, retrying = true) {
      if (closed || finished) return;
      finished = true;
      if (watchdog) clearTimeout(watchdog);
      xhr.abort();
      onEvent({ event: 'connection_error', error, retrying });
      if (retrying && !closed) retry = setTimeout(connect, Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)));
    }
    xhr.open('GET', url);
    xhr.setRequestHeader('Accept', 'text/event-stream');
    if (token) xhr.setRequestHeader('X-Fauna-Token', token);
    xhr.onprogress = () => {
      if (closed || finished) return;
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => finish('Task connection timed out.'), 45000);
      if (xhr.status !== 200) {
        finish(`Task connection failed (HTTP ${xhr.status}).`, xhr.status !== 401 && xhr.status !== 403 && xhr.status !== 404);
        return;
      }
      buffer += xhr.responseText.slice(consumed);
      consumed = xhr.responseText.length;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || '';
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        let event: TaskEvent;
        try {
          event = JSON.parse(data);
          if (!event || typeof event.event !== 'string') throw new Error('Missing task event type');
        } catch {
          finish('The server sent an invalid task event.');
          return;
        }
        attempts = 0;
        onEvent(event);
        if (closed) return;
      }
      if (consumed > 2 * 1024 * 1024) finish('Refreshing the task connection.');
    };
    xhr.onload = () => finish(
      xhr.status === 200 ? 'Task connection closed.' : `Task connection failed (HTTP ${xhr.status}).`,
      ![401, 403, 404].includes(xhr.status),
    );
    xhr.onerror = () => finish('Task connection lost.');
    watchdog = setTimeout(() => finish('Task connection timed out.'), 45000);
    xhr.send();
  }
  connect();
  return () => {
    closed = true;
    if (retry) clearTimeout(retry);
    if (watchdog) clearTimeout(watchdog);
    request?.abort();
  };
}
