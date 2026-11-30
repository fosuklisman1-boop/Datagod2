import { describe, it, expect, vi } from "vitest"
import {
  createBrowserVoice,
  isBrowserVoiceSupported,
  pickVoice,
  toSpokenText,
  isEcho,
  splitForSpeech,
  MIC_MESSAGE,
  BROKEN_MESSAGE,
  END_LINE,
  UNSUPPORTED_MESSAGE,
  SILENCE_MS,
  RELAY_TIMEOUT_MS,
  IDLE_MS,
  ECHO_GRACE_MS,
  MAX_CALL_MS,
  START_TIMEOUT_MS,
  type RecognitionLike,
  type RecognitionEventLike,
  type RelaySink,
  type SynthLike,
  type UtteranceLike,
} from "./browser-voice"
import { CARD_COMMENTARY, FAILURE_COMMENTARY, PREFILL_COMMENTARY } from "./call-session"
import type { Turn } from "./transcript"

class FakeRec implements RecognitionLike {
  continuous = false
  interimResults = false
  lang = ""
  onstart: (() => void) | null = null
  onresult: ((e: RecognitionEventLike) => void) | null = null
  onerror: ((e: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  starts = 0
  aborts = 0
  /** false: start() does not fire onstart (the engine is slow, or never starts). */
  autoStart = true
  /** Next start() throws (e.g. "already started" while an abort is still settling). */
  throwOnStart = false
  start() {
    this.starts++
    if (this.throwOnStart) {
      this.throwOnStart = false
      throw new Error("InvalidStateError")
    }
    if (this.autoStart) this.onstart?.()
  }
  stop() {}
  abort() {
    this.aborts++
  }
  /** Emits one event; results are [text, isFinal] pairs, resultIndex 0. */
  say(...results: Array<[string, boolean]>) {
    this.onresult?.({
      resultIndex: 0,
      results: results.map(([t, f]) => Object.assign([{ transcript: t }], { isFinal: f })) as unknown as RecognitionEventLike["results"],
    })
  }
}

class FakeSynth implements SynthLike {
  speaking = false
  spoken: UtteranceLike[] = []
  cancels = 0
  speak(u: UtteranceLike) {
    this.spoken.push(u)
    this.speaking = true
  }
  cancel() {
    this.cancels++
    this.speaking = false
  }
  getVoices() {
    return [
      { lang: "fr-FR", name: "fr" },
      { lang: "en-US", name: "us" },
    ]
  }
}

function makeTimers() {
  let t = 0
  let id = 0
  const q: Array<{ id: number; at: number; fn: () => void }> = []
  return {
    setTimeout: (fn: () => void, ms: number) => {
      q.push({ id: ++id, at: t + ms, fn })
      return id
    },
    clearTimeout: (h: unknown) => {
      const i = q.findIndex((x) => x.id === h)
      if (i >= 0) q.splice(i, 1)
    },
    now: () => t,
    advance(ms: number) {
      t += ms
      for (;;) {
        const due = q.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)[0]
        if (!due) return
        q.splice(q.indexOf(due), 1)
        due.fn()
      }
    },
    pending: () => q.length,
  }
}

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

type Answer = { text: string; cards: Array<{ id: string; summary: string }>; prefilled?: boolean }
function setup(opts: { answer?: () => Promise<Answer>; autoStart?: boolean } = {}) {
  const rec = new FakeRec()
  if (opts.autoStart === false) rec.autoStart = false
  const synth = new FakeSynth()
  const timers = makeTimers()
  const asks: Turn[][] = []
  const signals: AbortSignal[] = []
  const sinks: RelaySink[] = []
  const relay = {
    ask: vi.fn((h: Turn[], signal: AbortSignal, sink: RelaySink) => {
      asks.push(h.map((x) => ({ ...x })))
      signals.push(signal)
      sinks.push(sink)
      return (opts.answer ?? (async () => ({ text: "Sure thing.", cards: [] })))()
    }),
  }
  const ended: Array<[Turn[], unknown[]]> = []
  const prefills: unknown[] = []
  const buttons: unknown[] = []
  const bv = createBrowserVoice({
    recognition: () => rec,
    synth,
    relay,
    assistantName: () => "Clings",
    lang: "en-GB",
    createUtterance: (text) => ({ text, lang: "", rate: 0, voice: null, onend: null, onerror: null, onboundary: null }),
    onCallEnded: (t, c) => ended.push([t, c]),
    onCheckoutPrefill: (d) => prefills.push(d),
    onActionButtons: (b) => buttons.push(b),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: timers.now,
  })
  return { rec, synth, timers, relay, asks, signals, sinks, ended, prefills, buttons, bv }
}

const CARD = { id: "d1", summary: "Buy data. Amount GHS 5", display: {}, expires_at: "", warnings: [] }
const GREETING = "Hi, I'm Clings. How can I help?"

/** The user says something and then goes quiet: the turn is sent. */
async function userSays(ctx: ReturnType<typeof setup>, text: string) {
  ctx.rec.say([text, true])
  ctx.timers.advance(SILENCE_MS)
  await flush()
}

describe("isBrowserVoiceSupported", () => {
  it("needs recognition and speech synthesis", () => {
    expect(isBrowserVoiceSupported({ SpeechRecognition: function () {}, speechSynthesis: {} })).toBe(true)
    expect(isBrowserVoiceSupported({ webkitSpeechRecognition: function () {}, speechSynthesis: {} })).toBe(true)
    expect(isBrowserVoiceSupported({ speechSynthesis: {} })).toBe(false)
    expect(isBrowserVoiceSupported({ SpeechRecognition: function () {} })).toBe(false)
    expect(isBrowserVoiceSupported(null)).toBe(false)
  })
})

describe("speech helpers", () => {
  it("strips markdown but keeps numbers and currency words", () => {
    const s = toSpokenText("**Total:** GH₵5.00 for 0241234567\n- [link](http://x.y) `code`")
    expect(s).not.toMatch(/[*`\[\]]/)
    expect(s).toContain("0241234567")
    expect(s).toContain("GHS 5.00")
  })
  it("caps long answers at a sentence", () => {
    const s = toSpokenText("Hello there. ".repeat(100))
    expect(s.length).toBeLessThanOrEqual(600)
    expect(s.endsWith(".")).toBe(true)
  })
  it("prefers an English voice matching the language", () => {
    expect(pickVoice([{ lang: "fr-FR" }, { lang: "en-US" }, { lang: "en-GB" }], "en-GB")?.lang).toBe("en-GB")
    expect(pickVoice([{ lang: "fr-FR" }, { lang: "en-US" }], "en-GB")?.lang).toBe("en-US")
    expect(pickVoice([{ lang: "fr-FR" }], "en-GB")).toBeNull()
  })
})

describe("createBrowserVoice", () => {
  it("start configures recognition and greets without calling the relay", () => {
    const c = setup()
    c.bv.start()
    expect(c.rec.continuous).toBe(true)
    expect(c.rec.interimResults).toBe(true)
    expect(c.rec.lang).toBe("en-GB")
    expect(c.bv.getSnapshot().state).toBe("live")
    expect(c.synth.spoken.map((u) => u.text)).toEqual(["Hi, I'm Clings. How can I help?"])
    expect(c.synth.spoken[0].voice?.lang).toBe("en-US")
    expect(c.synth.spoken[0].rate).toBe(1)
    expect(c.bv.getSnapshot().captions).toEqual([{ role: "assistant", content: "Hi, I'm Clings. How can I help?" }])
    expect(c.relay.ask).not.toHaveBeenCalled()
  })

  it("shows interim speech as a live user caption", () => {
    const c = setup()
    c.bv.start()
    c.rec.say(["what is my bal", false])
    const caps = c.bv.getSnapshot().captions
    expect(caps[caps.length - 1]).toEqual({ role: "user", content: "what is my bal" })
    expect(c.bv.getSnapshot().speaking).toBe("user")
  })

  it("a final result plus silence sends exactly one relay.ask with the history, and speaks the answer", async () => {
    const c = setup({ answer: async () => ({ text: "Your balance is **GHS 12**.", cards: [] }) })
    c.bv.start()
    c.rec.say(["what is my balance", true])
    expect(c.relay.ask).not.toHaveBeenCalled()
    c.timers.advance(SILENCE_MS - 1)
    expect(c.relay.ask).not.toHaveBeenCalled()
    c.timers.advance(1)
    expect(c.relay.ask).toHaveBeenCalledTimes(1)
    expect(c.bv.getSnapshot().captions.at(-1)?.content).toBe("…thinking")
    await flush()
    expect(c.asks[0]).toEqual([
      { role: "assistant", content: "Hi, I'm Clings. How can I help?" },
      { role: "user", content: "what is my balance" },
    ])
    expect(c.synth.spoken.at(-1)?.text).toBe("Your balance is GHS 12.")
    // captions keep the full text, markdown included
    expect(c.bv.getSnapshot().captions.at(-1)).toEqual({ role: "assistant", content: "Your balance is **GHS 12**." })
    expect(c.bv.getSnapshot().speaking).toBe("assistant")
    c.synth.spoken.at(-1)!.onend?.()
    expect(c.bv.getSnapshot().speaking).toBeNull()
  })

  it("new results while waiting push the silence timer back", () => {
    const c = setup()
    c.bv.start()
    c.rec.say(["send ten cedis", true])
    c.timers.advance(1000)
    c.rec.say(["to my friend", true])
    c.timers.advance(1000)
    expect(c.relay.ask).not.toHaveBeenCalled()
    c.timers.advance(200)
    expect(c.relay.ask).toHaveBeenCalledTimes(1)
    expect(c.asks[0].at(-1)?.content).toBe("send ten cedis to my friend")
  })

  it("cards: speaks the card commentary with the summary and keeps cards in the snapshot", async () => {
    const card = CARD
    const c = setup()
    c.relay.ask.mockImplementationOnce(async (_h: Turn[], _s: AbortSignal, sink: RelaySink) => {
      sink.cards([card])
      return { text: "ignored", cards: [{ id: "d1", summary: card.summary }] }
    })
    c.bv.start()
    await userSays(c, "buy 1gb")
    expect(c.synth.spoken.at(-1)?.text).toBe(`${CARD_COMMENTARY} Buy data. Amount GHS 5`)
    expect(c.bv.getSnapshot().cards).toEqual([card])
  })

  it("prefilled order form: speaks the prefill line; failures speak the failure line", async () => {
    const c = setup({ answer: async () => ({ text: "", cards: [], prefilled: true }) })
    c.bv.start()
    await userSays(c, "buy 1gb")
    expect(c.synth.spoken.at(-1)?.text).toBe(PREFILL_COMMENTARY)

    const f = setup({ answer: async () => { throw new Error("boom") } })
    f.bv.start()
    await userSays(f, "hello there")
    expect(f.synth.spoken.at(-1)?.text).toBe(FAILURE_COMMENTARY)

    const e = setup({ answer: async () => ({ text: "  ", cards: [] }) })
    e.bv.start()
    await userSays(e, "hello there")
    expect(e.synth.spoken.at(-1)?.text).toBe(FAILURE_COMMENTARY)
  })

  it("a relay that never answers times out after 45 s with the failure line", async () => {
    const c = setup({ answer: () => new Promise(() => {}) })
    c.bv.start()
    await userSays(c, "hello there")
    c.timers.advance(RELAY_TIMEOUT_MS)
    await flush()
    expect(c.synth.spoken.at(-1)?.text).toBe(FAILURE_COMMENTARY)
  })

  it("barge-in: two words while speaking cancel the speech, mark the turn interrupted and take the new turn", async () => {
    const c = setup({ answer: async () => ({ text: "Here is a very long answer about everything.", cards: [] }) })
    c.bv.start()
    await userSays(c, "tell me things")
    const u = c.synth.spoken.at(-1)!
    u.onboundary?.({ charIndex: 9 })
    const before = c.synth.cancels
    c.rec.say(["no wait", false])
    expect(c.synth.cancels).toBe(before + 1)
    expect(c.synth.speaking).toBe(false)
    expect(c.bv.getSnapshot().speaking).toBe("user")
    c.rec.say(["no wait stop", true])
    c.timers.advance(SILENCE_MS)
    await flush()
    expect(c.relay.ask).toHaveBeenCalledTimes(2)
    const history = c.asks[1]
    expect(history.at(-2)).toEqual({ role: "assistant", content: "Here is a…" })
    expect(history.at(-1)).toEqual({ role: "user", content: "no wait stop" })
  })

  it("one word does not barge in", async () => {
    const c = setup()
    c.bv.start() // greeting is speaking
    const before = c.synth.cancels
    c.rec.say(["okay", false])
    expect(c.synth.cancels).toBe(before)
    expect(c.synth.speaking).toBe(true)
  })

  it("speaking again before the answer arrives drops the first answer and asks once with both parts", async () => {
    const resolvers: Array<(a: Answer) => void> = []
    const c = setup({ answer: () => new Promise<Answer>((r) => resolvers.push(r)) })
    c.bv.start()
    await userSays(c, "send ten cedis")
    await userSays(c, "to kofi")
    expect(c.relay.ask).toHaveBeenCalledTimes(2)
    expect(c.asks[1].at(-1)).toEqual({ role: "user", content: "send ten cedis to kofi" })
    const spokenBefore = c.synth.spoken.length
    resolvers[0]({ text: "stale answer", cards: [] })
    await flush()
    expect(c.synth.spoken.length).toBe(spokenBefore)
    resolvers[1]({ text: "fresh answer", cards: [] })
    await flush()
    expect(c.synth.spoken.at(-1)?.text).toBe("fresh answer")
  })

  it("recognition end while live restarts it; a mid-turn end sends what was heard", async () => {
    const c = setup()
    c.bv.start()
    expect(c.rec.starts).toBe(1)
    c.rec.onend?.()
    c.timers.advance(300)
    expect(c.rec.starts).toBe(2)
    c.rec.say(["half a sentence", true])
    c.rec.onend?.()
    expect(c.relay.ask).toHaveBeenCalledTimes(1)
    c.timers.advance(300)
    expect(c.rec.starts).toBe(3)
  })

  it("an engine that keeps ending instantly is given up on", () => {
    const c = setup()
    c.bv.start()
    for (let i = 0; i < 10 && c.bv.getSnapshot().state === "live"; i++) {
      c.rec.onend?.()
      c.timers.advance(250)
    }
    expect(c.bv.getSnapshot().state).toBe("ended")
    expect(c.bv.getSnapshot().endMessage).toMatch(/isn't working/)
  })

  it("not-allowed ends the call with the microphone message; no-speech keeps listening", () => {
    const a = setup()
    a.bv.start()
    a.rec.onerror?.({ error: "no-speech" })
    expect(a.bv.getSnapshot().state).toBe("live")
    a.rec.onerror?.({ error: "not-allowed" })
    expect(a.bv.getSnapshot().state).toBe("ended")
    expect(a.bv.getSnapshot().endMessage).toBe(MIC_MESSAGE)
    expect(a.synth.speaking).toBe(false)

    const b = setup()
    b.bv.start()
    b.rec.onerror?.({ error: "service-not-allowed" })
    expect(b.bv.getSnapshot().endMessage).toBe(MIC_MESSAGE)
  })

  it("no recognition on this browser ends with the unsupported message", () => {
    const c = createBrowserVoice({ recognition: () => null, synth: new FakeSynth(), relay: { ask: vi.fn() }, assistantName: () => "Clings" })
    c.start()
    expect(c.getSnapshot().state).toBe("ended")
    expect(c.getSnapshot().endMessage).toBe(UNSUPPORTED_MESSAGE)
  })

  it("hangUp mid-relay: late answer ignored, nothing spoken, onCallEnded once with turns and cards", async () => {
    let resolve!: (a: Answer) => void
    const c = setup({ answer: () => new Promise<Answer>((r) => (resolve = r)) })
    c.bv.start()
    await userSays(c, "what is my balance")
    const spokenBefore = c.synth.spoken.length
    c.bv.hangUp()
    expect(c.bv.getSnapshot().state).toBe("ended")
    expect(c.rec.aborts).toBeGreaterThan(0)
    resolve({ text: "late", cards: [] })
    await flush()
    expect(c.synth.spoken.length).toBe(spokenBefore)
    expect(c.bv.getSnapshot().captions.map((t) => t.content)).not.toContain("late")
    expect(c.ended).toHaveLength(1)
    expect(c.ended[0][0]).toEqual([
      { role: "assistant", content: "Hi, I'm Clings. How can I help?" },
      { role: "user", content: "what is my balance" },
    ])
    c.bv.hangUp()
    c.bv.dispose()
    expect(c.ended).toHaveLength(1)
    expect(c.timers.pending()).toBe(0)
  })

  it("cards survive the end of the call", async () => {
    const card = CARD
    const c = setup()
    c.relay.ask.mockImplementationOnce(async (_h: Turn[], _s: AbortSignal, sink: RelaySink) => {
      sink.cards([card])
      return { text: "", cards: [{ id: card.id, summary: card.summary }] }
    })
    c.bv.start()
    await userSays(c, "buy one gig")
    c.bv.hangUp()
    expect(c.bv.getSnapshot().cards).toEqual([card])
    expect(c.ended[0][1]).toEqual([card])
  })

  it("mute stops recognition and nothing is sent until unmuted", async () => {
    const c = setup()
    c.bv.start()
    c.bv.toggleMute()
    expect(c.bv.getSnapshot().muted).toBe(true)
    expect(c.rec.aborts).toBe(1)
    c.rec.onend?.()
    c.timers.advance(1000)
    expect(c.rec.starts).toBe(1) // no restart while muted
    c.rec.say(["hello there", true])
    c.timers.advance(SILENCE_MS)
    await flush()
    expect(c.relay.ask).not.toHaveBeenCalled()
    c.bv.toggleMute()
    expect(c.bv.getSnapshot().muted).toBe(false)
    expect(c.rec.starts).toBe(2)
  })

  it("hand-off callbacks pass through for the current question and not after the call", async () => {
    let resolve!: (a: Answer) => void
    const c = setup({ answer: () => new Promise<Answer>((r) => (resolve = r)) })
    c.bv.start()
    await userSays(c, "buy one gig")
    c.sinks[0].prefill({ phone: "x" })
    c.sinks[0].buttons([{ label: "Pay" }])
    expect(c.prefills).toEqual([{ phone: "x" }])
    expect(c.buttons).toEqual([[{ label: "Pay" }]])
    c.bv.hangUp()
    c.sinks[0].prefill({ phone: "y" })
    expect(c.prefills).toHaveLength(1)
    resolve({ text: "", cards: [] })
    await flush()
  })

  describe("fix 1: stale relay side effects are dropped", () => {
    it("(a) the user speaks again before the answer: the first answer's cards/prefill/buttons don't land; it was aborted", async () => {
      const c = setup({ answer: () => new Promise<Answer>(() => {}) })
      c.bv.start()
      await userSays(c, "send ten cedis")
      await userSays(c, "to kofi")
      expect(c.signals[0].aborted).toBe(true)
      expect(c.signals[1].aborted).toBe(false)
      c.sinks[0].cards([CARD])
      c.sinks[0].prefill({ id: "p" })
      c.sinks[0].buttons([{ label: "x" }])
      expect(c.bv.getSnapshot().cards).toEqual([])
      expect(c.prefills).toEqual([])
      expect(c.buttons).toEqual([])
      c.sinks[1].cards([CARD])
      expect(c.bv.getSnapshot().cards).toEqual([CARD])
    })

    it("(b) after the 45 s timeout a late card doesn't land; the request was aborted", async () => {
      const c = setup({ answer: () => new Promise<Answer>(() => {}) })
      c.bv.start()
      await userSays(c, "hello there")
      c.timers.advance(RELAY_TIMEOUT_MS)
      await flush()
      expect(c.signals[0].aborted).toBe(true)
      expect(c.synth.spoken.at(-1)?.text).toBe(FAILURE_COMMENTARY)
      c.sinks[0].cards([CARD])
      c.sinks[0].prefill({ id: "p" })
      expect(c.bv.getSnapshot().cards).toEqual([])
      expect(c.prefills).toEqual([])
    })

    it("(c) hang up and start a new call: the old answer's card doesn't land; it was aborted", async () => {
      const c = setup({ answer: () => new Promise<Answer>(() => {}) })
      c.bv.start()
      await userSays(c, "buy one gig")
      c.bv.hangUp()
      expect(c.signals[0].aborted).toBe(true)
      c.bv.start()
      c.sinks[0].cards([CARD])
      c.sinks[0].buttons([{ label: "x" }])
      expect(c.bv.getSnapshot().cards).toEqual([])
      expect(c.buttons).toEqual([])
    })
  })

  describe("fix 2: echo of Clings' own voice", () => {
    it("is detected when most of the heard words are in what is being said", () => {
      expect(isEcho("how can I help", GREETING)).toBe(true)
      expect(isEcho("Hi I'm clings", GREETING)).toBe(true)
      expect(isEcho("buy me one gig", GREETING)).toBe(false)
      expect(isEcho("", GREETING)).toBe(false)
      expect(isEcho("help me", "")).toBe(false)
    })

    it("results that echo the greeting neither barge in nor become a user turn", async () => {
      const c = setup()
      c.bv.start()
      const before = c.synth.cancels
      c.rec.say(["how can I help", false])
      expect(c.synth.cancels).toBe(before)
      expect(c.bv.getSnapshot().speaking).toBe("assistant")
      c.rec.say(["how can I help", true])
      c.timers.advance(SILENCE_MS)
      await flush()
      expect(c.relay.ask).not.toHaveBeenCalled()
      expect(c.bv.getSnapshot().captions).toEqual([{ role: "assistant", content: GREETING }])
    })

    it("a non-echo interim still barges in", () => {
      const c = setup()
      c.bv.start()
      const before = c.synth.cancels
      c.rec.say(["buy data please", false])
      expect(c.synth.cancels).toBe(before + 1)
    })

    it("short replies (under 3 words) are echo only when they match the window in order", () => {
      expect(isEcho("yes", "no yes maybe")).toBe(true)
      expect(isEcho("two gb", "you have two GB left")).toBe(true)
      expect(isEcho("gb two", "you have two GB left")).toBe(false)
      expect(isEcho("yes", "the bundle is ready")).toBe(false)
    })
  })

  describe("echo round 2", () => {
    it("a FINAL echo arriving 1 s after her last chunk ended is ignored and is not caller activity", async () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      await userSays(c, "what is my balance") // user turn at t = SILENCE_MS: idle due at SILENCE_MS + IDLE_MS
      c.synth.spoken.at(-1)!.onend?.() // "Sure thing." finished
      c.timers.advance(1000)
      c.rec.say(["sure thing", true])
      c.timers.advance(SILENCE_MS)
      await flush()
      expect(c.relay.ask).toHaveBeenCalledTimes(1)
      expect(c.bv.getSnapshot().captions.at(-1)).toEqual({ role: "assistant", content: "Sure thing." })
      // not counted as activity: idle fires on the original schedule
      c.timers.advance(IDLE_MS - 1000 - SILENCE_MS - 1)
      expect(c.synth.spoken.at(-1)?.text).not.toBe(END_LINE)
      c.timers.advance(1)
      expect(c.synth.spoken.at(-1)?.text).toBe(END_LINE)
    })

    it("a different phrase in the grace period is accepted", async () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      await userSays(c, "what is my balance")
      c.synth.spoken.at(-1)!.onend?.()
      c.timers.advance(1000)
      await userSays(c, "buy data please")
      expect(c.relay.ask).toHaveBeenCalledTimes(2)
      expect(c.asks[1].at(-1)).toEqual({ role: "user", content: "buy data please" })
    })

    it("the same phrase after the 2 s grace period is accepted", async () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      await userSays(c, "what is my balance")
      c.synth.spoken.at(-1)!.onend?.()
      c.timers.advance(ECHO_GRACE_MS + 1)
      await userSays(c, "sure thing")
      expect(c.relay.ask).toHaveBeenCalledTimes(2)
    })

    const s1 =
      "Yes, your order went through and the bundle should arrive on the number you gave within a few minutes, though busy times can take a little longer."
    const s2 = "You can check the status on your orders page at any time."
    it("'yes' while she speaks is a user turn even though 'yes' is earlier in her answer; her current phrase is echo", async () => {
      expect(splitForSpeech(`${s1} ${s2}`)).toEqual([s1, s2])
      const c = setup({ answer: async () => ({ text: `${s1} ${s2}`, cards: [] }) })
      c.bv.start()
      await userSays(c, "did my order go through")
      c.synth.spoken.at(-1)!.onend?.() // chunk 1 done, chunk 2 speaking
      expect(c.synth.spoken.at(-1)?.text).toBe(s2)
      c.rec.say(["you can check the status", true])
      c.timers.advance(SILENCE_MS)
      await flush()
      expect(c.relay.ask).toHaveBeenCalledTimes(1)
      c.rec.say(["yes", true])
      c.timers.advance(SILENCE_MS)
      await flush()
      expect(c.relay.ask).toHaveBeenCalledTimes(2)
      expect(c.asks[1].at(-1)).toEqual({ role: "user", content: "yes" })
    })

    it("idle: a missing speech end (synth no longer speaking) does not keep the call open", () => {
      const c = setup()
      c.bv.start() // greeting utterance never reports onend
      c.synth.speaking = false
      c.timers.advance(IDLE_MS)
      expect(c.synth.spoken.at(-1)?.text).toBe(END_LINE)
    })
  })

  it("fix 3: the greeting is spoken synchronously inside start(), before recognition has started", () => {
    const c = setup({ autoStart: false })
    c.bv.start()
    expect(c.synth.spoken.map((u) => u.text)).toEqual([GREETING])
    expect(c.bv.getSnapshot().state).toBe("starting")
    c.rec.onstart?.()
    expect(c.bv.getSnapshot().state).toBe("live")
    expect(c.synth.spoken).toHaveLength(1)
    expect(c.bv.getSnapshot().captions).toEqual([{ role: "assistant", content: GREETING }])
  })

  it("fix 10: a call stuck starting for 20 s ends with the microphone message", () => {
    const c = setup({ autoStart: false })
    c.bv.start()
    c.timers.advance(START_TIMEOUT_MS - 1)
    expect(c.bv.getSnapshot().state).toBe("starting")
    c.timers.advance(1)
    expect(c.bv.getSnapshot().state).toBe("ended")
    expect(c.bv.getSnapshot().endMessage).toBe(MIC_MESSAGE)
  })

  describe("fix 5: restart breaker", () => {
    it("onend firing again and again without onstart ends the call as broken", () => {
      const c = setup()
      c.bv.start()
      c.rec.autoStart = false
      for (let i = 0; i < 10 && c.bv.getSnapshot().state === "live"; i++) {
        c.rec.onend?.()
        c.timers.advance(250)
      }
      expect(c.bv.getSnapshot().state).toBe("ended")
      expect(c.bv.getSnapshot().endMessage).toBe(BROKEN_MESSAGE)
    })

    it("a result between restarts resets the count", () => {
      const c = setup()
      c.bv.start()
      c.rec.autoStart = false
      for (let i = 0; i < 12; i++) {
        c.rec.onend?.()
        c.timers.advance(250)
        if (i % 3 === 2) c.rec.say(["um", false])
      }
      expect(c.bv.getSnapshot().state).toBe("live")
    })

    it("a quiet caller whose sessions start and run normally is not cut off", () => {
      const c = setup()
      c.bv.start()
      for (let i = 0; i < 10; i++) {
        c.timers.advance(8000)
        c.rec.onend?.()
        c.timers.advance(250)
      }
      expect(c.bv.getSnapshot().state).toBe("live")
    })
  })

  it("fix 6: if start() throws on unmute, a restart is scheduled", () => {
    const c = setup()
    c.bv.start()
    c.bv.toggleMute()
    c.rec.throwOnStart = true
    c.bv.toggleMute()
    expect(c.bv.getSnapshot().muted).toBe(false)
    expect(c.rec.starts).toBe(2)
    c.timers.advance(300)
    expect(c.rec.starts).toBe(3)
    expect(c.bv.getSnapshot().state).toBe("live")
  })

  it("fix 7: barge-in keeps the full answer in the captions; only the model history is shortened", async () => {
    const full = "Here is a very long answer about everything."
    const c = setup({ answer: async () => ({ text: full, cards: [] }) })
    c.bv.start()
    await userSays(c, "tell me things")
    c.synth.spoken.at(-1)!.onboundary?.({ charIndex: 9 })
    c.rec.say(["no wait", false])
    expect(c.bv.getSnapshot().captions.map((t) => t.content)).toContain(full)
    c.rec.say(["no wait stop", true])
    c.timers.advance(SILENCE_MS)
    await flush()
    expect(c.asks[1].at(-2)).toEqual({ role: "assistant", content: "Here is a…" })
    expect(c.bv.getSnapshot().captions.map((t) => t.content)).toContain(full)
  })

  describe("fix 8: long answers are spoken sentence by sentence", () => {
    const s1 = "The first sentence is quite long and talks about data bundles for every network in Ghana today."
    const s2 = "The second sentence explains the prices of the bundles and how long each one of them will last."
    const s3 = "The third sentence tells you how to pay."
    it("splitForSpeech keeps short text whole and splits long text at sentence ends", () => {
      expect(splitForSpeech(GREETING)).toEqual([GREETING])
      expect(splitForSpeech(`${s1} ${s2} ${s3}`)).toEqual([s1, `${s2} ${s3}`])
    })

    it("queues chunks: the next is spoken when the previous ends; cancel clears the queue", async () => {
      const c = setup({ answer: async () => ({ text: `${s1} ${s2} ${s3}`, cards: [] }) })
      c.bv.start()
      await userSays(c, "tell me about bundles")
      const first = c.synth.spoken.at(-1)!
      expect(first.text).toBe(s1)
      first.onend?.()
      expect(c.synth.spoken.at(-1)!.text).toBe(`${s2} ${s3}`)
      // barge in on the second chunk: the history keeps chunk 1 plus what was said of chunk 2
      c.synth.spoken.at(-1)!.onboundary?.({ charIndex: 10 })
      c.rec.say(["hold on please", false])
      const count = c.synth.spoken.length
      c.synth.spoken.at(-1)!.onend?.() // the cancelled utterance's late end must not speak more
      expect(c.synth.spoken.length).toBe(count)
      c.rec.say(["hold on please", true])
      c.timers.advance(SILENCE_MS)
      await flush()
      expect(c.asks[1].at(-2)).toEqual({ role: "assistant", content: `${s1} The second…` })
    })
  })

  it("fix 9: a network error ends with the 'isn't working' message", () => {
    const c = setup()
    c.bv.start()
    c.rec.onerror?.({ error: "network" })
    expect(c.bv.getSnapshot().endMessage).toBe(BROKEN_MESSAGE)
  })

  describe("D4: limits", () => {
    it("2 minutes with no user turn: says the closing line, then ends with it", () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.() // greeting finished
      c.timers.advance(IDLE_MS - 1)
      expect(c.synth.spoken.at(-1)?.text).toBe(GREETING)
      c.timers.advance(1)
      expect(END_LINE).toBe("I'll end the call now. You can keep chatting here.")
      expect(c.synth.spoken.at(-1)?.text).toBe(END_LINE)
      expect(c.rec.aborts).toBeGreaterThan(0)
      expect(c.bv.getSnapshot().state).toBe("live")
      c.synth.spoken.at(-1)!.onend?.()
      expect(c.bv.getSnapshot().state).toBe("ended")
      expect(c.bv.getSnapshot().endMessage).toBe(END_LINE)
      expect(c.timers.pending()).toBe(0)
    })

    it("the closing line still ends the call if the speech end never comes", () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      c.timers.advance(IDLE_MS)
      c.timers.advance(10_000)
      expect(c.bv.getSnapshot().state).toBe("ended")
      expect(c.bv.getSnapshot().endMessage).toBe(END_LINE)
    })

    it("a user turn resets the idle clock", async () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      c.timers.advance(IDLE_MS - 1000)
      await userSays(c, "what is my balance")
      c.synth.spoken.at(-1)!.onend?.()
      c.timers.advance(IDLE_MS - 2000)
      expect(c.synth.spoken.at(-1)?.text).not.toBe(END_LINE)
      expect(c.bv.getSnapshot().state).toBe("live")
    })

    it("15 minutes in total ends the call even when the user keeps talking", async () => {
      const c = setup()
      c.bv.start()
      for (let i = 0; i < 14; i++) {
        c.timers.advance(60_000)
        await userSays(c, `question number ${i}`)
        c.synth.spoken.at(-1)!.onend?.()
      }
      expect(c.synth.spoken.at(-1)?.text).not.toBe(END_LINE)
      c.timers.advance(MAX_CALL_MS - 14 * (60_000 + SILENCE_MS))
      expect(c.synth.spoken.at(-1)?.text).toBe(END_LINE)
      c.synth.spoken.at(-1)!.onend?.()
      expect(c.bv.getSnapshot().endMessage).toBe(END_LINE)
    })

    it("hanging up during the closing line ends at once", () => {
      const c = setup()
      c.bv.start()
      c.synth.spoken[0].onend?.()
      c.timers.advance(IDLE_MS)
      c.bv.hangUp()
      expect(c.bv.getSnapshot().state).toBe("ended")
      expect(c.timers.pending()).toBe(0)
    })
  })

  it("a card outcome is spoken and added to the history", async () => {
    const c = setup()
    c.bv.start()
    c.bv.onCardOutcome({ summary: "s", outcome: "confirmed" })
    expect(c.synth.spoken.at(-1)?.text).toBe("Done, that's confirmed.")
    await userSays(c, "thanks")
    expect(c.asks[0].map((t) => t.content)).toContain("Done, that's confirmed.")
  })

  it("start can be called again after the call ended and begins fresh", () => {
    const c = setup()
    c.bv.start()
    c.bv.hangUp()
    c.bv.start()
    expect(c.bv.getSnapshot().state).toBe("live")
    expect(c.bv.getSnapshot().captions).toHaveLength(1)
    expect(c.bv.getSnapshot().endMessage).toBeUndefined()
  })
})
