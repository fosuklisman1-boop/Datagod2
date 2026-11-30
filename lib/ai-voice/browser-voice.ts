// Free "browser voice" call: the device's own SpeechRecognition + speechSynthesis talk to the existing Clings chat
// (via the same /api/ai/chat relay the Nuance call uses). React-free: every browser API is injected so it is unit-testable.
// listen -> a pause ends the user's turn -> relay.ask -> speak the answer -> listen again (barge-in stops the speech).
// Nothing here talks to Nuance: no token, no call rows, no caps. The chat route's own rate limit applies, and the call
// itself ends after IDLE_MS without a user turn or MAX_CALL_MS in total.
import type { RelayCard } from "./chat-relay"
import { CARD_COMMENTARY, FAILURE_COMMENTARY, PREFILL_COMMENTARY } from "./call-session"
import { toVoiceText } from "./mask"
import type { Turn } from "./transcript"

export const MIC_MESSAGE = "Allow the microphone to call."
export const NO_MIC_MESSAGE = "No microphone was found."
export const UNSUPPORTED_MESSAGE = "Voice calls aren't available on this browser. You can keep chatting here."
export const BROKEN_MESSAGE = "Voice isn't working on this browser. You can keep chatting here."
/** Spoken before the call hangs itself up (idle or too long), then shown as the end message. */
export const END_LINE = "I'll end the call now. You can keep chatting here."

/** A final result followed by this much quiet ends the user's turn. */
export const SILENCE_MS = 1200
export const RELAY_TIMEOUT_MS = 45_000
/** No user turn for this long ends the call (owner decision D4). */
export const IDLE_MS = 120_000
/** Longest browser-voice call (owner decision D4). */
export const MAX_CALL_MS = 900_000
/** Recognition that never starts (mic prompt ignored, engine stuck) ends the call with MIC_MESSAGE. */
export const START_TIMEOUT_MS = 20_000
/** Longest answer spoken aloud; the full text always stays in the captions. */
export const MAX_SPOKEN_CHARS = 600
/** Speech is queued in chunks of whole sentences up to about this long (long utterances get cut off in Chrome). */
export const SPEECH_CHUNK_CHARS = 180
const RESTART_DELAY_MS = 250
/** A recognition session shorter than this (or one that never started) counts toward the restart breaker. */
const RAPID_RESTART_MS = 500
const MAX_EMPTY_RESTARTS = 5
/** The closing line ends the call even if the speech engine never reports its end. */
const CLOSE_FALLBACK_MS = 8000
/** Share of heard words found in what Clings is saying for a result to count as her own voice. */
const ECHO_RATIO = 0.6
/** Fewer heard words than this are echo only when they match the window word for word, in order. */
const ECHO_MIN_WORDS = 3
/** Echo window: this much of the finished chunks, plus the current chunk up to the spoken position + ECHO_AHEAD_CHARS. */
const ECHO_RECENT_CHARS = 120
const ECHO_AHEAD_CHARS = 30
/** The recogniser finalises her last phrase up to ~1.5 s after she stops: keep filtering echo this long. */
export const ECHO_GRACE_MS = 2000

/** Per-question side effects from the chat hand-off. Calls from a stale question are ignored. */
export interface RelaySink {
  cards(found: RelayCard[]): void
  prefill(data: unknown): void
  buttons(buttons: unknown[]): void
}
export interface BrowserRelay {
  ask(
    history: Turn[],
    signal: AbortSignal,
    sink: RelaySink,
  ): Promise<{ text: string; cards: Array<{ id: string; summary: string }>; prefilled?: boolean }>
}

