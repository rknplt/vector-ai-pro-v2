import { Capacitor, registerPlugin } from "@capacitor/core";

export type MediaTargetApp = "spotify" | "youtube_music" | "youtube" | "any";
export type MediaControlAction = "play" | "pause" | "stop" | "next" | "previous" | "toggle";

interface NativeMediaControlPluginInterface {
  playMedia(options: { query: string; app?: MediaTargetApp }): Promise<{
    started: boolean;
    method?: string;
    packageName?: string;
    error?: string;
  }>;
  mediaControl(options: { action: MediaControlAction }): Promise<{
    success: boolean;
    action: string;
  }>;
}

const NativeMediaControl = registerPlugin<NativeMediaControlPluginInterface>("NativeMediaControl");

export async function playMediaNative(query: string, app: MediaTargetApp = "spotify"): Promise<boolean> {
  const cleanQuery = query.trim();

  if (Capacitor.isNativePlatform()) {
    try {
      const res = await NativeMediaControl.playMedia({ query: cleanQuery, app });
      if (res?.started) return true;
    } catch (err) {
      console.warn("NativeMediaControl.playMedia failed, falling back to URL:", err);
    }
  }

  // Web / fallback behavior
  const encoded = encodeURIComponent(cleanQuery);
  if (app === "spotify" || app === "any") {
    const url = cleanQuery ? `https://open.spotify.com/search/${encoded}` : "https://open.spotify.com";
    window.open(url, "_blank");
    return true;
  }
  if (app === "youtube_music") {
    const url = cleanQuery ? `https://music.youtube.com/search?q=${encoded}` : "https://music.youtube.com";
    window.open(url, "_blank");
    return true;
  }
  const url = cleanQuery ? `https://www.youtube.com/results?search_query=${encoded}` : "https://www.youtube.com";
  window.open(url, "_blank");
  return true;
}

export async function sendMediaControlNative(action: MediaControlAction): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    const res = await NativeMediaControl.mediaControl({ action });
    return !!res?.success;
  } catch (err) {
    console.warn("NativeMediaControl.mediaControl failed:", err);
    return false;
  }
}
