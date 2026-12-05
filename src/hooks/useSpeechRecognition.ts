import { useState, useCallback, useRef, useEffect } from "react";
import { Capacitor } from "@capacitor/core";
import { SpeechRecognition as NativeSpeechRecognition } from "@capacitor-community/speech-recognition";

// TypeScript declarations for Web Speech API
interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}

interface SpeechRecognitionInstance extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
}

export const LANG_TO_LOCALE: Record<string, string> = {
  tr: "tr-TR",
  en: "en-US",
  de: "de-DE",
  fr: "fr-FR",
  es: "es-ES",
  ar: "ar-SA",
  ru: "ru-RU",
  pt: "pt-BR",
  ja: "ja-JP",
  zh: "zh-CN",
  ko: "ko-KR",
  tl: "fil-PH",
  hi: "hi-IN",
};

// Sorted longest-first so compound phrases ("hey vektör", "vektör bey") match before bare "vektör"
export const WAKE_PHRASES = [
  "merhaba vektör", "merhaba vector", "merhaba vektor",
  "selam vektör", "selam vector", "selam vektor",
  "tamam vektör", "tamam vector", "tamam vektor",
  "hey vektör", "hey vector", "hey vektor", "hey faktör", "hey viktor", "hey victor",
  "okey vektör", "okey vector", "ok vektör", "ok vector",
  "vektör bey", "vector bey", "vektörüm",
  "vektör", "vector", "vektor", "viktor", "victor",
];

function normalizeText(text: string): string {
  return text.toLocaleLowerCase("tr-TR").trim();
}

function isBoundaryChar(ch: string): boolean {
  return /[\s,.?!:;'""()\-–—]/.test(ch);
}

/**
 * Strips any leading wake phrase(s) from text.
 */
export function stripWakeWord(text: string): string {
  let cleaned = text.trim();
  let changed = true;

  while (changed && cleaned) {
    changed = false;
    const lower = normalizeText(cleaned);
    for (const phrase of WAKE_PHRASES) {
      if (lower.startsWith(phrase)) {
        const afterChar = phrase.length < lower.length ? lower[phrase.length] : " ";
        if (isBoundaryChar(afterChar)) {
          cleaned = cleaned.slice(phrase.length).replace(/^[,.?!:\-–—\s]+/, "").trim();
          changed = true;
          break;
        }
      }
    }
  }

  return cleaned;
}

/**
 * Returns true if the text contains ONLY a wake word (no actual user command).
 */
export function isOnlyWakeWord(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return stripWakeWord(trimmed).length === 0;
}

/**
 * Checks each recognition hypothesis individually (NEVER joins alternatives together!)
 * and extracts only the command spoken AFTER the wake phrase.
 */
export function parseWakeFromMatches(matches: string[]): { matched: boolean; commandAfterWake: string } {
  for (const rawHypothesis of matches) {
    if (!rawHypothesis) continue;
    const cleaned = rawHypothesis.trim();
    const lower = normalizeText(cleaned);

    for (const phrase of WAKE_PHRASES) {
      const idx = lower.indexOf(phrase);
      if (idx !== -1) {
        const beforeChar = idx > 0 ? lower[idx - 1] : " ";
        const afterIdx = idx + phrase.length;
        const afterChar = afterIdx < lower.length ? lower[afterIdx] : " ";

        if (isBoundaryChar(beforeChar) && isBoundaryChar(afterChar)) {
          let after = cleaned.slice(afterIdx).replace(/^[,.?!:\-–—\s]+/, "").trim();
          after = stripWakeWord(after);
          return { matched: true, commandAfterWake: after };
        }
      }
    }
  }

  return { matched: false, commandAfterWake: "" };
}

export function playWakeChime() {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.frequency.setValueAtTime(587.33, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.15, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.20);
      osc.start();
      osc.stop(ctx.currentTime + 0.20);
    }
  } catch {
    /* ignore */
  }
}

export interface UseSpeechRecognitionOptions {
  language?: string;
  isPaused?: boolean;
  onWakeWordDetected?: () => void;
}

