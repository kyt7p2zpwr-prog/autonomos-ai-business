export function createDatabaseReadiness({ dbConfigured, pool, migrate, onError = () => {} }) {
  let ready = false;
  let inFlight = null;

  async function ensureReady() {
    if (!dbConfigured || !pool) return false;
    if (ready) return true;
    if (inFlight) return inFlight;

    inFlight = (async () => {
      try {
        await migrate();
        ready = true;
        return true;
      } catch (error) {
        onError(error);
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
