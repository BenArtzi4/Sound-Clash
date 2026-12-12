import { afterEach, describe, expect, it, vi } from "vitest";
import { timeoutSignal } from "./timeoutSignal";
import { removeAbortSignalTimeout } from "../test/oldEngine";

afterEach(() => {
  vi.useRealTimers();
});

describe("timeoutSignal", () => {
  it("uses AbortSignal.timeout where the engine has it", () => {
    const native = AbortSignal.abort();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(native);
    try {
      const result = timeoutSignal(45000);
      expect(timeout).toHaveBeenCalledExactlyOnceWith(45000);
      expect(result.signal).toBe(native);
      expect(() => result.clear()).not.toThrow();
    } finally {
      timeout.mockRestore();
    }
  });

  it("without AbortSignal.timeout, aborts after the same time with a TimeoutError", () => {
    vi.useFakeTimers();
    const restore = removeAbortSignalTimeout();
    try {
      const { signal } = timeoutSignal(10_000);
      expect(signal).toBeInstanceOf(AbortSignal);
      vi.advanceTimersByTime(9_999);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect(signal.reason).toBeInstanceOf(DOMException);
      expect((signal.reason as DOMException).name).toBe("TimeoutError");
    } finally {
      restore();
    }
  });

  it("without AbortSignal.timeout, clear stops the timer so a settled request is never aborted", () => {
    vi.useFakeTimers();
    const restore = removeAbortSignalTimeout();
    try {
      const { signal, clear } = timeoutSignal(10_000);
      expect(vi.getTimerCount()).toBe(1);
      clear();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(20_000);
      expect(signal.aborted).toBe(false);
    } finally {
      restore();
    }
  });
});
