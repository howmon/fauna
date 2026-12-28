import { setTimeout as wait } from 'node:timers/promises';

export function createChatWake() {
  let sleeping = false;
  let wake;
  let ready = Promise.resolve();
  return {
    suspend() {
      if (sleeping) return;
      sleeping = true;
      ready = new Promise(resolve => { wake = resolve; });
    },
    resume() {
      if (!sleeping) return;
      sleeping = false;
      wake();
    },
    async whenAwake(signal) {
      while (sleeping && !signal.aborted) {
        let stop;
        const cancelled = new Promise(resolve => { stop = resolve; });
        signal.addEventListener('abort', stop, { once: true });
        await Promise.race([ready, cancelled]);
        signal.removeEventListener('abort', stop);
      }
    },
  };
}

export const chatWake = createChatWake();

export async function retryProviderConnection(error, attempt, signal, notify, { durable = true } = {}) {
  if (signal.aborted || error?.status >= 400) return false;
  const aborted = [error, error?.cause].some(e => e?.name === 'AbortError' || e?.code === 'ABORT_ERR'
    || /^(?:the operation was aborted|request aborted)\.?$/i.test(e?.message || ''));
  if (aborted) {
    if (attempt >= 2) throw new Error('Provider request interrupted after two retries. Retry the message to continue.', { cause: error });
  } else if (!durable || attempt >= 10 || !/ECONNRESET|ENETUNREACH|EAI_AGAIN|ETIMEDOUT|ENOTFOUND|UND_ERR_SOCKET|network error|fetch failed|socket hang up/i
    .test(`${error?.code} ${error?.cause?.code} ${error?.message}`)) return false;
  notify({ type: 'notice', message: 'Provider connection interrupted. Reconnecting...' });
  const delay = Math.min(15000, 1000 * 2 ** attempt);
  await wait(delay * (0.9 + Math.random() * 0.1), undefined, { signal });
  return true;
}
