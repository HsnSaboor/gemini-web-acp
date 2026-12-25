/**
 * Shared AbortSignal + timeout utilities (DRY replacement for duplicated helpers).
 */

export function combineTimeoutSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number,
  timeoutMessage?: string,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parent?.reason ?? new Error("Operation aborted"));
  };
  if (parent) {
    if (parent.aborted) {
      onParentAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parent.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    const err = new Error(timeoutMessage ?? `Operation timed out after ${timeoutMs}ms`);
    err.name = "TimeoutError";
    controller.abort(err);
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  const cleanup = () => {
    clearTimeout(timer);
    if (parent) parent.removeEventListener("abort", onParentAbort);
  };
  return { signal: controller.signal, cleanup };
}

export function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Aborted")),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Aborted")),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
