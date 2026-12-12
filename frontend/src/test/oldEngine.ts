// Make this test run like an engine without AbortSignal.timeout (before Chrome
// 103, Safari 16, Firefox 100). Returns the function that puts it back; call it
// in a `finally` so a failed assertion never leaks the stub into other tests.
export function removeAbortSignalTimeout(): () => void {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  Object.defineProperty(AbortSignal, "timeout", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  return () => {
    if (original) Object.defineProperty(AbortSignal, "timeout", original);
    else Reflect.deleteProperty(AbortSignal, "timeout");
  };
}

// A fetch-shaped promise that settles only when its signal aborts, the way a
// request to a backend that never answers does. `oldEngine` rejects with an
// AbortError, as engines before Chrome 98 do whatever the abort reason was;
// otherwise it rejects with the signal's reason, as later engines do.
export function rejectOnAbort(
  signal: AbortSignal | null | undefined,
  { oldEngine }: { oldEngine: boolean },
): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    signal.addEventListener("abort", () => {
      reject(
        oldEngine
          ? new DOMException("The user aborted a request.", "AbortError")
          : (signal.reason as unknown),
      );
    });
  });
}
