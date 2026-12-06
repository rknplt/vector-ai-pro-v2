package com.vectorai.pro;

import android.app.SearchManager;
import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.view.KeyEvent;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "NativeMediaControl")
public class NativeMediaControlPlugin extends Plugin {

    @PluginMethod
    public void playMedia(PluginCall call) {
        String query = call.getString("query", "").trim();
        String targetApp = call.getString("app", "spotify").toLowerCase().trim();

        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable");
            return;
        }

        String packageName = null;
        if ("spotify".equals(targetApp)) {
            packageName = resolveInstalledPackage(context, "com.spotify.music", "com.spotify.lite");
        } else if ("youtube_music".equals(targetApp)) {
            packageName = resolveInstalledPackage(context, "com.google.android.apps.youtube.music");
        } else if ("youtube".equals(targetApp)) {
            packageName = resolveInstalledPackage(context, "com.google.android.youtube");
        } else if ("any".equals(targetApp)) {
            packageName = resolveInstalledPackage(
                context,
                "com.spotify.music",
                "com.spotify.lite",
                "com.google.android.apps.youtube.music"
            );
        }

        // If user just said "Spotify'da müzik çal" / "müzik çal" without a specific song
        if (query.isEmpty()) {
            if (packageName != null) {
                Intent launchIntent = context.getPackageManager().getLaunchIntentForPackage(packageName);
                if (launchIntent != null) {
                    launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(launchIntent);
                }
            }
            // Give the app a moment to come to foreground, then send PLAY media key
            new Handler(Looper.getMainLooper()).postDelayed(() -> {
                dispatchMediaKeyInternal(context, KeyEvent.KEYCODE_MEDIA_PLAY);
            }, 600);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("method", "resume_play");
            ret.put("packageName", packageName != null ? packageName : "default");
            call.resolve(ret);
            return;
        }

        // 1. Primary: Android's official MEDIA_PLAY_FROM_SEARCH intent (same intent Google Assistant uses to auto-play!)
        try {
            Intent intent = new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH);
            intent.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*");
            intent.putExtra(SearchManager.QUERY, query);
            intent.putExtra(MediaStore.EXTRA_MEDIA_TITLE, query);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

            if (packageName != null) {
                intent.setPackage(packageName);
            }

            context.startActivity(intent);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("method", "media_play_from_search");
            ret.put("packageName", packageName != null ? packageName : "default");
            call.resolve(ret);
            return;
        } catch (ActivityNotFoundException e) {
            // Try explicit Spotify MainActivity component fallback
            if ("com.spotify.music".equals(packageName)) {
                try {
                    Intent explicitIntent = new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH);
                    explicitIntent.setComponent(new ComponentName("com.spotify.music", "com.spotify.music.MainActivity"));
                    explicitIntent.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*");
                    explicitIntent.putExtra(SearchManager.QUERY, query);
                    explicitIntent.putExtra(MediaStore.EXTRA_MEDIA_TITLE, query);
                    explicitIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(explicitIntent);

                    JSObject ret = new JSObject();
                    ret.put("started", true);
                    ret.put("method", "spotify_explicit_component");
                    ret.put("packageName", "com.spotify.music");
                    call.resolve(ret);
                    return;
                } catch (Exception ignored) {
                    // Fall through
                }
            }
        } catch (Exception ignored) {
            // Fall through
        }

        // 2. Fallback: Generic MEDIA_PLAY_FROM_SEARCH without package restriction
        try {
            Intent genericIntent = new Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH);
            genericIntent.putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*");
            genericIntent.putExtra(SearchManager.QUERY, query);
            genericIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(genericIntent);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("method", "generic_media_play_from_search");
            call.resolve(ret);
            return;
        } catch (Exception ignored) {
            // Fall through
        }

        // 3. Final fallback: Deep link URI
        try {
            String uriStr = "spotify".equals(targetApp)
                ? "spotify:search:" + Uri.encode(query)
                : "https://www.youtube.com/results?search_query=" + Uri.encode(query);
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(uriStr));
            viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(viewIntent);

            JSObject ret = new JSObject();
            ret.put("started", true);
            ret.put("method", "uri_fallback");
            call.resolve(ret);
        } catch (Exception ex) {
            JSObject ret = new JSObject();
            ret.put("started", false);
            ret.put("error", ex.getMessage());
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void mediaControl(PluginCall call) {
        String action = call.getString("action", "toggle").toLowerCase().trim();
        Context context = getContext();
        if (context == null) {
            call.reject("Context unavailable");
            return;
        }

        int keyCode;
        switch (action) {
            case "play":
                keyCode = KeyEvent.KEYCODE_MEDIA_PLAY;
                break;
            case "pause":
                keyCode = KeyEvent.KEYCODE_MEDIA_PAUSE;
                break;
            case "stop":
                keyCode = KeyEvent.KEYCODE_MEDIA_STOP;
                break;
            case "next":
                keyCode = KeyEvent.KEYCODE_MEDIA_NEXT;
                break;
            case "previous":
                keyCode = KeyEvent.KEYCODE_MEDIA_PREVIOUS;
                break;
            default:
                keyCode = KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE;
                break;
        }

        dispatchMediaKeyInternal(context, keyCode);
        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("action", action);
        call.resolve(ret);
    }

    private String resolveInstalledPackage(Context context, String... candidates) {
        for (String pkg : candidates) {
            try {
                context.getPackageManager().getPackageInfo(pkg, 0);
                return pkg;
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private void dispatchMediaKeyInternal(Context context, int keyCode) {
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) return;
        long eventTime = SystemClock.uptimeMillis();
        KeyEvent downEvent = new KeyEvent(eventTime, eventTime, KeyEvent.ACTION_DOWN, keyCode, 0);
        KeyEvent upEvent = new KeyEvent(eventTime, eventTime, KeyEvent.ACTION_UP, keyCode, 0);
        audioManager.dispatchMediaKeyEvent(downEvent);
        audioManager.dispatchMediaKeyEvent(upEvent);
    }
}
