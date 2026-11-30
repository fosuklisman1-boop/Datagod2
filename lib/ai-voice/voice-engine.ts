// Which engine a call uses, and the browser-voice snapshot in the call panel's shape.
import type { BrowserVoiceSnapshot } from "./browser-voice"
import type { CallMode, CallSnapshot } from "./call-controller"
import type { VoiceEngine } from "./settings"

/**
 * 📞 Voice uses the device's own speech (free) when the admin chose "browser" and this browser supports it;
 * otherwise (or for 🎥 Video, always) the Nuance persona.
 */
export function chooseVoiceEngine(mode: CallMode, engine: VoiceEngine, browserSupported: boolean): "browser" | "nuance" {
  return mode === "voice" && engine === "browser" && browserSupported ? "browser" : "nuance"
}

export function toCallSnapshot(b: BrowserVoiceSnapshot): CallSnapshot {
  return {
    state: b.state,
    mode: "voice",
    queue: undefined,
    captions: b.captions,
    cards: b.cards,
    secondsLeft: null,
    muted: b.muted,
    endMessage: b.endMessage,
    speaking: { user: b.speaking === "user", avatar: b.speaking === "assistant" },
    slow: false,
  }
}
