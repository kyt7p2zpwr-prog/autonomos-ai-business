export function createDatabaseReadiness({ dbConfigured, pool, migrate, onError = () => {}, retryDelayMs = 5_000, now = Date.now }) {
  let ready = false;
  let inFlight = null;
  let retryAfter = 0;

  async function ensureReady() {
    if (!dbConfigured || !pool) return false;
    if (ready) return true;
    if (inFlight) return inFlight;
    if (now() < retryAfter) return false;

    inFlight = (async () => {
      try {
        await migrate();
        ready = true;
        retryAfter = 0;
        return true;
      } catch (error) {
        onError(error);
        retryAfter = now() + Math.max(0, retryDelayMs);
        return false;
      } finally {
        inFlight = null;
      }
    })();

    return inFlight;
  }

  return {
    ensureReady,
    get isReady() { return ready; },
  };
}
