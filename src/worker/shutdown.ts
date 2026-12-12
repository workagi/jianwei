import { type StructuredLogger } from "@/lib/structured-log";

export interface ShutdownHandle {
  dispose(): void;
  /** Aborted when a SIGTERM/SIGINT has been received. */
  signal: AbortSignal;
  /** True after the shutdown signal has been received. */
  readonly isShuttingDown: boolean;
}

/**
 * Create a shutdown handle that listens for SIGTERM and SIGINT. The returned
 * signal is aborted on either event. This is a single-use handle — calling
 * setup more than once per process is harmless (the second AbortController
 * will fire immediately) but wasteful.
 */
export function setupShutdown(log: StructuredLogger): ShutdownHandle {
  const controller = new AbortController();
  let forceExit: ReturnType<typeof setTimeout> | undefined;

  const stop = () => {
    if (controller.signal.aborted) return;
    // Allow 30s for collectors and 5s for connection shutdown. A provider
    // ignoring cancellation must not keep a stopped worker alive indefinitely.
    forceExit = setTimeout(() => {
      log.error("worker.shutdown.deadline");
      process.exit(1);
    }, 35_000);
    forceExit.unref();
    controller.abort(new Error("WORKER_SHUTDOWN"));
  };

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  log.info("worker.shutdown.listeners_registered");

  return {
    signal: controller.signal,
    dispose() {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    },
    get isShuttingDown() {
      return controller.signal.aborted;
    },
  };
}
