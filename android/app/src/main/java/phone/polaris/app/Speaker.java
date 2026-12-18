package phone.polaris.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * 语音朗读（系统 TTS）。引擎初始化是异步的，出错也是异步报上来的，
 * 所以「开始朗读」这个回复要等一小会儿再给，能抓住一开始就失败的情况。
 */
final class Speaker {
    private static final long INIT_WAIT_MS = 5_000;
    private static final long SETTLE_MS = 1_200;

    private static final int INIT = 0;
    private static final int READY = 1;
    private static final int NO_ENGINE = 2;

    private final Handler main = new Handler(Looper.getMainLooper());
    /** 朗读编号 → 是否出错；还没出结果时值为 null */
    private final Map<String, Boolean> outcomes = new HashMap<>();
    // 不声明成 final：初始化回调里要用到它，而回调是在它自己的构造表达式里登记的
    private TextToSpeech tts;
    private int state = INIT;
    private int seq;

    Speaker(Context context) {
        tts = new TextToSpeech(context, status -> {
            // 这里只判断引擎在不在。某种语言有没有声音放到每次朗读时再看，免得系统语言缺语音包就连中文也读不了
            synchronized (this) {
                state = status == TextToSpeech.SUCCESS ? READY : NO_ENGINE;
            }
        });
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
            }

            @Override
            public void onDone(String utteranceId) {
                settle(utteranceId, true);
            }

            @Override
            public void onError(String utteranceId) {
                settle(utteranceId, false);
            }

            @Override
            public void onError(String utteranceId, int errorCode) {
                settle(utteranceId, false);
            }
        });
    }

    /** 可以从任意线程调用；回复只会给一次。 */
    void speak(String text, NativeActions.Callback cb) {
        main.post(() -> speakWhenReady(text, cb, SystemClock.uptimeMillis() + INIT_WAIT_MS));
    }

    private void speakWhenReady(String text, NativeActions.Callback cb, long deadline) {
        int s;
        synchronized (this) {
            s = state;
        }
        if (s == INIT) {
            // 引擎还没初始化完：不卡主线程，过一会儿再看
            if (SystemClock.uptimeMillis() < deadline) main.postDelayed(() -> speakWhenReady(text, cb, deadline), 100);
            else cb.fail(NativeActions.UNAVAILABLE, "语音引擎还没准备好，稍后再试");
            return;
        }
        if (s == NO_ENGINE) {
            cb.fail(NativeActions.UNAVAILABLE, "这台手机没有可用的语音引擎（文字转语音）");
            return;
        }

        // 按文字本身挑声音：中文就用中文声音（系统语言是英文的手机也能读中文），其它情况跟随系统语言
        boolean han = text.codePoints().anyMatch(cp -> Character.UnicodeScript.of(cp) == Character.UnicodeScript.HAN);
        int supported;
        try {
            supported = -1;
            if (han) supported = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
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

        String id = "u" + (++seq);
        synchronized (this) {
            outcomes.put(id, null);
        }
        int r;
        try {
            r = tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id);
        } catch (Exception e) {
            r = TextToSpeech.ERROR;
        }
        if (r != TextToSpeech.SUCCESS) {
            drop(id);
            cb.fail(NativeActions.UNAVAILABLE, "语音引擎不支持这段文字（可能是语言不匹配）");
            return;
        }
        // 引擎的错误是稍后才报上来的：等一下再回复。朗读本身不等人，回复之后照常继续
        main.postDelayed(() -> {
            Boolean outcome;
            synchronized (this) {
                outcome = outcomes.remove(id);
            }
            if (outcome != null && !outcome) cb.fail(NativeActions.UNAVAILABLE, "语音引擎不支持这段文字（可能是语言不匹配）");
            else cb.ok(new JSONObject());
        }, SETTLE_MS);
    }

    private void settle(String id, boolean fine) {
        synchronized (this) {
            outcomes.put(id, fine);
        }
    }

    private void drop(String id) {
        synchronized (this) {
            outcomes.remove(id);
        }
    }

    void destroy() {
        main.removeCallbacksAndMessages(null);
        tts.shutdown();
    }
}
