import { describe, it, expect, vi, afterEach } from "vitest"
import { withinTimeout, TIMED_OUT } from "./middleware-timeout"

afterEach(() => {
  vi.useRealTimers()
})

describe("withinTimeout", () => {
  it("returns the value when the promise settles in time", async () => {
    await expect(withinTimeout(Promise.resolve(42), 50)).resolves.toBe(42)
  })

  it("returns TIMED_OUT when the promise hangs", async () => {
    vi.useFakeTimers()
    const result = withinTimeout(new Promise(() => {}), 1500)
    await vi.advanceTimersByTimeAsync(1500)
    await expect(result).resolves.toBe(TIMED_OUT)
  })

  it("passes rejections through", async () => {
    await expect(withinTimeout(Promise.reject(new Error("boom")), 50)).rejects.toThrow("boom")
  })

  it("does not time out a promise that resolves just before the deadline", async () => {
    vi.useFakeTimers()
    const slow = new Promise<string>(resolve => setTimeout(() => resolve("ok"), 1400))
    const result = withinTimeout(slow, 1500)
    await vi.advanceTimersByTimeAsync(1400)
    await expect(result).resolves.toBe("ok")
  })
})
