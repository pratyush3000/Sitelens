// Process lifecycle for the monitoring worker, with every dependency injected so it can be tested without a real process.
// - SIGTERM/SIGINT: stop scheduling, wait for running checks, release the lease, close MongoDB, exit 0.
// - Startup failure, uncaughtException, unhandledRejection: try a quick cleanup, then exit 1 so the platform restarts us.
// - If cleanup hangs, a forced exit fires after shutdownTimeoutMs.
export async function runWorker({
  proc = process,
  exit = code => process.exit(code),
  connect, // async () => void
  disconnect, // async () => void
  createRuntime, // () => { start(), stop({ timeoutMs }) }
  stopTimeoutMs = 20000, // how long running checks may take to finish
  shutdownTimeoutMs = 25000, // hard limit for the whole shutdown
  setTimer = (fn, ms) => setTimeout(fn, ms),
  log = console
}) {
  let runtime = null;
  let shuttingDown = null;

  function shutdown(code, reason) {
    if (shuttingDown) return shuttingDown;
    log.log?.(`🔄 Worker shutting down (${reason})...`);
    const force = setTimer(() => {
      log.error?.("❌ Shutdown timed out; forcing exit");
      exit(1);
    }, shutdownTimeoutMs);
    force?.unref?.();

    shuttingDown = (async () => {
      let exitCode = code;
      try {
        if (runtime) await runtime.stop({ timeoutMs: code === 0 ? stopTimeoutMs : Math.min(stopTimeoutMs, 5000) });
      } catch (err) {
        log.error?.("❌ Runtime stop failed:", err.message);
        exitCode = 1;
      }
      try {
        await disconnect();
      } catch (err) {
        log.error?.("❌ MongoDB disconnect failed:", err.message);
        exitCode = 1;
      }
      log.log?.(`👋 Worker exiting with code ${exitCode}`);
      exit(exitCode);
    })();
    return shuttingDown;
  }

  proc.on("SIGTERM", () => shutdown(0, "SIGTERM"));
  proc.on("SIGINT", () => shutdown(0, "SIGINT"));
  proc.on("uncaughtException", err => {
    log.error?.("❌ Uncaught exception:", err?.stack || err);
    shutdown(1, "uncaughtException");
  });
  proc.on("unhandledRejection", reason => {
    log.error?.("❌ Unhandled rejection:", reason?.stack || reason);
    shutdown(1, "unhandledRejection");
  });

  try {
    await connect();
    runtime = createRuntime();
    runtime.start();
    log.log?.("✅ Monitoring worker started");
  } catch (err) {
    log.error?.("❌ Worker startup failed:", err?.message || err);
    await shutdown(1, "startup failure");
  }

  return { shutdown: reason => shutdown(0, reason), get runtime() { return runtime; } };
}
