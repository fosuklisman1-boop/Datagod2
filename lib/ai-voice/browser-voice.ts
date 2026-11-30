// Free "browser voice" call: the device's own SpeechRecognition + speechSynthesis talk to the existing Clings chat
// (via the same ChatRelay the Nuance call uses). React-free: every browser API is injected so it is unit-testable.
// listen -> a pause ends the user's turn -> relay.ask -> speak the answer -> listen again (barge-in stops the speech).
// Nothing here talks to Nuance: no token, no call rows, no caps. The chat route's own rate limit applies.
import type { RelayCard } from "./chat-relay"
import { CARD_COMMENTARY, FAILURE_COMMENTARY, PREFILL_COMMENTARY, type ChatRelay } from "./call-session"
import { toVoiceText } from "./mask"
import type { Turn } from "./transcript"

export const MIC_MESSAGE = "Allow the microphone to call."
export const NO_MIC_MESSAGE = "No microphone was found."
export const OFFLINE_MESSAGE = "Voice needs an internet connection. You can keep chatting here."
export const UNSUPPORTED_MESSAGE = "Voice calls aren't available on this browser. You can keep chatting here."
export const BROKEN_MESSAGE = "Voice isn't working on this browser. You can keep chatting here."

/** A final result followed by this much quiet ends the user's turn. */
export const SILENCE_MS = 1200
export const RELAY_TIMEOUT_MS = 45_000
/** Longest answer spoken aloud; the full text always stays in the captions. */
export const MAX_SPOKEN_CHARS = 600
const RESTART_DELAY_MS = 250
const RAPID_RESTART_MS = 500
const MAX_RAPID_RESTARTS = 5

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
export type VoiceTurn = Turn & { interrupted?: boolean }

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
  relay: ChatRelay
  assistantName: () => string
  lang?: string
  /** Defaults to `new SpeechSynthesisUtterance(text)`. */
  createUtterance?: (text: string) => UtteranceLike
  onCallEnded?: (turns: Turn[], cards: RelayCard[]) => void
  /** The storefront order form data from a hand-off (relay -> receivePrefill). */
  onCheckoutPrefill?: (data: unknown) => void
  /** Quick-action buttons from a hand-off (relay -> receiveButtons). */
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
  let rec: RecognitionLike | null = null
  let turns: VoiceTurn[] = []
  let cards: RelayCard[] = []
  let finalBuf = ""
  let interim = ""
  let thinking = false
  let muted = false
  let askToken = 0
  let silenceTimer: unknown = null
  let restartTimer: unknown = null
  let lastStartAt = 0
  let rapidRestarts = 0
  let endMessage: string | undefined
  let state: BrowserVoiceState = "idle"
  let utt: UtteranceLike | null = null
  let spokenChars = 0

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

  const clearSilence = () => {
    if (silenceTimer !== null) {
      clearT(silenceTimer)
      silenceTimer = null
    }
  }
  const clearRestart = () => {
    if (restartTimer !== null) {
      clearT(restartTimer)
      restartTimer = null
    }
  }

  function cancelSpeech() {
    utt = null
    try {
      synth?.cancel()
    } catch {
      // noop
    }
  }

  function speak(text: string) {
    if (!synth || !text.trim()) return
    cancelSpeech()
    const l = lang()
    const u = deps.createUtterance
      ? deps.createUtterance(text)
      : (new SpeechSynthesisUtterance(text) as unknown as UtteranceLike)
    u.text = text
    u.lang = l
    u.rate = 1
    try {
      u.voice = pickVoice(synth.getVoices(), l)
    } catch {
      // no voice list yet: the engine's default voice is used
    }
    spokenChars = 0
    utt = u
    const done = () => {
      if (utt === u) {
        utt = null
        publish()
      }
    }
    u.onend = done
    u.onerror = done
    u.onboundary = (e) => {
      if (utt === u && typeof e.charIndex === "number") spokenChars = e.charIndex
    }
    try {
      synth.speak(u)
    } catch {
      utt = null
    }
  }

  /** The user talked over Clings: stop the speech and keep what was already said. */
  function bargeIn() {
    const u = utt
    const said = u ? u.text.slice(0, spokenChars).trim() : ""
    cancelSpeech()
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i].role === "assistant") {
        turns[i] = { ...turns[i], interrupted: true, ...(said ? { content: `${said}…` } : {}) }
        break
      }
    }
  }

  async function ask(my: number) {
    thinking = true
    const token = ++askToken
    publish()
    const history: Turn[] = turns.map((t) => ({ role: t.role, content: t.content }))
    let timer: unknown
    let res: Awaited<ReturnType<ChatRelay["ask"]>> | null = null
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setT(() => reject(new Error("relay timeout")), RELAY_TIMEOUT_MS)
      })
      res = await Promise.race([deps.relay.ask(history), timeout])
    } catch {
      res = null
    } finally {
      if (timer !== undefined) clearT(timer)
    }
    if (my !== gen || token !== askToken) return // hung up, or the user spoke again: this answer is stale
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
    if (my !== gen || finished) return
    const text = `${finalBuf} ${interim}`.trim()
    finalBuf = ""
    interim = ""
    if (!text) return publish()
    const last = turns[turns.length - 1]
    // Spoke again before Clings answered: one user turn, one question.
    if (last && last.role === "user") turns[turns.length - 1] = { ...last, content: `${last.content} ${text}` }
    else turns.push({ role: "user", content: text })
    void ask(my)
  }

  function finish(message?: string) {
    if (finished) return
    gen++
    finished = true
    clearSilence()
    clearRestart()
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

  function scheduleRestart(my: number) {
    if (now() - lastStartAt < RAPID_RESTART_MS) rapidRestarts++
    else rapidRestarts = 0
    if (rapidRestarts >= MAX_RAPID_RESTARTS) return finish(BROKEN_MESSAGE)
    clearRestart()
    restartTimer = setT(() => {
      restartTimer = null
      if (my !== gen || finished || muted || !rec) return
      try {
        rec.start()
      } catch {
        // already running
      }
    }, RESTART_DELAY_MS)
  }

  function attach(r: RecognitionLike, my: number) {
    r.onstart = () => {
      if (my !== gen || finished) return
      lastStartAt = now()
      if (state === "starting") {
        state = "live"
        const greeting = `Hi, I'm ${deps.assistantName()}. How can I help?`
        turns.push({ role: "assistant", content: greeting })
        speak(greeting)
        publish()
      }
    }
    r.onresult = (e) => {
      if (my !== gen || finished || muted) return
      let interimPart = ""
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i]
        const t = res?.[0]?.transcript ?? ""
        if (res?.isFinal) finalBuf = `${finalBuf} ${t}`.trim()
        else interimPart += t
      }
      interim = interimPart.trim()
      clearSilence()
      const text = `${finalBuf} ${interim}`.trim()
      if (!text) return publish()
      if (wordCount(text) >= 2 && (utt || synth?.speaking)) bargeIn()
      // Last result final and nothing still being said: a quiet moment ends the turn.
      if (!interim && finalBuf) silenceTimer = setT(() => endUserTurn(my), SILENCE_MS)
      publish()
    }
    r.onerror = (e) => {
      if (my !== gen || finished) return
      switch (e.error) {
        case "not-allowed":
        case "service-not-allowed":
          return finish(MIC_MESSAGE)
        case "audio-capture":
          return finish(NO_MIC_MESSAGE)
        case "network":
          return finish(OFFLINE_MESSAGE)
        default:
          return // no-speech, aborted, ...: keep listening; "end" restarts
      }
    }
    r.onend = () => {
      if (my !== gen || finished) return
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
    askToken++
    rapidRestarts = 0
    lastStartAt = 0
    endMessage = undefined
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
    publish()
    try {
      r.start()
    } catch {
      finish(MIC_MESSAGE)
    }
  }

  function hangUp() {
    if (state === "starting" || state === "live") finish()
  }

  function toggleMute() {
    if (state !== "live" || finished) return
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
        // noop
      }
    }
    publish()
  }

  function onCardOutcome(o: { summary: string; outcome: keyof typeof CARD_OUTCOME_LINE }) {
    if (finished || state !== "live") return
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
    /** The relay found full card data: keep it for the panel (deduped by id). */
    receiveCards(found: RelayCard[]) {
      if (finished) return
      const known = new Set(cards.map((c) => c.id))
      const fresh = found.filter((c) => !known.has(c.id))
      if (fresh.length === 0) return
      cards = [...cards, ...fresh]
      publish()
    },
    receivePrefill(data: unknown) {
      if (!finished) deps.onCheckoutPrefill?.(data)
    },
    receiveButtons(buttons: unknown[]) {
      if (!finished) deps.onActionButtons?.(buttons)
    },
    /** The page is being hidden or closed: stop listening and speaking now. */
    pageHide: hangUp,
    /** Component unmounted: end the call (mic and speaker off). */
    dispose: hangUp,
  }
}

export type BrowserVoiceController = ReturnType<typeof createBrowserVoice>
