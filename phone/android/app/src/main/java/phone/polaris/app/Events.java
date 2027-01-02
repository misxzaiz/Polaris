package phone.polaris.app;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 原生侧产生、要交给页面处理的事件（分享进来的内容、配对链接、提示）。
 * 页面按编号增量领取（GET /~events?since=n&epoch=纪元），所以页面还没加载完时发生的事也不会丢。
 */
final class Events {
    /** 有新事件了。在哪个线程回调不确定，实现方自己切线程。 */
    interface Listener {
        void onEvent();
    }

    static final String SHARE = "share";
    static final String COMPUTER_PAIR = "computer-pair";
    static final String NOTICE = "notice";
    static final String NOTIFICATION = "notification";
    static final String NFC = "nfc";
    static final String OVERLAY_TAP = "overlay-tap";
    static final String OVERLAY_ACTION = "overlay-action";
    static final String BROWSER_LAYOUT = "browser-layout";
    static final String BROWSER_TRANSLATE = "browser-translate";
    static final String BROWSER_BOOKMARK = "browser-bookmark";
    static final String SCREEN_RECORD = "screen-record";
    static final String SPEECH_PARTIAL = "speech-partial";
    static final String A11Y_USER_AWAY = "a11y-user-away";
    static final String PROACTIVE_TICK = "proactive-tick";
    static final String NAVIGATE = "navigate";
    static final String CHATROOM_QUICK_REPLY = "chatroom-quick-reply";
    static final String TTS_START = "tts-start";
    static final String TTS_DONE = "tts-done";
    static final String TTS_ERROR = "tts-error";
    static final String TTS_RANGE = "tts-range";
    static final String AUDIO_DONE = "audio-done";
    static final String AUDIO_ERROR = "audio-error";
    static final String AUDIO_NOISY = "audio-noisy";
    static final String MEDIA_CONTROL = "media-control";
    static final String APP_UPDATE = "app-update";

    private static final int KEEP = 100;

    /**
     * 本次进程的纪元（随机串）。号数在每个纪元里从 1 开始；页面凭它区分
     * 「服务重启过，号数从头算」和「同一批事件的后续」，所以处理过的不会被重新领走。
     */
    final String epoch;

    private final List<JSONObject> items = new ArrayList<>();
    private int seq;
    private Listener listener;

    Events() {
        byte[] raw = new byte[12];
        new SecureRandom().nextBytes(raw);
        StringBuilder sb = new StringBuilder(24);
        for (byte b : raw) sb.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        epoch = sb.toString();
    }

    synchronized void setListener(Listener l) {
        listener = l;
    }

    /** data 可以是 null。 */
    void emit(String type, JSONObject data) {
        JSONObject ev = new JSONObject();
        try {
            synchronized (this) {
                ev.put("id", ++seq);
                ev.put("epoch", epoch);
                ev.put("type", type);
                ev.put("data", data);
                items.add(ev);
                while (items.size() > KEEP) items.remove(0);
            }
        } catch (JSONException e) {
            return; // 只有键为 null 才会走到这里，实际上不会发生
        }
        Listener l;
        synchronized (this) {
            l = listener;
        }
        if (l != null) l.onEvent();
    }

    /** 编号大于 n 的事件，按发生顺序。 */
    synchronized JSONArray since(int n) {
        JSONArray a = new JSONArray();
        for (JSONObject item : items) {
            if (item.optInt("id") > n) a.put(item);
        }
        return a;
    }
}
