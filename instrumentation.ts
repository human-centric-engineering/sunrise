import type { Instrumentation } from 'next';

/**
 * Next calls this for every error it catches on the server: a page that threw
 * while rendering, a server action, or a route handler or proxy that let one
 * out. It logs each under the reference the error page will show
 * (`lib/errors/request-error.ts`). Next prints the error itself as well.
 *
 * Runs in production too, unlike the ticker below, and in whichever runtime the
 * failure happened in: nothing it imports needs Node.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const { recordRequestError } = await import('@/lib/errors/request-error');
  recordRequestError(error, request, context);
};

/**
 * Runs once per server process on startup: error tracking, the problem log, the
 * app's boot seam, and an in-process maintenance ticker in **development only**.
 *
 * Why the ticker is dev-only:
 *   - Production deployments run the maintenance tick via an external
 *     cron (see `.context/orchestration/scheduling.md`). The cron is
 *     authoritative and survives serverless cold starts.
 *   - Without this hook, dev developers have to remember to POST the
 *     maintenance tick endpoint manually — queued evaluation runs,
 *     scheduled workflows, retry queues etc. otherwise sit idle and
 *     "didn't progress" looks like a bug.
 *
 * The interval mirrors a typical production cron cadence (60s). The
 * shared `runMaintenanceTick()` body holds its own overlap guard, so
 * a slow tick can't pile up — the next interval call skips with a
 * "previous tick still running" log line.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  // Register Sentry's page-URL scrubber for this server process before any
  // request can raise an event (#952). A no-op when no DSN is set.
  try {
    const { initErrorTracking } = await import('@/lib/errors/sentry');
    initErrorTracking();
  } catch (err) {
    const { logger } = await import('@/lib/logging');
    logger.error('instrumentation: error tracking init failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // Turn on the problem log (t-1269): from here on, a failure in an org is kept
  // for its admins as well as logged. Light: what writes an entry is loaded on
  // the first failure.
  try {
    const { installProblemCapture } = await import('@/lib/problem-log/capture');
    installProblemCapture();
  } catch (err) {
    const { logger } = await import('@/lib/logging');
    logger.error('instrumentation: the problem log could not be turned on', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // App boot seam — runs in ALL environments (prod included), so it sits above
  // the dev-only ticker guards below. Core carries zero reference to any fork:
  // the reserved `lib/app/bootstrap.ts` ships an empty `initApp()` and a fork
  // fills it (dynamically importing its own framework tier). Isolated in
  // try/catch so a fork's boot failure can't crash instrumentation or prevent
  // the dev maintenance ticker from arming. See lib/app/bootstrap.ts.
  try {
    const { initApp } = await import('@/lib/app/bootstrap');
    await initApp();
  } catch (err) {
    const { logger } = await import('@/lib/logging');
    logger.error('instrumentation: app boot seam (initApp) failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (process.env.NODE_ENV !== 'development') return;
  if (process.env.SUNRISE_DISABLE_DEV_TICK === '1') return;

  const { runMaintenanceTick } = await import('@/lib/orchestration/maintenance/run-tick');
  const { logger } = await import('@/lib/logging');

  const INTERVAL_MS = 60_000;

  logger.info('Dev maintenance ticker armed', {
    intervalMs: INTERVAL_MS,
    disableEnv: 'SUNRISE_DISABLE_DEV_TICK=1',
  });

  // First tick fires ~3s after startup so the initial dev compile +
  // route warm-up doesn't have to compete with the tick chain for
  // CPU. Subsequent ticks are at INTERVAL_MS cadence.
  const initialDelay = setTimeout(() => {
    void runMaintenanceTick().catch((err: unknown) => {
      logger.error('Dev maintenance tick failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    setInterval(() => {
      void runMaintenanceTick().catch((err: unknown) => {
        logger.error('Dev maintenance tick failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, INTERVAL_MS);
  }, 3_000);

  // Some dev runtimes have a `unref` to keep the timer from holding
  // the event loop open at shutdown — guarded for type-safety.
  if (typeof initialDelay.unref === 'function') initialDelay.unref();
}
