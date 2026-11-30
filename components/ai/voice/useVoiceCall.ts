"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Turn } from "@/lib/ai-voice/transcript"
import type { RelayCard } from "@/lib/ai-voice/chat-relay"
import {
  callsBlocked,
  createCallController,
  subscribeBlocked,
  type CallMode,
  type CallState,
} from "@/lib/ai-voice/call-controller"
import { getCallTurnstileToken } from "./turnstile-token"
import { createChatRelay } from "@/lib/ai-voice/chat-relay"
import {
  createBrowserVoice,
  isBrowserVoiceSupported,
  type BrowserRelay,
  type RecognitionLike,
  type RelaySink,
  type SynthLike,
} from "@/lib/ai-voice/browser-voice"
import { chooseVoiceEngine, isIOSOrSafari, toCallSnapshot } from "@/lib/ai-voice/voice-engine"
import { useAssistantProfile } from "../chat/useAssistantName"

export type { CallState, CallMode }

export interface UseVoiceCallOptions {
  context: "home" | "storefront" | "dashboard" | "admin"
  shopSlug?: string
  /** Full header value, e.g. `Bearer <jwt>`. Omit for visitors. */
  authHeader?: () => Promise<string | undefined>
  assistantName: string
  conversationKey?: () => string | null
  /** Fired once when a call that produced captions or cards ends, so the widget can keep them in its chat history. */
  onCallEnded?: (turns: Turn[], cards: RelayCard[]) => void
  /** Storefront: the order form data a hand-off produced (same payload the text widget's checkout_prefill event carries). */
  onCheckoutPrefill?: (data: unknown) => void
  /** Quick-action buttons a hand-off produced (same payload the text widget's action_buttons event carries). */
  onActionButtons?: (buttons: unknown[]) => void
}

/** Thin React wrapper over the plain call controller (lib/ai-voice/call-controller.ts). */
export function useVoiceCall(opts: UseVoiceCallOptions) {
  const optsRef = useRef(opts)
  optsRef.current = opts

  const [controller] = useState(() =>
    createCallController({
      get context() {
        return optsRef.current.context
      },
      get shopSlug() {
        return optsRef.current.shopSlug
      },
      authHeader: async () => optsRef.current.authHeader?.(),
      assistantName: () => optsRef.current.assistantName,
      conversationKey: () => optsRef.current.conversationKey?.() ?? null,
      onCallEnded: (t, c) => optsRef.current.onCallEnded?.(t, c),
      onCheckoutPrefill: (d) => optsRef.current.onCheckoutPrefill?.(d),
      onActionButtons: (b) => optsRef.current.onActionButtons?.(b),
      loadSdk: () => import("@nuancelabs/js-sdk"),
      getTurnstileToken: () => getCallTurnstileToken(),
    }),
  )

  // Free browser voice (📞 when the admin chose "browser" and this browser can do speech). No Nuance, no credits.
  const [browserVoice] = useState(() => {
    // A fresh relay per question so it always uses the widget's current context, shop and auth. Its side effects go
    // to that question's sink, which drops them once the question is stale (newer turn, timeout, hang-up).
    const relay: BrowserRelay = {
      ask: (history: Turn[], signal: AbortSignal, sink: RelaySink) =>
        createChatRelay({
          context: optsRef.current.context,
          shopSlug: optsRef.current.shopSlug,
          authHeader: async () => optsRef.current.authHeader?.(),
          conversationKey: () => optsRef.current.conversationKey?.() ?? null,
          onCards: (c) => sink.cards(c),
          onCheckoutPrefill: (d) => sink.prefill(d),
          onActionButtons: (b) => sink.buttons(b),
        }).ask(history, signal),
    }
    return createBrowserVoice({
      recognition: () => {
        if (typeof window === "undefined") return null
        const w = window as unknown as { SpeechRecognition?: new () => RecognitionLike; webkitSpeechRecognition?: new () => RecognitionLike }
        const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition
        return Ctor ? new Ctor() : null
      },
      synth: typeof window !== "undefined" && "speechSynthesis" in window ? (window.speechSynthesis as unknown as SynthLike) : null,
      relay,
      assistantName: () => optsRef.current.assistantName,
      onCallEnded: (t, c) => optsRef.current.onCallEnded?.(t, c),
      onCheckoutPrefill: (d) => optsRef.current.onCheckoutPrefill?.(d),
      onActionButtons: (b) => optsRef.current.onActionButtons?.(b as unknown[]),
    })
  })
  const { voiceEngine } = useAssistantProfile()
  const [active, setActive] = useState<"browser" | "nuance">("nuance")

  const nuanceSnap = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)
  const browserSnap = useSyncExternalStore(browserVoice.subscribe, browserVoice.getSnapshot, browserVoice.getSnapshot)
  const snap = active === "browser" ? toCallSnapshot(browserSnap) : nuanceSnap
  const blocked = useSyncExternalStore(subscribeBlocked, callsBlocked, () => false)

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  // Attach Nuance media once the panel's elements exist (browser voice has no media elements).
  useEffect(() => {
    if (active !== "nuance") return
    if (snap.state === "live" || snap.state === "starting") controller.setElements(videoRef.current, audioRef.current)
  }, [active, snap.state, controller])

  // Leaving the page ends the call (either engine).
  useEffect(() => () => { controller.dispose(); browserVoice.dispose() }, [controller, browserVoice])
  // Closing the tab or navigating away never runs an unmount: hang up on pagehide so the call row closes.
  useEffect(() => {
    const onHide = () => { controller.pageHide(); browserVoice.pageHide() }
    window.addEventListener("pagehide", onHide)
    return () => window.removeEventListener("pagehide", onHide)
  }, [controller, browserVoice])

  const activeRef = useRef(active)
  activeRef.current = active
  const start = useCallback((m: CallMode) => {
    const hasWindow = typeof window !== "undefined"
    const engine = chooseVoiceEngine(
      m,
      voiceEngine,
      hasWindow && isBrowserVoiceSupported(window as never),
      hasWindow && isIOSOrSafari(navigator.userAgent ?? "", navigator.maxTouchPoints ?? 0),
    )
    activeRef.current = engine
    setActive(engine)
    if (engine === "browser") browserVoice.start()
    else return controller.start(m)
  }, [controller, browserVoice, voiceEngine])
  const hangUp = useCallback(() => (activeRef.current === "browser" ? browserVoice.hangUp() : controller.hangUp()), [controller, browserVoice])
  /** Reads the live controller (not a render snapshot), so close handlers never see a stale answer. */
  const isActive = useCallback(() => {
    if (activeRef.current === "browser") {
      const b = browserVoice.getSnapshot().state
      return b === "starting" || b === "live"
    }
    const s = controller.getSnapshot().state
    return s === "starting" || s === "live" || s === "queued"
  }, [controller, browserVoice])
  const toggleMute = useCallback(
    () => void (activeRef.current === "browser" ? browserVoice.toggleMute() : controller.toggleMute()),
    [controller, browserVoice],
  )
  const cardOutcome = useCallback(
    (id: string, o: "confirmed" | "cancelled" | "failed") =>
      activeRef.current === "browser" ? browserVoice.onCardOutcome({ summary: "", outcome: o }) : controller.cardOutcome(id, o),
    [controller, browserVoice],
  )

  return { ...snap, engine: active, blocked, videoRef, audioRef, start, hangUp, isActive, toggleMute, cardOutcome }
}
