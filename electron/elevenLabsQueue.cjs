/** Limit simultaneous TTS calls to the subscription's three-request ceiling. */
function createElevenLabsQueue(initialLimit = 3) {
  let active = 0;
  let limit = initialLimit;
  const waiting = [];

  function aborted() {
    const error = new Error('Generation was cancelled.');
    error.name = 'AbortError';
    return error;
  }

  function drain() {
    while (active < limit && waiting.length) {
      const entry = waiting.shift();
      entry.signal?.removeEventListener('abort', entry.onAbort);
      if (entry.signal?.aborted) {
        entry.reject(aborted());
        continue;
      }
      active += 1;
      let released = false;
      entry.resolve(() => {
        if (released) return;
        released = true;
        active -= 1;
        drain();
      });
    }
  }

  function acquire(signal, onQueued) {
    if (signal?.aborted) return Promise.reject(aborted());
    return new Promise((resolve, reject) => {
      const entry = { signal, resolve, reject, onAbort: null };
      entry.onAbort = () => {
        const index = waiting.indexOf(entry);
        if (index < 0) return;
        waiting.splice(index, 1);
        reject(aborted());
      };
      if (active >= limit || waiting.length) onQueued?.();
      waiting.push(entry);
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      drain();
    });
  }

  function pause(ms, signal) {
    if (signal?.aborted) return Promise.reject(aborted());
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(aborted());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function run(request, { signal, onQueued, onRateLimited, retryDelayMs } = {}) {
    let retries = 0;
    for (;;) {
      const release = await acquire(signal, onQueued);
      try {
        return await request();
      } catch (error) {
        if (error?.status !== 429 || !/concurrent requests?/i.test(String(error.message))) throw error;
        // Another CueTwin process or ElevenLabs client may share this key.
        // Keep this job queued and use fewer parallel requests from now on.
        limit = Math.max(1, limit - 1);
        onRateLimited?.(retries + 1);
      } finally {
        release();
      }
      retries += 1;
      await pause(retryDelayMs ?? Math.min(15000, 1000 * 2 ** Math.min(retries, 4)), signal);
    }
  }

  return { run, getState: () => ({ active, waiting: waiting.length, limit }) };
}

module.exports = { createElevenLabsQueue };