export interface RecognitionResultLike {
  readonly isFinal: boolean
  readonly length: number
  readonly [index: number]: { transcript: string }
}
export interface RecognitionEventLike {
  resultIndex: number
  results: ArrayLike<RecognitionResultLike>
}
export interface RecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  onstart: (() => void) | null
  onresult: ((e: RecognitionEventLike) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export interface VoiceLike {
  lang: string
  name?: string
}
export interface UtteranceLike {
  text: string
  lang: string
  rate: number
  voice: VoiceLike | null
  onend: (() => void) | null
  onerror: (() => void) | null
  onboundary: ((e: { charIndex: number }) => void) | null
}
export interface SynthLike {
  readonly speaking: boolean
  speak(u: UtteranceLike): void
  cancel(): void
  getVoices(): VoiceLike[]
}

export type BrowserVoiceState = "idle" | "starting" | "live" | "ended"
/** `content` is the caption (always the full answer); `historyContent` is what the model is told was said after a barge-in. */
export type VoiceTurn = Turn & { interrupted?: boolean; historyContent?: string }

export interface BrowserVoiceSnapshot {
  state: BrowserVoiceState
  mode: "voice"
  captions: Turn[]
  cards: RelayCard[]
  muted: boolean
  speaking: "user" | "assistant" | null
  endMessage?: string
}

export interface BrowserVoiceDeps {
  recognition: () => RecognitionLike | null
  synth: SynthLike | null
  relay: BrowserRelay
  assistantName: () => string
  lang?: string
  /** Defaults to `new SpeechSynthesisUtterance(text)`. */
  createUtterance?: (text: string) => UtteranceLike
  onCallEnded?: (turns: Turn[], cards: RelayCard[]) => void
  /** The storefront order form data from a hand-off (relay -> sink.prefill), current question only. */
  onCheckoutPrefill?: (data: unknown) => void
  /** Quick-action buttons from a hand-off (relay -> sink.buttons), current question only. */
  onActionButtons?: (buttons: unknown[]) => void
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (h: unknown) => void
  now?: () => number
}

type SpeechWindow = {
  SpeechRecognition?: unknown
  webkitSpeechRecognition?: unknown
  speechSynthesis?: unknown
}

/** True when this browser has both speech recognition and speech synthesis. */
export function isBrowserVoiceSupported(win: SpeechWindow | null | undefined): boolean {
  if (!win) return false
  return !!(win.SpeechRecognition || win.webkitSpeechRecognition) && !!win.speechSynthesis
}

/** Plain text for the speaker: markdown stripped, ASCII only, no number masking (nothing leaves the device), capped. */
export function toSpokenText(text: string, max = MAX_SPOKEN_CHARS): string {
  const s = toVoiceText(text).replace(/[`*~|]/g, "").replace(/\s+/g, " ").trim()
  if (s.length <= max) return s
  const slice = s.slice(0, max)
  const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "))
  if (sentenceEnd > max * 0.5) return slice.slice(0, sentenceEnd + 1)
  const space = slice.lastIndexOf(" ")
  return (space > 0 ? slice.slice(0, space) : slice).trimEnd()
}

/** Whole sentences grouped into chunks of up to SPEECH_CHUNK_CHARS (a single longer sentence is its own chunk). */
export function splitForSpeech(text: string, max = SPEECH_CHUNK_CHARS): string[] {
  const s = text.replace(/\s+/g, " ").trim()
  if (!s) return []
  const sentences = s.split(/(?<=[.!?])\s+/)
  const chunks: string[] = []
  let cur = ""
  for (const sentence of sentences) {
    if (cur && cur.length + 1 + sentence.length > max) {
      chunks.push(cur)
      cur = sentence
    } else {
      cur = cur ? `${cur} ${sentence}` : sentence
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean)

/**
 * The recogniser heard Clings herself. `window` is only what she is saying right now (see ECHO_RECENT_CHARS), so a
 * short genuine reply like "yes" is not dropped just because the word appears somewhere in a long answer.
 * 3+ heard words: echo when at least ECHO_RATIO of them are in the window. Fewer: echo only as an in-order run in it.
 */
export function isEcho(heard: string, window: string): boolean {
  const h = words(heard)
  if (h.length === 0) return false
  const w = words(window)
  if (w.length === 0) return false
  if (h.length < ECHO_MIN_WORDS) {
    for (let i = 0; i + h.length <= w.length; i++) {
      if (h.every((x, j) => w[i + j] === x)) return true
    }
    return false
  }
  const said = new Set(w)
  const inSpeech = h.filter((x) => said.has(x)).length
  return inSpeech / h.length >= ECHO_RATIO
}

export function pickVoice(voices: VoiceLike[], lang: string): VoiceLike | null {
  const want = lang.toLowerCase()
  const exact = voices.find((v) => v.lang.toLowerCase().replace("_", "-") === want)
  if (exact) return exact
  const english = voices.filter((v) => v.lang.toLowerCase().startsWith("en"))
  const sameFamily = english.find((v) => v.lang.toLowerCase().startsWith(want.slice(0, 2)))
  return sameFamily ?? english[0] ?? null
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length

const CARD_OUTCOME_LINE = {
  confirmed: "Done, that's confirmed.",
  cancelled: "Okay, I've cancelled that.",
  already_placed: "That one was already placed.",
  failed: "That didn't go through. Please try again, or use the text chat.",
} as const

const INITIAL: BrowserVoiceSnapshot = { state: "idle", mode: "voice", captions: [], cards: [], muted: false, speaking: null }

export function createBrowserVoice(deps: BrowserVoiceDeps) {
  const setT = deps.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearT = deps.clearTimeout ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>))
  const now = deps.now ?? (() => Date.now())
  const synth = deps.synth

  const lang = () =>
    deps.lang ?? (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("en") ? navigator.language : "en-GB")

  let snap: BrowserVoiceSnapshot = { ...INITIAL }
  const listeners = new Set<() => void>()

  let gen = 0
  let finished = true
  /** The closing line is being spoken: recognition is off, the call ends when the speech does. */
  let closing = false
  let rec: RecognitionLike | null = null
  let turns: VoiceTurn[] = []
  let cards: RelayCard[] = []
  let finalBuf = ""
  let interim = ""
  let thinking = false
  let muted = false
  let askToken = 0
  let inflight: AbortController | null = null
  let endMessage: string | undefined
  let state: BrowserVoiceState = "idle"

  // timers
  let silenceTimer: unknown = null
  let restartTimer: unknown = null
  let askTimer: unknown = null
  let idleTimer: unknown = null
  let maxTimer: unknown = null
  let startTimer: unknown = null
  let closeTimer: unknown = null

  // restart breaker
  let lastStartAt = 0
  let startedSinceRestart = false
  let emptyRestarts = 0

  // speech queue
  let utt: UtteranceLike | null = null
  let speechQueue: string[] = []
  /** Chunks of the current speech already finished. */
  let spokenDone = ""
  let spokenChars = 0
  /** The engine reports word boundaries for the current chunk (some don't: then the whole chunk is the window). */
  let boundarySeen = false
  /** What she last said, still filtered as echo until `echoUntil` (her speech ended naturally). */
  let graceText = ""
  let echoUntil = 0
  let afterSpeech: (() => void) | null = null

  function publish() {
    const pending = `${finalBuf} ${interim}`.trim()
    const captions: Turn[] = turns.map((t) => ({ role: t.role, content: t.content }))
    if (thinking) captions.push({ role: "assistant", content: "…thinking" })
    if (pending) captions.push({ role: "user", content: pending })
    snap = {
      state,
      mode: "voice",
      captions,
      cards,
      muted,
      speaking: utt ? "assistant" : pending && !muted ? "user" : null,
      endMessage,
    }
    listeners.forEach((l) => l())
  }

  function clear(h: unknown): null {
    if (h !== null) clearT(h)
    return null
  }
  const clearSilence = () => (silenceTimer = clear(silenceTimer))
  const clearRestart = () => (restartTimer = clear(restartTimer))

  function abortInflight() {
    askTimer = clear(askTimer)
    const ac = inflight
    inflight = null
    ac?.abort()
  }

  function armIdle(my: number) {
    idleTimer = clear(idleTimer)
    idleTimer = setT(() => {
      idleTimer = null
      if (my !== gen || finished || closing) return
      // Clings is still working on (or really saying) an answer: that is not the caller being idle. Only trust `utt`
      // while the engine reports speaking, so a lost onend can't hold the call open until MAX_CALL_MS.
      // The idle limit also runs while muted, on purpose: a call left muted for IDLE_MS ends.
      if (thinking || (utt && synth?.speaking)) return armIdle(my)
      wrapUp()
    }, IDLE_MS)
  }

  /** The part of her speech the recogniser could be hearing right now. `full`: the whole current chunk. */
  function speechWindow(full: boolean): string {
    const prev = spokenDone.slice(-ECHO_RECENT_CHARS)
    const cur = utt ? (full || !boundarySeen ? utt.text : utt.text.slice(0, spokenChars + ECHO_AHEAD_CHARS)) : ""
    return `${prev} ${cur}`.trim()
  }

  /** Text to test results against for echo: her current speech, or her last words during the grace period. */
  function echoWindow(): string {
    if (utt) return speechWindow(false)
    return now() < echoUntil ? graceText : ""
  }

  function cancelSpeech() {
    utt = null
    speechQueue = []
    spokenDone = ""
    spokenChars = 0
    boundarySeen = false
    graceText = ""
    echoUntil = 0
    try {
      synth?.cancel()
    } catch {
      // noop
    }
  }

  function speakNext() {
    const next = speechQueue.shift()
    if (next === undefined || !synth) {
      utt = null
      const after = afterSpeech
      afterSpeech = null
      after?.()
      return
    }
    const l = lang()
    const u = deps.createUtterance ? deps.createUtterance(next) : (new SpeechSynthesisUtterance(next) as unknown as UtteranceLike)
    u.text = next
    u.lang = l
    u.rate = 1
    try {
      u.voice = pickVoice(synth.getVoices(), l)
    } catch {
      // no voice list yet: the engine's default voice is used
    }
    spokenChars = 0
    boundarySeen = false
    utt = u
    const done = () => {
      if (utt !== u) return // cancelled or replaced: never continue an old queue
      if (speechQueue.length === 0) {
        // Her last chunk ended: the recogniser may still finalise it in a moment. Keep filtering it as echo.
        graceText = speechWindow(true)
        echoUntil = now() + ECHO_GRACE_MS
      }
      spokenDone = spokenDone ? `${spokenDone} ${u.text}` : u.text
      speakNext()
      publish()
    }
    u.onend = done
    u.onerror = done
    u.onboundary = (e) => {
      if (utt === u && typeof e.charIndex === "number") {
        spokenChars = e.charIndex
        boundarySeen = true
      }
    }
    try {
      synth.speak(u)
    } catch {
      utt = null
      speechQueue = []
      const after = afterSpeech
      afterSpeech = null
      after?.()
    }
  }

  /** Speak `text` sentence-chunk by sentence-chunk; any earlier speech (and its queue) is cancelled. */
  function speak(text: string) {
    if (!synth || !text.trim()) return
    cancelSpeech()
    speechQueue = splitForSpeech(text)
    speakNext()
  }

  /** The user talked over Clings: stop the speech; the model is told only what was already said. */
  function bargeIn() {
    const u = utt
    const said = [spokenDone, u ? u.text.slice(0, spokenChars).trim() : ""].filter(Boolean).join(" ").trim()
    cancelSpeech()
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "assistant") {
        turns[i] = { ...turns[i], interrupted: true, ...(said ? { historyContent: `${said}…` } : {}) }
        break
      }
    }
  }

  async function ask(my: number) {
    abortInflight() // a newer question: the older answer and its side effects are dropped
    thinking = true
    const token = ++askToken
    const ac = new AbortController()
    inflight = ac
    publish()
    const current = () => my === gen && token === askToken && !finished && !ac.signal.aborted
    const sink: RelaySink = {
      cards(found) {
        if (!current()) return
        const known = new Set(cards.map((c) => c.id))
        const fresh = found.filter((c) => !known.has(c.id))
        if (fresh.length === 0) return
        cards = [...cards, ...fresh]
        publish()
      },
      prefill(data) {
        if (current()) deps.onCheckoutPrefill?.(data)
      },
      buttons(b) {
        if (current()) deps.onActionButtons?.(b)
      },
    }
    const history: Turn[] = turns.map((t) => ({ role: t.role, content: t.historyContent ?? t.content }))
    let res: Awaited<ReturnType<BrowserRelay["ask"]>> | null = null
    try {
      const aborted = new Promise<never>((_, reject) => {
        ac.signal.addEventListener("abort", () => reject(new Error("relay aborted")), { once: true })
      })
      askTimer = setT(() => {
        askTimer = null
        ac.abort() // timeout: the request is cancelled and anything it still sends is ignored
      }, RELAY_TIMEOUT_MS)
      res = await Promise.race([deps.relay.ask(history, ac.signal, sink), aborted])
    } catch {
      res = null
    } finally {
      if (inflight === ac) {
        askTimer = clear(askTimer)
        inflight = null
      }
    }
    if (my !== gen || token !== askToken || finished || closing) return // hung up, or the user spoke again: stale
    thinking = false
    let caption: string
    let spoken: string
    if (res?.prefilled) {
      caption = spoken = PREFILL_COMMENTARY
    } else if (res && res.cards.length > 0) {
      caption = spoken = `${CARD_COMMENTARY} ${res.cards[0].summary}`
    } else if (res && res.text.trim()) {
      caption = res.text.trim()
      spoken = toSpokenText(res.text)
    } else {
      caption = spoken = FAILURE_COMMENTARY
    }
    turns.push({ role: "assistant", content: caption })
    speak(spoken)
    publish()
  }

  function endUserTurn(my: number) {
    clearSilence()
    if (my !== gen || finished || closing) return
    const text = `${finalBuf} ${interim}`.trim()
    finalBuf = ""
    interim = ""
    if (!text) return publish()
    if (utt) bargeIn() // the caller took a turn while Clings was still talking
    armIdle(my)
    const last = turns[turns.length - 1]
    // Spoke again before Clings answered: one user turn, one question.
    if (last && last.role === "user") turns[turns.length - 1] = { ...last, content: `${last.content} ${text}` }
    else turns.push({ role: "user", content: text })
    void ask(my)
  }

  function detachRecognition() {
    const r = rec
    rec = null
    if (r) {
      r.onstart = r.onresult = r.onerror = r.onend = null
      try {
        r.abort()
      } catch {
        // noop
      }
    }
  }

  function clearAllTimers() {
    clearSilence()
    clearRestart()
    idleTimer = clear(idleTimer)
    maxTimer = clear(maxTimer)
    startTimer = clear(startTimer)
    closeTimer = clear(closeTimer)
  }

  function finish(message?: string) {
    if (finished) return
    gen++
    finished = true
    closing = false
    afterSpeech = null
    clearAllTimers()
    abortInflight()
    detachRecognition()
    cancelSpeech()
    thinking = false
    finalBuf = ""
    interim = ""
    muted = false
    state = "ended"
    endMessage = message
    publish()
    const settled: Turn[] = turns.map((t) => ({ role: t.role, content: t.content }))
    if (settled.length > 0 || cards.length > 0) deps.onCallEnded?.(settled, cards)
  }

  /** Idle or too long: stop listening, say the closing line, then end the call with it. */
  function wrapUp() {
    if (finished || closing) return
    closing = true
    clearAllTimers()
    abortInflight()
    detachRecognition()
    thinking = false
    finalBuf = ""
    interim = ""
    turns.push({ role: "assistant", content: END_LINE })
    closeTimer = setT(() => {
      closeTimer = null
      finish(END_LINE)
    }, CLOSE_FALLBACK_MS)
    cancelSpeech()
    afterSpeech = () => finish(END_LINE)
    speak(END_LINE)
    if (!finished) publish()
  }

  function scheduleRestart(my: number) {
    // A session that never started, or ended at once, with no result since: the engine may be broken.
    const quick = !startedSinceRestart || now() - lastStartAt < RAPID_RESTART_MS
    emptyRestarts = quick ? emptyRestarts + 1 : 0
    startedSinceRestart = false
    if (emptyRestarts >= MAX_EMPTY_RESTARTS) return finish(BROKEN_MESSAGE)
    clearRestart()
    restartTimer = setT(() => {
      restartTimer = null
      if (my !== gen || finished || closing || muted || !rec) return
      try {
        rec.start()
      } catch {
        // already running
      }
    }, RESTART_DELAY_MS)
  }

  function attach(r: RecognitionLike, my: number) {
    r.onstart = () => {
      if (my !== gen || finished || closing) return
      lastStartAt = now()
      startedSinceRestart = true
      if (state === "starting") {
        state = "live"
        startTimer = clear(startTimer)
        publish()
      }
    }
    r.onresult = (e) => {
      if (my !== gen || finished || closing || muted) return
      emptyRestarts = 0
      // What she is saying now, or her last words for ECHO_GRACE_MS after she stopped.
      const echoText = echoWindow()
      let interimPart = ""
      let heardCaller = false
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]
        const t = res?.[0]?.transcript ?? ""
        // Her own voice coming back through the mic: not the caller.
        if (echoText && isEcho(t, echoText)) continue
        if (t.trim()) heardCaller = true
        if (res?.isFinal) finalBuf = `${finalBuf} ${t}`.trim()
        else interimPart += t
      }
      interim = interimPart.trim()
      clearSilence()
      if (heardCaller) armIdle(my)
      const text = `${finalBuf} ${interim}`.trim()
      if (!text) return publish()
      if (utt && wordCount(interim) >= 2) bargeIn()
      // Last result final and nothing still being said: a quiet moment ends the turn.
      if (!interim && finalBuf) silenceTimer = setT(() => endUserTurn(my), SILENCE_MS)
      publish()
    }
    r.onerror = (e) => {
      if (my !== gen || finished || closing) return
      switch (e.error) {
        case "not-allowed":
        case "service-not-allowed":
          return finish(MIC_MESSAGE)
        case "audio-capture":
          return finish(NO_MIC_MESSAGE)
        case "network":
          return finish(BROKEN_MESSAGE)
        default:
          return // no-speech, aborted, ...: keep listening; "end" restarts
      }
    }
    r.onend = () => {
      if (my !== gen || finished || closing) return
      if (finalBuf || interim) endUserTurn(my) // the engine stopped mid-turn: send what we have
      if (state === "live" && !muted) scheduleRestart(my)
    }
  }

  function start() {
    if (state === "starting" || state === "live") return
    const my = ++gen
    turns = []
    cards = []
    finalBuf = ""
    interim = ""
    thinking = false
    muted = false
    closing = false
    askToken++
    emptyRestarts = 0
    startedSinceRestart = false
    lastStartAt = 0
    endMessage = undefined
    afterSpeech = null
    utt = null
    finished = false
    state = "starting"
    const r = deps.recognition()
    if (!r || !synth) {
      rec = null
      return finish(UNSUPPORTED_MESSAGE)
    }
    r.continuous = true
    r.interimResults = true
    r.lang = lang()
    rec = r
    attach(r, my)
    startTimer = setT(() => {
      startTimer = null
      if (my === gen && !finished && state === "starting") finish(MIC_MESSAGE)
    }, START_TIMEOUT_MS)
    maxTimer = setT(() => {
      maxTimer = null
      if (my === gen) wrapUp()
    }, MAX_CALL_MS)
    armIdle(my)
    publish()
    try {
      r.start()
    } catch {
      return finish(MIC_MESSAGE)
    }
    if (my !== gen || finished) return
    // Spoken here, synchronously in the tap that started the call: iOS only lets a user gesture unlock speech.
    const greeting = `Hi, I'm ${deps.assistantName()}. How can I help?`
    turns.push({ role: "assistant", content: greeting })
    speak(greeting)
    publish()
  }

  function hangUp() {
    if (state === "starting" || state === "live") finish()
  }

  function toggleMute() {
    if (state !== "live" || finished || closing) return
    muted = !muted
    const r = rec
    if (muted) {
      clearSilence()
      clearRestart()
      finalBuf = ""
      interim = ""
      try {
        r?.abort()
      } catch {
        // noop
      }
    } else {
      try {
        r?.start()
      } catch {
        // Still settling from the abort ("already started"): try again shortly; a later onend also restarts.
        scheduleRestart(gen)
      }
    }
    publish()
  }

  function onCardOutcome(o: { summary: string; outcome: keyof typeof CARD_OUTCOME_LINE }) {
    if (finished || closing || state !== "live") return
    const line = CARD_OUTCOME_LINE[o.outcome]
    turns.push({ role: "assistant", content: line })
    speak(line)
    publish()
  }

  return {
    getSnapshot: () => snap,
    subscribe(l: () => void) {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    start,
    hangUp,
    toggleMute,
    onCardOutcome,
    /** The page is being hidden or closed: stop listening and speaking now. */
    pageHide: hangUp,
    /** Component unmounted: end the call (mic and speaker off). */
    dispose: hangUp,
  }
}

export type BrowserVoiceController = ReturnType<typeof createBrowserVoice>
