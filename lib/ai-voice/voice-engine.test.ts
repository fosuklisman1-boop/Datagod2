import { describe, it, expect } from "vitest"
import {
  BROWSER_ENGINE_NOTE,
  BROWSER_PRIVACY_NOTE,
  BROWSER_STARTING_TEXT,
  chooseVoiceEngine,
  isIOSOrSafari,
  toCallSnapshot,
} from "./voice-engine"

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1",
  ipadOld: "Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.1 Mobile/15E148 Safari/604.1",
  // iPadOS 13+ reports a desktop Mac; only the touch points give it away.
  ipadOS: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  winChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0",
  opera: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 OPR/111.0.0.0",
}

describe("isIOSOrSafari (D2)", () => {
  it("iPhone (Safari or Chrome on iOS) -> true", () => {
    expect(isIOSOrSafari(UA.iphone)).toBe(true)
    expect(isIOSOrSafari(UA.iphoneChrome, 5)).toBe(true)
  })
  it("iPad: old UA, and iPadOS reporting Macintosh with touch points", () => {
    expect(isIOSOrSafari(UA.ipadOld, 5)).toBe(true)
    expect(isIOSOrSafari(UA.ipadOS, 5)).toBe(true)
  })
  it("desktop Safari -> true", () => {
    expect(isIOSOrSafari(UA.macSafari, 0)).toBe(true)
  })
  it("Chrome desktop (Mac and Windows), Android Chrome, Edge, Opera -> false", () => {
    expect(isIOSOrSafari(UA.macChrome, 0)).toBe(false)
    expect(isIOSOrSafari(UA.winChrome)).toBe(false)
    expect(isIOSOrSafari(UA.androidChrome, 5)).toBe(false)
    expect(isIOSOrSafari(UA.edge, 10)).toBe(false)
    expect(isIOSOrSafari(UA.opera)).toBe(false)
  })
  it("empty UA -> false", () => {
    expect(isIOSOrSafari("")).toBe(false)
  })
})

describe("chooseVoiceEngine", () => {
  it("voice + browser engine + supported -> browser (free)", () => {
    expect(chooseVoiceEngine("voice", "browser", true, false)).toBe("browser")
  })
  it("voice + browser engine but this browser has no speech recognition -> nuance", () => {
    expect(chooseVoiceEngine("voice", "browser", false, false)).toBe("nuance")
  })
  it("D2: iPhone/iPad/Safari -> nuance even when the browser reports speech support", () => {
    expect(chooseVoiceEngine("voice", "browser", true, true)).toBe("nuance")
  })
  it("voice + nuance engine -> nuance even when the browser could do it", () => {
    expect(chooseVoiceEngine("voice", "nuance", true, false)).toBe("nuance")
  })
  it("video always uses nuance", () => {
    expect(chooseVoiceEngine("video", "browser", true, false)).toBe("nuance")
  })
})

describe("browser-voice copy (D3, fix 10)", () => {
  it("is plain and exact", () => {
    expect(BROWSER_PRIVACY_NOTE).toBe("Your phone's speech service (such as Google) hears this call.")
    expect(BROWSER_STARTING_TEXT).toBe("Starting… allow the microphone if asked")
    expect(BROWSER_ENGINE_NOTE).toBe("Free: no Nuance credits. Uses the AI chat like a typed message.")
    expect(BROWSER_ENGINE_NOTE).not.toMatch(/no limits/i)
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
