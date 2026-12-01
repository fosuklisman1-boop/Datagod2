// Time budget for any single network call made from middleware.ts. Vercel kills
// middleware that doesn't respond in time (504 MIDDLEWARE_INVOCATION_TIMEOUT), so
// a slow Supabase/Upstash call must not be allowed to hang every page load.
export const MIDDLEWARE_CALL_TIMEOUT_MS = 1500

export const TIMED_OUT = Symbol("timed_out")

/**
 * Resolves with the promise's value, or with TIMED_OUT if it hasn't settled within
 * `ms`. A rejection still rejects, so callers' existing error handling is unchanged.
 * The underlying call is not cancelled; its late result is simply ignored.
 */
export function withinTimeout<T>(p: PromiseLike<T>, ms: number = MIDDLEWARE_CALL_TIMEOUT_MS): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<typeof TIMED_OUT>(resolve => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms)
  })
  return Promise.race([Promise.resolve(p), timeout]).finally(() => clearTimeout(timer))
}