export interface UseSpeechRecognitionReturn {
  isListening: boolean;
  transcript: string;
  startListening: () => void;
  stopListening: () => void;
  isSupported: boolean;
  isWakeWordEnabled: boolean;
  isWakeWordListening: boolean;
  enableWakeWord: () => void;
  disableWakeWord: () => void;
  toggleWakeWord: () => void;
}

const WAKE_WORD_STORAGE_KEY = "vector-wake-word-enabled";
const NO_SPEECH_TIMEOUT_MS = 8000;
const SILENCE_SUBMIT_MS = 1800;
const WAKE_TRANSITION_MS = 280;
const END_OF_SPEECH_GRACE_MS = 350;

export const useSpeechRecognition = ({
  language = "tr",
  isPaused = false,
  onWakeWordDetected,
}: UseSpeechRecognitionOptions = {}): UseSpeechRecognitionReturn => {
  const isNative = Capacitor.isNativePlatform();
  const isSupported = isNative || (typeof window !== "undefined" &&
    ("SpeechRecognition" in window || "webkitSpeechRecognition" in window));

  const [isWakeWordEnabled, setIsWakeWordEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem(WAKE_WORD_STORAGE_KEY);
    if (saved !== null) return saved === "true";
    return false;
  });

  const [isListening, setIsListening] = useState(false);
  const [isWakeWordListening, setIsWakeWordListening] = useState(false);
  const [transcript, setTranscript] = useState("");

  const modeRef = useRef<"IDLE" | "WAKE_WORD" | "WAKE_TRANSITION" | "COMMAND">("IDLE");
  const sessionIdRef = useRef(0);
  const commandStartedAtRef = useRef(0);
  const isPausedRef = useRef(isPaused);
  const isWakeWordEnabledRef = useRef(isWakeWordEnabled);
  const onWakeWordDetectedRef = useRef(onWakeWordDetected);
  const accumulatedTranscriptRef = useRef("");
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);

  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noSpeechTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeTransitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endOfSpeechGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resumeWakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isStartingRef = useRef(false);
  const startSessionRef = useRef<(targetMode: "WAKE_WORD" | "COMMAND") => Promise<void>>(async () => {});

  const activeLocale = LANG_TO_LOCALE[language] || "tr-TR";

  useEffect(() => {
    isWakeWordEnabledRef.current = isWakeWordEnabled;
    localStorage.setItem(WAKE_WORD_STORAGE_KEY, String(isWakeWordEnabled));
  }, [isWakeWordEnabled]);

  useEffect(() => {
    onWakeWordDetectedRef.current = onWakeWordDetected;
  }, [onWakeWordDetected]);

  useEffect(() => {
    isPausedRef.current = isPaused;
  }, [isPaused]);

  const clearAllTimers = useCallback(() => {
    if (restartTimerRef.current) { clearTimeout(restartTimerRef.current); restartTimerRef.current = null; }
    if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
    if (noSpeechTimerRef.current) { clearTimeout(noSpeechTimerRef.current); noSpeechTimerRef.current = null; }
    if (wakeTransitionTimerRef.current) { clearTimeout(wakeTransitionTimerRef.current); wakeTransitionTimerRef.current = null; }
    if (endOfSpeechGraceTimerRef.current) { clearTimeout(endOfSpeechGraceTimerRef.current); endOfSpeechGraceTimerRef.current = null; }
    if (resumeWakeTimerRef.current) { clearTimeout(resumeWakeTimerRef.current); resumeWakeTimerRef.current = null; }
  }, []);

  const finalizeCommand = useCallback(() => {
    clearAllTimers();
    sessionIdRef.current += 1;
    modeRef.current = "IDLE";
    setIsListening(false);
    setIsWakeWordListening(false);

    if (isNative) {
      NativeSpeechRecognition.removeAllListeners().catch(() => {});
      // Note: Do NOT await stop() — plugin's Java stop() never resolves its PluginCall
      NativeSpeechRecognition.stop().catch(() => {});
    } else if (recognitionRef.current) {
      try { recognitionRef.current.abort(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }

    // If no chat request pauses us (e.g. empty timeout or local voice command), resume wake word
    resumeWakeTimerRef.current = setTimeout(() => {
      if (modeRef.current === "IDLE" && isWakeWordEnabledRef.current && !isPausedRef.current) {
        startSessionRef.current("WAKE_WORD");
      }
    }, 1200);
  }, [clearAllTimers, isNative]);

  // Unified Session Starter (Android Native or Web Speech)
  const startSession = useCallback(async (targetMode: "WAKE_WORD" | "COMMAND") => {
    if (!isSupported || isPausedRef.current || isStartingRef.current) return;
    isStartingRef.current = true;

    clearAllTimers();
    const mySessionId = ++sessionIdRef.current;

    // 1. Native Android Implementation via Capacitor
    if (isNative) {
      try {
        const permStatus = await NativeSpeechRecognition.checkPermissions();
        if (permStatus.speechRecognition !== "granted") {
          const req = await NativeSpeechRecognition.requestPermissions();
          if (req.speechRecognition !== "granted") {
            setIsListening(false);
            setIsWakeWordListening(false);
            modeRef.current = "IDLE";
            isStartingRef.current = false;
            return;
          }
        }

        if (mySessionId !== sessionIdRef.current || isPausedRef.current) {
          isStartingRef.current = false;
          return;
        }

        await NativeSpeechRecognition.removeAllListeners();

        await NativeSpeechRecognition.addListener("partialResults", (data: { matches: string[] }) => {
          if (mySessionId !== sessionIdRef.current) return;

          const matches = (data.matches || []).filter(Boolean);
          if (matches.length === 0) return;

          // A) Waiting for Wake Word ("Vektör")
          if (modeRef.current === "WAKE_WORD") {
            const { matched, commandAfterWake } = parseWakeFromMatches(matches);
            if (matched) {
              console.log("Wake word recognized on Android:", matches[0], "| command:", commandAfterWake);
              playWakeChime();
              if (onWakeWordDetectedRef.current) {
                onWakeWordDetectedRef.current();
              }

              commandStartedAtRef.current = Date.now();

              if (commandAfterWake) {
                // User spoke wake word + command in one continuous breath
                modeRef.current = "COMMAND";
                setIsListening(true);
                accumulatedTranscriptRef.current = commandAfterWake;
                setTranscript(commandAfterWake);

                if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
                silenceTimerRef.current = setTimeout(() => {
                  if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
                    finalizeCommand();
                  }
                }, SILENCE_SUBMIT_MS);
              } else {
                // User said "Vektör" alone — enter brief transition window:
                // If user keeps speaking within 280ms, capture seamlessly; otherwise start a fresh clean COMMAND session right as chime ends
                modeRef.current = "WAKE_TRANSITION";
                setIsListening(true);
                accumulatedTranscriptRef.current = "";
                setTranscript("");

                if (wakeTransitionTimerRef.current) clearTimeout(wakeTransitionTimerRef.current);
                wakeTransitionTimerRef.current = setTimeout(() => {
                  if (mySessionId === sessionIdRef.current && modeRef.current === "WAKE_TRANSITION" && !isPausedRef.current) {
                    // Launch brand-new COMMAND session (Java start() cancels & destroys old recognizer cleanly without firing stale onResults)
                    startSessionRef.current("COMMAND");
                  }
                }, WAKE_TRANSITION_MS);

                if (noSpeechTimerRef.current) clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = setTimeout(() => {
                  if ((modeRef.current === "COMMAND" || modeRef.current === "WAKE_TRANSITION") && !accumulatedTranscriptRef.current.trim()) {
                    finalizeCommand();
                  }
                }, NO_SPEECH_TIMEOUT_MS);
              }
            }
            return;
          }

          // B) Brief transition window right after "Vektör"
          if (modeRef.current === "WAKE_TRANSITION") {
            const { matched, commandAfterWake } = parseWakeFromMatches(matches);
            const candidate = matched ? commandAfterWake : stripWakeWord(matches[0]);
            if (candidate) {
              // User continued speaking in the same breath! Stay in this session.
              if (wakeTransitionTimerRef.current) {
                clearTimeout(wakeTransitionTimerRef.current);
                wakeTransitionTimerRef.current = null;
              }
              if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
              }
              modeRef.current = "COMMAND";
              accumulatedTranscriptRef.current = candidate;
              setTranscript(candidate);

              if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
              silenceTimerRef.current = setTimeout(() => {
                if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
                  finalizeCommand();
                }
              }, SILENCE_SUBMIT_MS);
            }
            // If candidate is empty (e.g. Android finalized ["vektör", "vector"]), completely ignore it!
            return;
          }

          // C) Actively Recording Command
          if (modeRef.current === "COMMAND") {
            // ONLY take matches[0] (top hypothesis), NEVER join alternative hypotheses!
            const topHypothesis = matches[0];
            const { matched, commandAfterWake } = parseWakeFromMatches([topHypothesis]);
            const commandText = matched ? commandAfterWake : stripWakeWord(topHypothesis);

            if (commandText) {
              if (noSpeechTimerRef.current) {
                clearTimeout(noSpeechTimerRef.current);
                noSpeechTimerRef.current = null;
              }
              accumulatedTranscriptRef.current = commandText;
              setTranscript(commandText);

              // Reset silence submit timer so user can speak multi-sentence commands
              if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
              silenceTimerRef.current = setTimeout(() => {
                if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
                  finalizeCommand();
                }
              }, SILENCE_SUBMIT_MS);
            }
          }
        });

        await NativeSpeechRecognition.addListener("listeningState", (data: { status: "started" | "stopped" }) => {
          if (mySessionId !== sessionIdRef.current) return;
          setIsWakeWordListening(data.status === "started");

          if (data.status === "stopped") {
            if (modeRef.current === "WAKE_TRANSITION") {
              // Wake utterance ended cleanly; wakeTransitionTimer will start fresh COMMAND session right after chime
              return;
            }

            if (modeRef.current === "COMMAND") {
              const hasCommand = !!accumulatedTranscriptRef.current.trim();
              if (hasCommand) {
                // Wait briefly for Android's final onResults() to deliver the last word before submitting
                if (silenceTimerRef.current) { clearTimeout(silenceTimerRef.current); silenceTimerRef.current = null; }
                if (endOfSpeechGraceTimerRef.current) clearTimeout(endOfSpeechGraceTimerRef.current);
                endOfSpeechGraceTimerRef.current = setTimeout(() => {
                  if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
                    finalizeCommand();
                  }
                }, END_OF_SPEECH_GRACE_MS);
              } else if (Date.now() - commandStartedAtRef.current < NO_SPEECH_TIMEOUT_MS - 1000 && !isPausedRef.current) {
                // Recognizer timed out before user started speaking — reopen COMMAND cleanly
                if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
                restartTimerRef.current = setTimeout(() => {
                  if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND" && !isPausedRef.current) {
                    startSessionRef.current("COMMAND");
                  }
                }, 150);
              } else {
                finalizeCommand();
              }
            } else if (modeRef.current === "WAKE_WORD" && isWakeWordEnabledRef.current && !isPausedRef.current) {
              if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
              restartTimerRef.current = setTimeout(() => {
                if (mySessionId === sessionIdRef.current && modeRef.current === "WAKE_WORD" && isWakeWordEnabledRef.current && !isPausedRef.current) {
                  startSessionRef.current("WAKE_WORD");
                }
              }, 350);
            }
          }
        });

        modeRef.current = targetMode;
        if (targetMode === "COMMAND") {
          setIsListening(true);
          if (!commandStartedAtRef.current) {
            commandStartedAtRef.current = Date.now();
          }
          // Ensure a clean no-speech timeout for fresh COMMAND sessions
          const remaining = Math.max(2500, NO_SPEECH_TIMEOUT_MS - (Date.now() - commandStartedAtRef.current));
          noSpeechTimerRef.current = setTimeout(() => {
            if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND" && !accumulatedTranscriptRef.current.trim()) {
              finalizeCommand();
            }
          }, remaining);
        }

        // Start native Android recognition (note: Java plugin calls cancel()+destroy() on any previous recognizer first)
        NativeSpeechRecognition.start({
          language: activeLocale,
          maxResults: 5,
          partialResults: true,
          popup: false,
        }).catch((err) => {
          console.warn("SpeechRecognition start caught:", err);
        });

        setIsWakeWordListening(true);
      } catch (err) {
        console.warn("SpeechRecognition start notice:", err);
        setIsListening(false);
        setIsWakeWordListening(false);
        modeRef.current = "IDLE";
        if (isWakeWordEnabledRef.current && !isPausedRef.current) {
          restartTimerRef.current = setTimeout(() => {
            if (isWakeWordEnabledRef.current && !isPausedRef.current) {
              startSessionRef.current("WAKE_WORD");
            }
          }, 1200);
        }
      } finally {
        isStartingRef.current = false;
      }
      return;
    }

    // 2. Web Browser Implementation (Web Speech API)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const SpeechRecognitionAPI = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognitionAPI) {
      isStartingRef.current = false;
      return;
    }

    if (recognitionRef.current) {
      try { recognitionRef.current.abort(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }

    const recognition = new SpeechRecognitionAPI() as SpeechRecognitionInstance;
    recognitionRef.current = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = activeLocale;

    recognition.onresult = (event: SpeechRecognitionEvent) => {
      if (mySessionId !== sessionIdRef.current) return;

      let finalTranscript = "";
      let interimTranscript = "";

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) {
          finalTranscript += result[0].transcript;
        } else {
          interimTranscript += result[0].transcript;
        }
      }

      const raw = (finalTranscript || interimTranscript).trim();
      if (!raw) return;

      if (modeRef.current === "WAKE_WORD") {
        const { matched, commandAfterWake } = parseWakeFromMatches([raw]);
        if (matched) {
          console.log("Wake word recognized on Web:", raw, "| command:", commandAfterWake);
          playWakeChime();
          if (onWakeWordDetectedRef.current) {
            onWakeWordDetectedRef.current();
          }

          commandStartedAtRef.current = Date.now();

          if (commandAfterWake) {
            modeRef.current = "COMMAND";
            setIsListening(true);
            accumulatedTranscriptRef.current = commandAfterWake;
            setTranscript(commandAfterWake);

            if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
            silenceTimerRef.current = setTimeout(() => {
              if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
                finalizeCommand();
              }
            }, SILENCE_SUBMIT_MS);
          } else {
            modeRef.current = "WAKE_TRANSITION";
            setIsListening(true);
            accumulatedTranscriptRef.current = "";
            setTranscript("");

            if (wakeTransitionTimerRef.current) clearTimeout(wakeTransitionTimerRef.current);
            wakeTransitionTimerRef.current = setTimeout(() => {
              if (mySessionId === sessionIdRef.current && modeRef.current === "WAKE_TRANSITION" && !isPausedRef.current) {
                startSessionRef.current("COMMAND");
              }
            }, WAKE_TRANSITION_MS);

            if (noSpeechTimerRef.current) clearTimeout(noSpeechTimerRef.current);
            noSpeechTimerRef.current = setTimeout(() => {
              if ((modeRef.current === "COMMAND" || modeRef.current === "WAKE_TRANSITION") && !accumulatedTranscriptRef.current.trim()) {
                finalizeCommand();
              }
            }, NO_SPEECH_TIMEOUT_MS);
          }
        }
        return;
      }

      if (modeRef.current === "WAKE_TRANSITION") {
        const { matched, commandAfterWake } = parseWakeFromMatches([raw]);
        const candidate = matched ? commandAfterWake : stripWakeWord(raw);
        if (candidate) {
          if (wakeTransitionTimerRef.current) { clearTimeout(wakeTransitionTimerRef.current); wakeTransitionTimerRef.current = null; }
          if (noSpeechTimerRef.current) { clearTimeout(noSpeechTimerRef.current); noSpeechTimerRef.current = null; }
          modeRef.current = "COMMAND";
          accumulatedTranscriptRef.current = candidate;
          setTranscript(candidate);

          if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
          silenceTimerRef.current = setTimeout(() => {
            if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
              finalizeCommand();
            }
          }, SILENCE_SUBMIT_MS);
        }
        return;
      }

      if (modeRef.current === "COMMAND") {
        const { matched, commandAfterWake } = parseWakeFromMatches([raw]);
        const commandText = matched ? commandAfterWake : stripWakeWord(raw);
        if (commandText) {
          if (noSpeechTimerRef.current) { clearTimeout(noSpeechTimerRef.current); noSpeechTimerRef.current = null; }
          accumulatedTranscriptRef.current = commandText;
          setTranscript(commandText);

          if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
          silenceTimerRef.current = setTimeout(() => {
            if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND") {
              finalizeCommand();
            }
          }, SILENCE_SUBMIT_MS);
        }
      }
    };

    recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
      if (mySessionId !== sessionIdRef.current) return;
      console.warn("Web speech error:", event.error);
      if (modeRef.current === "COMMAND" || modeRef.current === "WAKE_TRANSITION") {
        finalizeCommand();
        return;
      }
      setIsWakeWordListening(false);
      if (isWakeWordEnabledRef.current && !isPausedRef.current && event.error !== "not-allowed") {
        if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
        restartTimerRef.current = setTimeout(() => {
          if (mySessionId === sessionIdRef.current && isWakeWordEnabledRef.current && !isPausedRef.current) {
            startSessionRef.current("WAKE_WORD");
          }
        }, 1200);
      }
    };

    recognition.onend = () => {
      if (mySessionId !== sessionIdRef.current) return;
      setIsWakeWordListening(false);
      if (modeRef.current === "COMMAND") {
        const hasCommand = !!accumulatedTranscriptRef.current.trim();
        if (hasCommand) {
          finalizeCommand();
        } else if (Date.now() - commandStartedAtRef.current < NO_SPEECH_TIMEOUT_MS - 1000 && !isPausedRef.current) {
          restartTimerRef.current = setTimeout(() => {
            if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND" && !isPausedRef.current) {
              startSessionRef.current("COMMAND");
            }
          }, 150);
        } else {
          finalizeCommand();
        }
      } else if (modeRef.current === "WAKE_WORD" && isWakeWordEnabledRef.current && !isPausedRef.current) {
        if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
        restartTimerRef.current = setTimeout(() => {
          if (mySessionId === sessionIdRef.current && modeRef.current === "WAKE_WORD" && isWakeWordEnabledRef.current && !isPausedRef.current) {
            startSessionRef.current("WAKE_WORD");
          }
        }, 500);
      }
    };

    modeRef.current = targetMode;
    if (targetMode === "COMMAND") {
      setIsListening(true);
      if (!commandStartedAtRef.current) {
        commandStartedAtRef.current = Date.now();
      }
      const remaining = Math.max(2500, NO_SPEECH_TIMEOUT_MS - (Date.now() - commandStartedAtRef.current));
      noSpeechTimerRef.current = setTimeout(() => {
        if (mySessionId === sessionIdRef.current && modeRef.current === "COMMAND" && !accumulatedTranscriptRef.current.trim()) {
          finalizeCommand();
        }
      }, remaining);
    }

    try {
      recognition.start();
      setIsWakeWordListening(true);
    } catch {
      /* ignore */
    } finally {
      isStartingRef.current = false;
    }
  }, [isSupported, isNative, activeLocale, clearAllTimers, finalizeCommand]);

  useEffect(() => {
    startSessionRef.current = startSession;
  }, [startSession]);

  // Native Android watchdog: Capacitor SpeechRecognition onError(SPEECH_TIMEOUT/NO_MATCH) stops
  // listening silently without emitting listeningState="stopped" when partialResults=true.
  useEffect(() => {
    if (!isNative) return;

    const interval = setInterval(async () => {
      if (isPausedRef.current || isStartingRef.current) return;
      if (modeRef.current !== "WAKE_WORD" && modeRef.current !== "COMMAND") return;

      try {
        const { listening } = await NativeSpeechRecognition.isListening();
        if (listening || isPausedRef.current || isStartingRef.current) return;

        if (modeRef.current === "WAKE_WORD" && isWakeWordEnabledRef.current) {
          startSessionRef.current("WAKE_WORD");
        } else if (modeRef.current === "COMMAND") {
          if (accumulatedTranscriptRef.current.trim()) {
            finalizeCommand();
          } else if (Date.now() - commandStartedAtRef.current < NO_SPEECH_TIMEOUT_MS - 1000) {
            startSessionRef.current("COMMAND");
          } else {
            finalizeCommand();
          }
        }
      } catch {
        /* ignore */
      }
    }, 1800);

    return () => clearInterval(interval);
  }, [isNative, finalizeCommand]);

  // Pause / Resume handler (e.g. while AI is speaking or thinking)
  useEffect(() => {
    isPausedRef.current = isPaused;

    if (isPaused) {
      clearAllTimers();
      sessionIdRef.current += 1;
      modeRef.current = "IDLE";
      setIsListening(false);
      setIsWakeWordListening(false);
      if (isNative) {
        NativeSpeechRecognition.removeAllListeners().catch(() => {});
        NativeSpeechRecognition.stop().catch(() => {});
      } else if (recognitionRef.current) {
        try { recognitionRef.current.abort(); } catch { /* ignore */ }
        recognitionRef.current = null;
      }
    } else if (isWakeWordEnabled) {
      const timer = setTimeout(() => {
        if (!isPausedRef.current && isWakeWordEnabledRef.current && modeRef.current === "IDLE") {
          startSession("WAKE_WORD");
        }
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [isPaused, isWakeWordEnabled, isNative, startSession, clearAllTimers]);

  // Manual Trigger: User taps mic button
  const startListening = useCallback(async () => {
    accumulatedTranscriptRef.current = "";
    setTranscript("");
    commandStartedAtRef.current = Date.now();
    playWakeChime();
    await startSession("COMMAND");
  }, [startSession]);

  const stopListening = useCallback(() => {
    clearAllTimers();
    sessionIdRef.current += 1;
    setIsListening(false);
    setIsWakeWordListening(false);
    modeRef.current = "IDLE";

    if (isNative) {
      NativeSpeechRecognition.removeAllListeners().catch(() => {});
      NativeSpeechRecognition.stop().catch(() => {});
    } else if (recognitionRef.current) {
      try { recognitionRef.current.abort(); } catch { /* ignore */ }
      recognitionRef.current = null;
    }

    if (isWakeWordEnabledRef.current && !isPausedRef.current) {
      resumeWakeTimerRef.current = setTimeout(() => {
        if (modeRef.current === "IDLE" && isWakeWordEnabledRef.current && !isPausedRef.current) {
          startSessionRef.current("WAKE_WORD");
        }
      }, 1200);
    }
  }, [clearAllTimers, isNative]);

  const enableWakeWord = useCallback(() => {
    setIsWakeWordEnabled(true);
    isWakeWordEnabledRef.current = true;
    if (!isPausedRef.current && modeRef.current === "IDLE") {
      startSession("WAKE_WORD");
    }
  }, [startSession]);

  const disableWakeWord = useCallback(() => {
    setIsWakeWordEnabled(false);
    isWakeWordEnabledRef.current = false;
    clearAllTimers();
    if (modeRef.current === "WAKE_WORD") {
      sessionIdRef.current += 1;
      modeRef.current = "IDLE";
      setIsWakeWordListening(false);
      if (isNative) {
        NativeSpeechRecognition.removeAllListeners().catch(() => {});
        NativeSpeechRecognition.stop().catch(() => {});
      } else if (recognitionRef.current) {
        try { recognitionRef.current.abort(); } catch { /* ignore */ }
        recognitionRef.current = null;
      }
    }
  }, [clearAllTimers, isNative]);

  const toggleWakeWord = useCallback(() => {
    if (isWakeWordEnabled) {
      disableWakeWord();
    } else {
      enableWakeWord();
    }
  }, [isWakeWordEnabled, enableWakeWord, disableWakeWord]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearAllTimers();
      sessionIdRef.current += 1;
      if (isNative) {
        NativeSpeechRecognition.removeAllListeners().catch(() => {});
        NativeSpeechRecognition.stop().catch(() => {});
      } else if (recognitionRef.current) {
        try { recognitionRef.current.abort(); } catch { /* ignore */ }
      }
    };
  }, [isNative, clearAllTimers]);

  return {
    isListening,
    transcript,
    startListening,
    stopListening,
    isSupported,
    isWakeWordEnabled,
    isWakeWordListening,
    enableWakeWord,
    disableWakeWord,
    toggleWakeWord,
  };
};
