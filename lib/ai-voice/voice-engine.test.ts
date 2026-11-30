import { describe, it, expect } from "vitest"
import { chooseVoiceEngine, toCallSnapshot } from "./voice-engine"

describe("chooseVoiceEngine", () => {
  it("voice + browser engine + supported -> browser (free)", () => {
    expect(chooseVoiceEngine("voice", "browser", true)).toBe("browser")
  })
  it("voice + browser engine but no speech support (e.g. iOS Safari) -> nuance", () => {
    expect(chooseVoiceEngine("voice", "browser", false)).toBe("nuance")
  })
  it("voice + nuance engine -> nuance even when the browser could do it", () => {
    expect(chooseVoiceEngine("voice", "nuance", true)).toBe("nuance")
  })
  it("video always uses nuance", () => {
    expect(chooseVoiceEngine("video", "browser", true)).toBe("nuance")
  })
})

describe("toCallSnapshot", () => {
  it("maps the browser-voice snapshot onto the call panel's shape", () => {
    const cards = [{ id: "d1", summary: "2GB MTN" } as any]
    const s = toCallSnapshot({
      state: "live", mode: "voice", captions: [{ role: "user", content: "hi" }], cards, muted: true, speaking: "assistant", endMessage: undefined,
    })
    expect(s).toEqual({
      state: "live", mode: "voice", queue: undefined, captions: [{ role: "user", content: "hi" }], cards,
      secondsLeft: null, muted: true, endMessage: undefined, speaking: { user: false, avatar: true }, slow: false,
    })
  })
  it("user speaking maps to speaking.user", () => {
    expect(toCallSnapshot({ state: "live", mode: "voice", captions: [], cards: [], muted: false, speaking: "user" }).speaking)
      .toEqual({ user: true, avatar: false })
  })
})
