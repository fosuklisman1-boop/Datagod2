// Which engine a call uses, and the browser-voice snapshot in the call panel's shape.
import type { BrowserVoiceSnapshot } from "./browser-voice"
import type { CallMode, CallSnapshot } from "./call-controller"
import type { VoiceEngine } from "./settings"

/** Shown on the call panel during a browser-voice call (owner decision D3). */
export const BROWSER_PRIVACY_NOTE = "Your phone's speech service (such as Google) hears this call."
/** Call panel text while a browser-voice call is starting (no Nuance connecting / VPN text). */
export const BROWSER_STARTING_TEXT = "Starting… allow the microphone if asked"
/** Console note under the "Voice call button uses" select. Never promise "no limits". */
export const BROWSER_ENGINE_NOTE = "Free: no Nuance credits. Uses the AI chat like a typed message."

/**
 * iPhone, iPad or Safari (owner decision D2: these fall back to Nuance; WebKit's speech recognition is unreliable).
 * iPadOS 13+ reports a desktop "Macintosh" UA, so a Mac with more than one touch point is an iPad.
 * Desktop Safari is "Safari" without any Chromium / Android marker.
 */
export function isIOSOrSafari(ua: string, maxTouchPoints = 0): boolean {
  if (!ua) return false
  if (/iPhone|iPad|iPod/.test(ua)) return true
  if (/Macintosh/.test(ua) && maxTouchPoints > 1) return true
  return /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Android/.test(ua)
}

/**
 * 📞 Voice uses the device's own speech (free) when the admin chose "browser", this browser supports it and it is not
 * iPhone/iPad/Safari; otherwise (or for 🎥 Video, always) the Nuance persona.
 */
export function chooseVoiceEngine(
  mode: CallMode,
  engine: VoiceEngine,
  browserSupported: boolean,
  iosOrSafari: boolean,
): "browser" | "nuance" {
  return mode === "voice" && engine === "browser" && browserSupported && !iosOrSafari ? "browser" : "nuance"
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
