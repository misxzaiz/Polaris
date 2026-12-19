package phone.polaris.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * 原生双通道语音与音频播放引擎（纯 Android Framework API）：
 * 1. 系统 TextToSpeech：支持语速/音调/指定音色/列表/停止，并通过 Events 实时回推
 *    tts-start / tts-done / tts-error / tts-range（API 26+ 原生词级高亮坐标）；
 * 2. 原生 MediaPlayer：直接播放外部云端/局域网 TTS 返回的 MP3/WAV/OGG 音频，
 *    绕过 WebView 自动播放限制与后台挂起；
 * 3. 音频焦点（AudioFocus）+ 拔耳机自动暂停（ACTION_AUDIO_BECOMING_NOISY）。
 */
final class Speaker {
    private static final long INIT_WAIT_MS = 5_000;

    private static final int INIT = 0;
    private static final int READY = 1;
    private static final int NO_ENGINE = 2;

    private final Context appContext;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Events events;
    private final AudioManager audioManager;
    private final AudioAttributes speechAttrs;
    private final AudioFocusRequest focusRequest;
    private TextToSpeech tts;
    private int state = INIT;
    private int seq;

    private MediaPlayer mediaPlayer;
    private File activeAudioFile;
    private String activeAudioId = "";
    private float currentRate = 1.0f;
    private float currentVolume = 1.0f;
    private boolean noisyRegistered = false;

    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent != null ? intent.getAction() : null)) {
                stopAllInternal();
                emitSimple(Events.AUDIO_NOISY, "reason", "headset-unplugged");
            }
        }
    };

    Speaker(Context context, Events events) {
        this.appContext = context.getApplicationContext();
        this.events = events;
        this.audioManager = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
        this.speechAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build();
        this.focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(speechAttrs)
                .setOnAudioFocusChangeListener(focusChange -> {
                    if (focusChange == AudioManager.AUDIOFOCUS_LOSS || focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                        pauseAudioInternal();
                        try {
                            if (tts != null && tts.isSpeaking()) tts.stop();
                        } catch (Exception ignored) {
                        }
                        emitSimple(Events.MEDIA_CONTROL, "action", "pause");
                    } else if (focusChange == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK) {
                        if (mediaPlayer != null) {
                            try {
                                mediaPlayer.setVolume(currentVolume * 0.25f, currentVolume * 0.25f);
                            } catch (Exception ignored) {
                            }
                        }
                    } else if (focusChange == AudioManager.AUDIOFOCUS_GAIN) {
                        if (mediaPlayer != null) {
                            try {
                                mediaPlayer.setVolume(currentVolume, currentVolume);
                            } catch (Exception ignored) {
                            }
                        }
                    }
                })
                .build();

        tts = new TextToSpeech(appContext, status -> {
            synchronized (this) {
                state = status == TextToSpeech.SUCCESS ? READY : NO_ENGINE;
            }
            if (status == TextToSpeech.SUCCESS) {
                try {
                    tts.setAudioAttributes(speechAttrs);
                } catch (Exception ignored) {
                }
            }
        });
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
                emitTts(Events.TTS_START, utteranceId, -1, -1, 0);
            }

            @Override
            public void onDone(String utteranceId) {
                emitTts(Events.TTS_DONE, utteranceId, -1, -1, 0);
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onError(String utteranceId) {
                emitTts(Events.TTS_ERROR, utteranceId, -1, -1, -1);
            }

            @Override
            public void onError(String utteranceId, int errorCode) {
                emitTts(Events.TTS_ERROR, utteranceId, -1, -1, errorCode);
            }

            @Override
            public void onRangeStart(String utteranceId, int start, int end, int frame) {
                emitTts(Events.TTS_RANGE, utteranceId, start, end, 0);
            }
        });
    }

    private void emitTts(String type, String utteranceId, int start, int end, int code) {
        if (events == null || utteranceId == null) return;
        JSONObject data = new JSONObject();
        try {
            data.put("utteranceId", utteranceId);
            if (start >= 0) data.put("start", start);
            if (end >= 0) data.put("end", end);
            if (Events.TTS_ERROR.equals(type)) data.put("code", code);
        } catch (JSONException ignored) {
            return;
        }
        events.emit(type, data);
    }

    private void emitSimple(String type, String key, String value) {
        if (events == null) return;
        JSONObject data = new JSONObject();
        try {
            data.put(key, value);
        } catch (JSONException ignored) {
            return;
        }
        events.emit(type, data);
    }

    private void acquireFocus() {
        if (audioManager != null) {
            try {
                audioManager.requestAudioFocus(focusRequest);
            } catch (Exception ignored) {
            }
        }
        if (!noisyRegistered) {
            try {
                IntentFilter f = new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY);
                if (Build.VERSION.SDK_INT >= 33) {
                    appContext.registerReceiver(noisyReceiver, f, Context.RECEIVER_NOT_EXPORTED);
                } else {
                    appContext.registerReceiver(noisyReceiver, f);
                }
                noisyRegistered = true;
            } catch (Exception ignored) {
            }
        }
    }

    private void releaseFocus() {
        if (audioManager != null) {
            try {
                audioManager.abandonAudioFocusRequest(focusRequest);
            } catch (Exception ignored) {
            }
        }
        if (noisyRegistered) {
            try {
                appContext.unregisterReceiver(noisyReceiver);
            } catch (Exception ignored) {
            }
            noisyRegistered = false;
        }
    }

    // ------------------------------------------------------------ 系统 TTS

    void speak(String text, JSONObject opts, NativeActions.Callback cb) {
        main.post(() -> speakWhenReady(text, opts, cb, SystemClock.uptimeMillis() + INIT_WAIT_MS));
    }

    void stop(NativeActions.Callback cb) {
        main.post(() -> {
            stopAllInternal();
            cb.ok(new JSONObject());
        });
    }

    void listVoices(NativeActions.Callback cb) {
        main.post(() -> listVoicesWhenReady(cb, SystemClock.uptimeMillis() + INIT_WAIT_MS));
    }

    private void listVoicesWhenReady(NativeActions.Callback cb, long deadline) {
        int s;
        synchronized (this) {
            s = state;
        }
        if (s == INIT) {
            if (SystemClock.uptimeMillis() < deadline) {
                main.postDelayed(() -> listVoicesWhenReady(cb, deadline), 100);
            } else {
                cb.fail(NativeActions.UNAVAILABLE, "语音引擎还没准备好");
            }
            return;
        }
        if (s == NO_ENGINE) {
            cb.fail(NativeActions.UNAVAILABLE, "这台手机没有可用的语音引擎");
            return;
        }
        List<Voice> list = new ArrayList<>();
        try {
            Set<Voice> vs = tts.getVoices();
            if (vs != null) list.addAll(vs);
        } catch (Exception ignored) {
        }
        Collections.sort(list, Comparator
                .comparing((Voice v) -> {
                    String tag = v.getLocale() != null ? v.getLocale().toLanguageTag().toLowerCase(Locale.ROOT) : "";
                    if (tag.startsWith("zh")) return 0;
                    if (tag.startsWith("en")) return 1;
                    return 2;
                })
                .thenComparing(v -> v.isNetworkConnectionRequired() ? 1 : 0)
                .thenComparing(Voice::getName));

        JSONArray arr = new JSONArray();
        int cap = Math.min(list.size(), 80);
        for (int i = 0; i < cap; i++) {
            Voice v = list.get(i);
            JSONObject item = new JSONObject();
            try {
                item.put("name", v.getName());
                item.put("locale", v.getLocale() != null ? v.getLocale().toLanguageTag() : "");
                item.put("network", v.isNetworkConnectionRequired());
                item.put("quality", v.getQuality());
            } catch (JSONException ignored) {
                continue;
            }
            arr.put(item);
        }
        JSONObject out = new JSONObject();
        try {
            out.put("voices", arr);
        } catch (JSONException ignored) {
        }
        cb.ok(out);
    }

    private void speakWhenReady(String text, JSONObject opts, NativeActions.Callback cb, long deadline) {
        int s;
        synchronized (this) {
            s = state;
        }
        if (s == INIT) {
            if (SystemClock.uptimeMillis() < deadline) {
                main.postDelayed(() -> speakWhenReady(text, opts, cb, deadline), 100);
            } else {
                cb.fail(NativeActions.UNAVAILABLE, "语音引擎还没准备好，稍后再试");
            }
            return;
        }
        if (s == NO_ENGINE) {
            cb.fail(NativeActions.UNAVAILABLE, "这台手机没有可用的语音引擎（文字转语音）");
            return;
        }

        stopAudioInternal();
        acquireFocus();

        double rate = opts != null ? opts.optDouble("rate", 1.0) : 1.0;
        double pitch = opts != null ? opts.optDouble("pitch", 1.0) : 1.0;
        String voiceName = opts != null ? opts.optString("voice", "").trim() : "";
        String langTag = opts != null ? opts.optString("lang", "").trim() : "";
        String reqId = opts != null ? opts.optString("utteranceId", "").trim() : "";
        boolean flush = opts == null || opts.optBoolean("flush", true);

        float clampedRate = (float) Math.max(0.35, Math.min(3.0, Double.isFinite(rate) ? rate : 1.0));
        float clampedPitch = (float) Math.max(0.5, Math.min(2.0, Double.isFinite(pitch) ? pitch : 1.0));
        try {
            tts.setSpeechRate(clampedRate);
            tts.setPitch(clampedPitch);
        } catch (Exception ignored) {
        }

        boolean voiceApplied = false;
        if (!voiceName.isEmpty()) {
            try {
                Set<Voice> voices = tts.getVoices();
                if (voices != null) {
                    for (Voice v : voices) {
                        if (voiceName.equals(v.getName())) {
                            if (tts.setVoice(v) == TextToSpeech.SUCCESS) voiceApplied = true;
                            break;
                        }
                    }
                }
            } catch (Exception ignored) {
            }
        }

        if (!voiceApplied) {
            boolean han = text.codePoints().anyMatch(cp -> Character.UnicodeScript.of(cp) == Character.UnicodeScript.HAN);
            int supported = -1;
            try {
                if (!langTag.isEmpty()) supported = tts.setLanguage(Locale.forLanguageTag(langTag));
                if (supported < 0 && han) supported = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                if (supported < 0) supported = tts.setLanguage(Locale.getDefault());
            } catch (Exception e) {
                supported = TextToSpeech.ERROR;
            }
            if (supported < 0) {
                String system = Locale.getDefault().toLanguageTag();
                cb.fail(NativeActions.UNAVAILABLE, han
                        ? "语音引擎没有中文声音，也没有系统语言（" + system + "）的声音"
                        : "语音引擎不支持系统语言（" + system + "）");
                return;
            }
        }

        String id = reqId.isEmpty() ? ("u" + (++seq)) : reqId;
        int queueMode = flush ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
        int r;
        try {
            r = tts.speak(text, queueMode, null, id);
        } catch (Exception e) {
            r = TextToSpeech.ERROR;
        }
        if (r != TextToSpeech.SUCCESS) {
            cb.fail(NativeActions.UNAVAILABLE, "语音引擎不支持这段文字（可能是语言或音色不匹配）");
            return;
        }
        JSONObject res = new JSONObject();
        try {
            res.put("utteranceId", id);
        } catch (JSONException ignored) {
        }
        cb.ok(res);
    }

    // ------------------------------------------------------------ 原生 MediaPlayer（外部 TTS 音频直播）

    void playAudio(JSONObject args, NativeActions.Callback cb) {
        String base64 = args.optString("base64", "");
        if (base64.isEmpty()) {
            cb.fail(NativeActions.BAD_REQUEST, "缺少音频 base64 数据");
            return;
        }
        String ext = args.optString("ext", "mp3").replaceAll("[^a-zA-Z0-9]", "");
        if (ext.isEmpty()) ext = "mp3";
        String reqId = args.optString("playId", "").trim();
        final String playId = reqId.isEmpty() ? ("a" + (++seq)) : reqId;
        final float rate = (float) Math.max(0.5, Math.min(3.0, args.optDouble("rate", currentRate)));
        final float volume = (float) Math.max(0.0, Math.min(1.0, args.optDouble("volume", currentVolume)));
        final boolean loop = args.optBoolean("loop", false);

        byte[] bytes;
        try {
            bytes = Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            cb.fail(NativeActions.BAD_REQUEST, "音频 base64 解码失败");
            return;
        }
        if (bytes == null || bytes.length < 16) {
            cb.fail(NativeActions.BAD_REQUEST, "音频数据过短");
            return;
        }

        File tmpFile;
        try {
            File dir = new File(appContext.getCacheDir(), "tts_audio");
            if (!dir.isDirectory()) dir.mkdirs();
            tmpFile = File.createTempFile("play-", "." + ext, dir);
            try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
                fos.write(bytes);
            }
        } catch (Exception e) {
            cb.fail(NativeActions.FAILED, "音频临时文件写入失败：" + e.getMessage());
            return;
        }

        main.post(() -> {
            try {
                if (tts != null) tts.stop();
            } catch (Exception ignored) {
            }
            stopAudioInternal();
            acquireFocus();
            currentRate = rate;
            currentVolume = volume;
            activeAudioFile = tmpFile;
            activeAudioId = playId;

            MediaPlayer mp = new MediaPlayer();
            mediaPlayer = mp;
            try {
                mp.setAudioAttributes(speechAttrs);
                mp.setDataSource(tmpFile.getAbsolutePath());
                mp.setLooping(loop);
                mp.setVolume(volume, volume);
                mp.setOnCompletionListener(player -> {
                    if (mediaPlayer != player) return;
                    if (!loop) {
                        String finishedId = activeAudioId;
                        stopAudioInternal();
                        emitSimple(Events.AUDIO_DONE, "playId", finishedId);
                    }
                });
                mp.setOnErrorListener((player, what, extra) -> {
                    if (mediaPlayer != player) return true;
                    String failedId = activeAudioId;
                    stopAudioInternal();
                    JSONObject err = new JSONObject();
                    try {
                        err.put("playId", failedId);
                        err.put("what", what);
                        err.put("extra", extra);
                    } catch (JSONException ignored) {
                    }
                    if (events != null) events.emit(Events.AUDIO_ERROR, err);
                    return true;
                });
                mp.prepare();
                if (Math.abs(rate - 1.0f) > 0.01f) {
                    try {
                        PlaybackParams pp = mp.getPlaybackParams();
                        pp.setSpeed(rate);
                        mp.setPlaybackParams(pp);
                    } catch (Exception ignored) {
                    }
                }
                mp.start();
                JSONObject out = new JSONObject();
                out.put("playId", playId);
                out.put("durationMs", mp.getDuration());
                cb.ok(out);
            } catch (Exception e) {
                stopAudioInternal();
                cb.fail(NativeActions.FAILED, "原生音频播放失败：" + e.getMessage());
            }
        });
    }

    void pauseAudio(NativeActions.Callback cb) {
        main.post(() -> {
            pauseAudioInternal();
            cb.ok(new JSONObject());
        });
    }

    void resumeAudio(NativeActions.Callback cb) {
        main.post(() -> {
            if (mediaPlayer != null) {
                try {
                    acquireFocus();
                    mediaPlayer.start();
                } catch (Exception ignored) {
                }
            }
            cb.ok(new JSONObject());
        });
    }

    void setAudioParams(JSONObject args, NativeActions.Callback cb) {
        main.post(() -> {
            if (args.has("rate")) {
                currentRate = (float) Math.max(0.5, Math.min(3.0, args.optDouble("rate", currentRate)));
                if (mediaPlayer != null) {
                    try {
                        boolean wasPlaying = mediaPlayer.isPlaying();
                        PlaybackParams pp = mediaPlayer.getPlaybackParams();
                        pp.setSpeed(currentRate);
                        mediaPlayer.setPlaybackParams(pp);
                        if (!wasPlaying && mediaPlayer.isPlaying()) mediaPlayer.pause();
                    } catch (Exception ignored) {
                    }
                }
            }
            if (args.has("volume")) {
                currentVolume = (float) Math.max(0.0, Math.min(1.0, args.optDouble("volume", currentVolume)));
                if (mediaPlayer != null) {
                    try {
                        mediaPlayer.setVolume(currentVolume, currentVolume);
                    } catch (Exception ignored) {
                    }
                }
            }
            cb.ok(new JSONObject());
        });
    }

    private void pauseAudioInternal() {
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.pause();
            } catch (Exception ignored) {
            }
        }
    }

    private void stopAudioInternal() {
        if (mediaPlayer != null) {
            try {
                mediaPlayer.stop();
            } catch (Exception ignored) {
            }
            try {
                mediaPlayer.reset();
                mediaPlayer.release();
            } catch (Exception ignored) {
            }
            mediaPlayer = null;
        }
        if (activeAudioFile != null) {
            //noinspection ResultOfMethodCallIgnored
            activeAudioFile.delete();
            activeAudioFile = null;
        }
        activeAudioId = "";
    }

    private void stopAllInternal() {
        try {
            if (tts != null) tts.stop();
        } catch (Exception ignored) {
        }
        stopAudioInternal();
        releaseFocus();
    }

    void destroy() {
        main.removeCallbacksAndMessages(null);
        stopAllInternal();
        try {
            if (tts != null) tts.shutdown();
        } catch (Exception ignored) {
        }
    }
}
