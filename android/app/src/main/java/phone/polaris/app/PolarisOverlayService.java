package phone.polaris.app;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 全局系统悬浮窗服务（SYSTEM_ALERT_WINDOW）：
 * - 收起态：空闲为可拖动迷你悬浮球（点一下直接展开极简浮窗，不强切主界面）；任务运行时为紧凑灵动胶囊（状态点 + 步数 + 接手/停）；
 * - 展开态（极简实用）：
 *   1) 顶栏：状态 + 回主界面 + 收起（可拖动）；
 *   2) 文本区：可滚动查看最新 AI 回复文本与最近步骤摘要（流式原地刷新，不打断打字）；
 *   3) 快捷控制行：运行中一键「接手」「中断」；审批/接手时直接点「允许/拒绝」或「交回 AI」；
 *   4) 底部一行输入条：点输入框自动临时切可聚焦弹键盘，发消息或点外部即刻恢复透传焦点不抢底层 App。
 * - 无障碍点击/滑动/截屏前调用 setGestureHidden(true) 临时隐藏并透传触控，防误点自家浮窗。
 */
public class PolarisOverlayService extends Service {
    private static volatile PolarisOverlayService instance = null;
    private static volatile boolean running = false;
    private static volatile boolean manualOrb = false;
    private static volatile Events activeEvents = null;
    private static volatile TaskState pendingState = null;
    private static volatile Bitmap latestVdPreview = null;
    private static volatile long lastVdPreviewPushAt = 0L;
    private static volatile JSONObject petAvatarSpec = null;

    static void updatePetAvatar(Context ctx, JSONObject spec) {
        petAvatarSpec = spec;
        PolarisOverlayService svc = instance;
        if (svc != null) {
            svc.main.post(() -> {
                if (!svc.expanded && svc.orbRootView != null) {
                    TaskState st = svc.currentState;
                    if (st == null) {
                        st = new TaskState();
                        st.visible = true;
                        st.mode = "idle";
                    }
                    svc.bindMiniOrb(st);
                }
            });
        }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private WindowManager wm;
    private WindowManager.LayoutParams lp;
    private LinearLayout rootBox;
    private TaskState currentState = null;
    private boolean expanded = false;
    private boolean thinkingCollapsed = false;
    private boolean vdPreviewOpen = false;
    private boolean gestureHidden = false;
    private boolean inputFocused = false;
    private boolean dragging = false;
    private Runnable autoDismissTask = null;
    private Runnable elapsedTicker = null;

    // 迷你悬浮小圆球持久化视图引用（单次建壳，原地更新文字与色环，绝不重建闪烁或打断拖拽）
    private LinearLayout orbRootView = null;
    private PetOverlayCanvasView orbPetView = null;
    private TextView orbMainText = null;
    private TextView orbSubText = null;
    private GradientDrawable orbBg = null;

    // 展开态持久化视图引用（流式文本更新时原地改文字，绝不重建 EditText 打断用户输入）
    private LinearLayout expandedCardView = null;
    private View expDotView = null;
    private TextView expHeadTitle = null;
    private TextView expElapsedView = null;
    private TextView expSubView = null;
    private LinearLayout expVdBox = null;
    private TextView expVdToggle = null;
    private ImageView expVdImage = null;
    private LinearLayout expThinkBox = null;
    private TextView expThinkToggle = null;
    private ScrollView expThinkScroll = null;
    private TextView expThinkView = null;
    private TextView expLogsView = null;
    private ScrollView expMsgScroll = null;
    private TextView expMsgView = null;
    private LinearLayout expActionSlot = null;
    private LinearLayout expInputRow = null;
    private EditText expInput = null;
    private String lastRenderedActionKey = "";

    static final class InteractiveFieldSpec {
        String name = "";
        String label = "";
        String type = "text"; // text | textarea | number | select | checkbox | date
        String placeholder = "";
        boolean required = false;
        Object defaultValue = null;
        final List<String> options = new ArrayList<>();
    }

    static final class InteractiveSpec {
        String callId = "";
        String kind = "confirm"; // question | form | confirm
        String title = "";
        String description = "";
        boolean multiple = false;
        final List<String> options = new ArrayList<>();
        final List<InteractiveFieldSpec> fields = new ArrayList<>();

        static InteractiveSpec fromJson(JSONObject j) {
            if (j == null) return null;
            InteractiveSpec sp = new InteractiveSpec();
            sp.callId = j.optString("callId", "");
            sp.kind = j.optString("kind", "confirm");
            sp.title = j.optString("title", "");
            sp.description = j.optString("description", "");
            sp.multiple = j.optBoolean("multiple", false);
            JSONArray opts = j.optJSONArray("options");
            if (opts != null) {
                for (int i = 0; i < opts.length(); i++) {
                    String s = opts.optString(i, "").trim();
                    if (!s.isEmpty()) sp.options.add(s);
                }
            }
            JSONArray fArr = j.optJSONArray("fields");
            if (fArr != null) {
                for (int i = 0; i < fArr.length(); i++) {
                    JSONObject fo = fArr.optJSONObject(i);
                    if (fo == null) continue;
                    InteractiveFieldSpec f = new InteractiveFieldSpec();
                    f.name = fo.optString("name", "field_" + (i + 1));
                    f.label = fo.optString("label", f.name);
                    f.type = fo.optString("type", "text");
                    f.placeholder = fo.optString("placeholder", "");
                    f.required = fo.optBoolean("required", false);
                    if (fo.has("defaultValue") && !fo.isNull("defaultValue")) {
                        f.defaultValue = fo.opt("defaultValue");
                    }
                    JSONArray fOpts = fo.optJSONArray("options");
                    if (fOpts != null) {
                        for (int k = 0; k < fOpts.length(); k++) {
                            String os = fOpts.optString(k, "").trim();
                            if (!os.isEmpty()) f.options.add(os);
                        }
                    }
                    sp.fields.add(f);
                }
            }
            return sp;
        }
    }

    static final class TaskState {
        boolean visible;
        String mode = "idle"; // idle | running | paused | handoff | approval | interactive | done | error
        String phase = "idle"; // requesting | thinking | tool_args | executing | waiting_ui | replying | paused | handoff | done | error
        int step;
        String title = "";
        String detail = "";
        String appName = "";
        String userText = "";
        String thinking = "";
        String replyText = "";
        long startedAt = 0L;
        long phaseStartedAt = 0L;
        boolean canSwitchAway = false;
        String approvalLabel = "";
        String approvalSummary = "";
        InteractiveSpec interactive = null;
        final List<String> logs = new ArrayList<>();

        static TaskState fromJson(JSONObject j) {
            TaskState s = new TaskState();
            if (j == null) return s;
            s.visible = j.optBoolean("visible", true);
            s.mode = j.optString("mode", "idle");
            s.phase = j.optString("phase", "running".equals(s.mode) ? "requesting" : s.mode);
            s.step = j.optInt("step", 0);
            s.title = j.optString("title", "");
            s.detail = j.optString("detail", "");
            s.appName = j.optString("appName", "");
            s.userText = j.optString("userText", "");
            s.thinking = j.optString("thinking", "");
            s.replyText = j.optString("replyText", "");
            s.startedAt = j.optLong("startedAt", 0L);
            s.phaseStartedAt = j.optLong("phaseStartedAt", 0L);
            s.canSwitchAway = j.optBoolean("canSwitchAway", false);
            JSONObject ap = j.optJSONObject("approval");
            if (ap != null) {
                s.approvalLabel = ap.optString("label", "");
                s.approvalSummary = ap.optString("summary", "");
            }
            JSONObject ia = j.optJSONObject("interactive");
            if (ia != null) {
                s.interactive = InteractiveSpec.fromJson(ia);
            }
            JSONArray arr = j.optJSONArray("logs");
            if (arr != null) {
                int start = Math.max(0, arr.length() - 6);
                for (int i = start; i < arr.length(); i++) {
                    String line = arr.optString(i, "").trim();
                    if (!line.isEmpty()) s.logs.add(line);
                }
            }
            return s;
        }
    }

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static boolean isRunning() {
        return running;
    }

    static boolean start(Context ctx) {
        if (!Settings.canDrawOverlays(ctx)) return false;
        manualOrb = true;
        try {
            ctx.startService(new Intent(ctx, PolarisOverlayService.class));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    static void stop(Context ctx) {
        manualOrb = false;
        pendingState = null;
        running = false;
        try {
            ctx.stopService(new Intent(ctx, PolarisOverlayService.class));
        } catch (Exception ignored) {
        }
    }

    /** 虚拟副屏新帧缩略图推送（节流 600ms，供悬浮窗展开态按需瞄一眼副屏画面） */
    static void updateVirtualPreviewBitmap(Bitmap src) {
        if (src == null) {
            Bitmap old = latestVdPreview;
            latestVdPreview = null;
            if (old != null && !old.isRecycled()) old.recycle();
            PolarisOverlayService svc = instance;
            if (svc != null) svc.main.post(svc::refreshVirtualPreviewOnMain);
            return;
        }
        long now = System.currentTimeMillis();
        if (now - lastVdPreviewPushAt < 600L) return;
        lastVdPreviewPushAt = now;
        try {
            int maxW = 280;
            int w = src.getWidth();
            int h = src.getHeight();
            if (w <= 0 || h <= 0) return;
            Bitmap thumb = w > maxW
                    ? Bitmap.createScaledBitmap(src, maxW, Math.max(1, Math.round(h * (maxW / (float) w))), true)
                    : src.copy(Bitmap.Config.ARGB_8888, false);
            Bitmap old = latestVdPreview;
            latestVdPreview = thumb;
            if (old != null && !old.isRecycled()) old.recycle();
            PolarisOverlayService svc = instance;
            if (svc != null) svc.main.post(svc::refreshVirtualPreviewOnMain);
        } catch (Exception ignored) {
        }
    }

    private void refreshVirtualPreviewOnMain() {
        if (expVdBox == null || expVdImage == null || expVdToggle == null) return;
        Bitmap bmp = latestVdPreview;
        if (bmp == null || bmp.isRecycled()) {
            expVdBox.setVisibility(View.GONE);
            expVdImage.setImageBitmap(null);
            return;
        }
        expVdBox.setVisibility(View.VISIBLE);
        expVdToggle.setText(vdPreviewOpen ? "虚拟副屏实时预览 ▾（点此收起）" : "虚拟副屏运行中 ▸（点此瞄一眼）");
        if (vdPreviewOpen) {
            expVdImage.setImageBitmap(bmp);
            expVdImage.setVisibility(View.VISIBLE);
        } else {
            expVdImage.setVisibility(View.GONE);
        }
    }

    /** 推送任务/对话实时状态到悬浮窗；无权限时静默返回 false */
    static boolean updateTask(Context ctx, JSONObject json) {
        TaskState st = TaskState.fromJson(json);
        boolean active = st.visible;
        if (!active) {
            pendingState = null;
            PolarisOverlayService svc = instance;
            if (svc != null) {
                svc.main.post(() -> svc.applyTaskState(null));
            }
            return true;
        }
        if (!Settings.canDrawOverlays(ctx)) return false;
        pendingState = st;
        PolarisOverlayService svc = instance;
        if (svc != null) {
            svc.main.post(() -> svc.applyTaskState(st));
            return true;
        }
        try {
            ctx.startService(new Intent(ctx, PolarisOverlayService.class));
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    /** 无障碍点击/滑动/截屏前临时隐藏并透传触控，防误点自家浮窗 */
    static void setGestureHidden(boolean hidden) {
        PolarisOverlayService svc = instance;
        if (svc == null || svc.rootBox == null || svc.wm == null || svc.lp == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            svc.applyGestureHiddenOnMain(hidden);
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        svc.main.post(() -> {
            try {
                svc.applyGestureHiddenOnMain(hidden);
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(250, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
        }
    }

    private void applyGestureHiddenOnMain(boolean hidden) {
        if (rootBox == null || wm == null || lp == null || gestureHidden == hidden) return;
        gestureHidden = hidden;
        if (hidden) {
            setInputFocusable(false);
            rootBox.setVisibility(View.INVISIBLE);
            lp.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
        } else {
            lp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
            rootBox.setVisibility(View.VISIBLE);
        }
        try {
            wm.updateViewLayout(rootBox, lp);
        } catch (Exception ignored) {
        }
    }

    /** 动态切换浮窗是否接管输入法焦点：平时透传不挡底层 App，点输入框时立刻弹键盘，点外部/发完即恢复 */
    private void setInputFocusable(boolean focusable) {
        if (lp == null || wm == null || rootBox == null || inputFocused == focusable) return;
        inputFocused = focusable;
        if (focusable) {
            lp.flags &= ~WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            lp.flags |= WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
            lp.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE | WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE;
        } else {
            lp.flags |= WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE;
            lp.flags &= ~WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
            View focused = rootBox.findFocus();
            View tokenHost = focused != null ? focused : (expInput != null ? expInput : rootBox);
            try {
                InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                if (imm != null && tokenHost.getWindowToken() != null) {
                    imm.hideSoftInputFromWindow(tokenHost.getWindowToken(), 0);
                }
            } catch (Exception ignored) {
            }
            if (focused != null) focused.clearFocus();
            if (expInput != null) expInput.clearFocus();
        }
        try {
            wm.updateViewLayout(rootBox, lp);
        } catch (Exception ignored) {
        }
    }

    /** 任意浮窗内 EditText 接入自动获焦与弹键盘 */
    private void wireOverlayEditTextFocus(EditText et) {
        et.setOnTouchListener((v, e) -> {
            if (e.getAction() == MotionEvent.ACTION_DOWN) {
                setInputFocusable(true);
                v.post(() -> {
                    v.requestFocus();
                    try {
                        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                        if (imm != null) imm.showSoftInput(v, InputMethodManager.SHOW_IMPLICIT);
                    } catch (Exception ignored) {
                    }
                });
            }
            return false;
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!Settings.canDrawOverlays(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        instance = this;
        if (wm == null) wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (wm == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (rootBox == null) ensureWindowAttached();
        applyTaskState(pendingState);
        return START_STICKY;
    }

    private void ensureWindowAttached() {
        rootBox = new LinearLayout(this) {
            @Override
            public boolean onTouchEvent(MotionEvent event) {
                if (event != null && event.getAction() == MotionEvent.ACTION_OUTSIDE && inputFocused) {
                    setInputFocusable(false);
                    return true;
                }
                return super.onTouchEvent(event);
            }
        };
        rootBox.setOrientation(LinearLayout.VERTICAL);

        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        lp.x = dp(12);
        lp.y = dp(48);

        try {
            wm.addView(rootBox, lp);
            running = true;
        } catch (Exception e) {
            rootBox = null;
            stopSelf();
        }
    }

    private void cancelAutoDismiss() {
        if (autoDismissTask != null) {
            main.removeCallbacks(autoDismissTask);
            autoDismissTask = null;
        }
    }

    private void cancelElapsedTicker() {
        if (elapsedTicker != null) {
            main.removeCallbacks(elapsedTicker);
            elapsedTicker = null;
        }
    }

    private void ensureElapsedTicker(TaskState st) {
        if (st == null || !"running".equals(st.mode)) {
            cancelElapsedTicker();
            return;
        }
        if (elapsedTicker != null) return;
        elapsedTicker = new Runnable() {
            @Override
            public void run() {
                TaskState cur = currentState;
                if (cur == null || !"running".equals(cur.mode) || rootBox == null) {
                    cancelElapsedTicker();
                    return;
                }
                // 零闪烁：只平滑刷新耗时文字，不再反复改 alpha 闪动
                if (expanded) {
                    if (expElapsedView != null) {
                        String el = formatElapsed(cur.startedAt);
                        expElapsedView.setText(el);
                        expElapsedView.setVisibility(el.isEmpty() ? View.GONE : View.VISIBLE);
                    }
                } else {
                    if (orbSubText != null) {
                        orbSubText.setText(orbSubLabel(cur));
                    }
                }
                main.postDelayed(this, 1000L);
            }
        };
        main.postDelayed(elapsedTicker, 1000L);
    }

    private String formatElapsed(long startedAt) {
        if (startedAt <= 0L) return "";
        long sec = Math.max(0L, (System.currentTimeMillis() - startedAt) / 1000L);
        if (sec < 60L) return sec + "s";
        long m = sec / 60L;
        long r = sec % 60L;
        return m + "m" + (r < 10 ? "0" + r : String.valueOf(r)) + "s";
    }

    private void clearExpandedRefs() {
        expandedCardView = null;
        expDotView = null;
        expHeadTitle = null;
        expElapsedView = null;
        expSubView = null;
        expVdBox = null;
        expVdToggle = null;
        expVdImage = null;
        expThinkBox = null;
        expThinkToggle = null;
        expThinkScroll = null;
        expThinkView = null;
        expLogsView = null;
        expMsgScroll = null;
        expMsgView = null;
        expActionSlot = null;
        expInputRow = null;
        expInput = null;
        lastRenderedActionKey = "";
    }

    private void clearCompactRefs() {
        orbRootView = null;
        orbPetView = null;
        orbMainText = null;
        orbSubText = null;
        orbBg = null;
    }

    private void applyTaskState(TaskState st) {
        cancelAutoDismiss();
        if (rootBox == null) return;
        String prevMode = currentState != null ? currentState.mode : "idle";
        String prevIaCallId = (currentState != null && currentState.interactive != null) ? currentState.interactive.callId : "";
        currentState = st;

        if (st == null || !st.visible) {
            cancelElapsedTicker();
            setInputFocusable(false);
            expanded = false;
            clearExpandedRefs();
            clearCompactRefs();
            if (manualOrb) renderIdleOrb();
            else stopSelf();
            return;
        }

        // 手动常驻悬浮球在 idle 态且未展开时保持极简圆球；展开后直接看消息/发消息
        if ("idle".equals(st.mode) && !expanded) {
            cancelElapsedTicker();
            if (manualOrb) {
                clearExpandedRefs();
                clearCompactRefs();
                renderIdleOrb();
            } else {
                stopSelf();
            }
            return;
        }

        String nextIaCallId = st.interactive != null ? st.interactive.callId : "";
        boolean newInteractive = "interactive".equals(st.mode) && (!"interactive".equals(prevMode) || !nextIaCallId.equals(prevIaCallId));
        if ((("approval".equals(st.mode) || "handoff".equals(st.mode)) && !st.mode.equals(prevMode)) || newInteractive) {
            expanded = true;
        }

        renderTaskUi(st);
        ensureElapsedTicker(st);

        // 仅在「收起态」的 done/error 才自动收起；展开态保留方便用户慢慢看 AI 回复并继续发消息
        if (!expanded && ("done".equals(st.mode) || "error".equals(st.mode))) {
            autoDismissTask = () -> {
                if (!expanded && currentState != null && ("done".equals(currentState.mode) || "error".equals(currentState.mode))) {
                    pendingState = null;
                    applyTaskState(null);
                }
            };
            main.postDelayed(autoDismissTask, 4500L);
        }
    }

    private void renderIdleOrb() {
        setInputFocusable(false);
        clearExpandedRefs();
        TaskState idle = new TaskState();
        idle.visible = true;
        idle.mode = "idle";
        idle.title = "快捷浮窗";
        ensureMiniOrbAttached();
        bindMiniOrb(idle);
        if (!dragging) clampWindowPosition();
    }

    private void renderTaskUi(TaskState st) {
        if (expanded) {
            clearCompactRefs();
            boolean newlyCreated = (expandedCardView == null);
            if (newlyCreated) {
                rootBox.removeAllViews();
                expandedCardView = createExpandedCardShell();
                rootBox.addView(expandedCardView);
            }
            bindExpandedCard(st);
            if (newlyCreated && !dragging) clampWindowPosition();
        } else {
            setInputFocusable(false);
            clearExpandedRefs();
            boolean newlyCreated = ensureMiniOrbAttached();
            bindMiniOrb(st);
            if (newlyCreated && !dragging) clampWindowPosition();
        }
    }

    /** 48dp 极简稳态迷你小圆球：仅建一次，单指随时可拖、松手自动贴边、轻点展开完整思考与控制卡片 */
    private boolean ensureMiniOrbAttached() {
        if (orbRootView != null && orbRootView.getParent() == rootBox) {
            return false;
        }
        clearCompactRefs();
        rootBox.removeAllViews();
        int sizePx = dp(48);

        LinearLayout orb = new LinearLayout(this);
        orb.setOrientation(LinearLayout.VERTICAL);
        orb.setGravity(Gravity.CENTER);
        orb.setElevation(dp(8));

        GradientDrawable bg = new GradientDrawable();
        bg.setShape(GradientDrawable.OVAL);
        bg.setColor(Color.parseColor("#EB171B26"));
        bg.setStroke(dp(2), Color.parseColor("#7B86FF"));
        orb.setBackground(bg);

        PetOverlayCanvasView petView = new PetOverlayCanvasView(this);
        petView.setVisibility(View.GONE);
        orb.addView(petView, new LinearLayout.LayoutParams(dp(44), dp(44)));

        TextView mainTv = new TextView(this);
        mainTv.setText("✦");
        mainTv.setTextColor(Color.WHITE);
        mainTv.setTypeface(null, Typeface.BOLD);
        mainTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        mainTv.setGravity(Gravity.CENTER);
        mainTv.setIncludeFontPadding(false);
        orb.addView(mainTv);

        TextView subTv = new TextView(this);
        subTv.setText("");
        subTv.setTextColor(Color.parseColor("#C7D2FE"));
        subTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f);
        subTv.setGravity(Gravity.CENTER);
        subTv.setMaxLines(1);
        subTv.setIncludeFontPadding(false);
        subTv.setVisibility(View.GONE);
        orb.addView(subTv);

        attachDrag(orb, () -> {
            cancelAutoDismiss();
            expanded = true;
            if (currentState == null) {
                TaskState idle = new TaskState();
                idle.visible = true;
                idle.mode = "idle";
                idle.title = "快捷浮窗";
                currentState = idle;
            }
            renderTaskUi(currentState);
            emitOverlayAction("sync", null);
        }, true);

        orbRootView = orb;
        orbPetView = petView;
        orbMainText = mainTv;
        orbSubText = subTv;
        orbBg = bg;
        rootBox.addView(orb, new LinearLayout.LayoutParams(sizePx, sizePx));
        return true;
    }

    private void bindMiniOrb(TaskState st) {
        if (orbRootView == null || orbMainText == null || orbSubText == null || orbBg == null) return;
        int ringColor = modeColor(st.mode);
        boolean isIdle = "idle".equals(st.mode);
        boolean showMiniPet = isIdle && petAvatarSpec != null && petAvatarSpec.optBoolean("enabled", false);
        if (orbPetView != null) {
            if (showMiniPet) {
                orbPetView.applySpec(petAvatarSpec);
                orbPetView.setVisibility(View.VISIBLE);
                orbMainText.setVisibility(View.GONE);
                orbSubText.setVisibility(View.GONE);
                orbBg.setColor(Color.parseColor("#CC171B26"));
                orbBg.setStroke(dp(2), Color.parseColor("#CCFFFFFF"));
                return;
            }
            orbPetView.setVisibility(View.GONE);
            orbMainText.setVisibility(View.VISIBLE);
        }
        orbBg.setColor(isIdle ? Color.parseColor("#E64F5BFF") : Color.parseColor("#F0151822"));
        orbBg.setStroke(dp(2), isIdle ? Color.parseColor("#CCFFFFFF") : ringColor);

        String mainSym;
        if ("approval".equals(st.mode)) mainSym = "确认";
        else if ("interactive".equals(st.mode)) mainSym = "作答";
        else if ("handoff".equals(st.mode)) mainSym = "接手";
        else if ("paused".equals(st.mode)) mainSym = "⏸";
        else if ("done".equals(st.mode)) mainSym = "✓";
        else if ("error".equals(st.mode)) mainSym = "!";
        else if ("running".equals(st.mode)) mainSym = st.step > 0 ? ("#" + st.step) : "✦";
        else mainSym = "✦";
        orbMainText.setText(mainSym);
        orbMainText.setTextSize(TypedValue.COMPLEX_UNIT_SP, mainSym.length() >= 2 ? 11.5f : 16f);

        String sub = orbSubLabel(st);
        if (sub.isEmpty()) {
            orbSubText.setVisibility(View.GONE);
        } else {
            orbSubText.setText(sub);
            orbSubText.setVisibility(View.VISIBLE);
        }
    }

    private String orbSubLabel(TaskState st) {
        if (st == null || !"running".equals(st.mode)) return "";
        String el = formatElapsed(st.startedAt);
        if (!el.isEmpty()) return el;
        String p = st.phase == null ? "" : st.phase;
        if ("thinking".equals(p)) return "思考";
        if ("executing".equals(p)) return "执行";
        if ("replying".equals(p)) return "回复";
        return "处理";
    }

    /** 构建极简展开卡片骨架（仅建一次，后续流式更新只刷新内容，不打断输入框打字） */
    private LinearLayout createExpandedCardShell() {
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int cardWidth = Math.min(dp(324), dm.widthPixels - dp(20));

        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(11), dp(9), dp(11), dp(9));
        card.setBackground(pillBg(Color.parseColor("#F4151822"), Color.parseColor("#44FFFFFF"), dp(16)));
        card.setElevation(dp(10));
        card.setLayoutParams(new LinearLayout.LayoutParams(cardWidth, ViewGroup.LayoutParams.WRAP_CONTENT));

        // 1) 极简顶栏（可拖动）+ 实时耗时徽标
        LinearLayout head = new LinearLayout(this);
        head.setOrientation(LinearLayout.HORIZONTAL);
        head.setGravity(Gravity.CENTER_VERTICAL);

        expDotView = new View(this);
        LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(9), dp(9));
        dotLp.setMarginEnd(dp(7));
        head.addView(expDotView, dotLp);

        expHeadTitle = new TextView(this);
        expHeadTitle.setTextColor(Color.WHITE);
        expHeadTitle.setTypeface(null, Typeface.BOLD);
        expHeadTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.8f);
        expHeadTitle.setMaxLines(1);
        expHeadTitle.setEllipsize(TextUtils.TruncateAt.END);
        head.addView(expHeadTitle, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        expElapsedView = new TextView(this);
        expElapsedView.setTextColor(Color.parseColor("#A5B4FC"));
        expElapsedView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        expElapsedView.setPadding(dp(6), dp(2), dp(6), dp(2));
        expElapsedView.setBackground(pillBg(Color.parseColor("#2A4F5BFF"), Color.TRANSPARENT, dp(10)));
        LinearLayout.LayoutParams elLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        elLp.setMarginEnd(dp(5));
        expElapsedView.setVisibility(View.GONE);
        head.addView(expElapsedView, elLp);

        head.addView(chipBtn("回主界面", Color.parseColor("#2B344A"), Color.parseColor("#D8E0FF"), () -> {
            setInputFocusable(false);
            bringMainToFront();
            emitOverlayAction("return_app", null);
        }));
        head.addView(spacer(dp(4)));
        head.addView(chipBtn("收起", Color.parseColor("#2B344A"), Color.WHITE, () -> {
            setInputFocusable(false);
            expanded = false;
            clearExpandedRefs();
            if (currentState == null || "idle".equals(currentState.mode)) {
                if (manualOrb) renderIdleOrb();
                else stopSelf();
            } else {
                renderTaskUi(currentState);
            }
        }));
        head.addView(spacer(dp(4)));
        head.addView(chipBtn("隐藏", Color.parseColor("#3B2830"), Color.parseColor("#FCA5A5"), () -> {
            setInputFocusable(false);
            expanded = false;
            pendingState = null;
            emitOverlayAction("dismiss", null);
            applyTaskState(null);
        }));
        attachDrag(expHeadTitle, null, false);
        card.addView(head);

        // 2) 简短状态行（目标 App / 当前阶段与步骤）
        expSubView = new TextView(this);
        expSubView.setTextColor(Color.parseColor("#9AA4BA"));
        expSubView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.2f);
        expSubView.setMaxLines(2);
        expSubView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(4);
        card.addView(expSubView, subLp);

        // 2.5) 虚拟副屏可选迷你画中画预览（仅虚拟副屏运行时出现，默认收起不占屏）
        expVdBox = new LinearLayout(this);
        expVdBox.setOrientation(LinearLayout.VERTICAL);
        expVdBox.setPadding(dp(8), dp(5), dp(8), dp(5));
        expVdBox.setBackground(pillBg(Color.parseColor("#241F9A62"), Color.parseColor("#5534D399"), dp(10)));
        expVdBox.setVisibility(View.GONE);

        expVdToggle = new TextView(this);
        expVdToggle.setText("虚拟副屏运行中 ▸（点此瞄一眼）");
        expVdToggle.setTextColor(Color.parseColor("#6EE7B7"));
        expVdToggle.setTypeface(null, Typeface.BOLD);
        expVdToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        expVdToggle.setOnClickListener(v -> {
            vdPreviewOpen = !vdPreviewOpen;
            refreshVirtualPreviewOnMain();
        });
        expVdBox.addView(expVdToggle);

        expVdImage = new ImageView(this);
        expVdImage.setScaleType(ImageView.ScaleType.FIT_CENTER);
        expVdImage.setAdjustViewBounds(true);
        expVdImage.setMaxHeight(dp(160));
        expVdImage.setVisibility(View.GONE);
        LinearLayout.LayoutParams vdiLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        vdiLp.topMargin = dp(4);
        expVdBox.addView(expVdImage, vdiLp);

        LinearLayout.LayoutParams vdbLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        vdbLp.topMargin = dp(6);
        card.addView(expVdBox, vdbLp);

        // 3) 独立可折叠「思考过程」流式区（不再丢失思考流）
        expThinkBox = new LinearLayout(this);
        expThinkBox.setOrientation(LinearLayout.VERTICAL);
        expThinkBox.setPadding(dp(8), dp(6), dp(8), dp(6));
        expThinkBox.setBackground(pillBg(Color.parseColor("#24392F64"), Color.parseColor("#448B95FF"), dp(10)));
        expThinkBox.setVisibility(View.GONE);

        expThinkToggle = new TextView(this);
        expThinkToggle.setText("思考过程 ▾");
        expThinkToggle.setTextColor(Color.parseColor("#C4B5FD"));
        expThinkToggle.setTypeface(null, Typeface.BOLD);
        expThinkToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        expThinkToggle.setOnClickListener(v -> {
            thinkingCollapsed = !thinkingCollapsed;
            expThinkToggle.setText(thinkingCollapsed ? "思考过程 ▸（点击展开）" : "思考过程 ▾");
            if (expThinkScroll != null) expThinkScroll.setVisibility(thinkingCollapsed ? View.GONE : View.VISIBLE);
        });
        expThinkBox.addView(expThinkToggle);

        expThinkScroll = new ScrollView(this) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                int maxH = MeasureSpec.makeMeasureSpec(dp(84), MeasureSpec.AT_MOST);
                super.onMeasure(widthMeasureSpec, maxH);
            }
        };
        expThinkScroll.setVerticalScrollBarEnabled(true);
        expThinkView = new TextView(this);
        expThinkView.setTextColor(Color.parseColor("#D8D2F8"));
        expThinkView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.2f);
        expThinkView.setLineSpacing(dp(1), 1f);
        expThinkScroll.addView(expThinkView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tsLp.topMargin = dp(3);
        expThinkBox.addView(expThinkScroll, tsLp);

        LinearLayout.LayoutParams tbLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tbLp.topMargin = dp(6);
        card.addView(expThinkBox, tbLp);

        // 4) 独立「执行轨迹」区（不再被 replyText 吞掉）
        expLogsView = new TextView(this);
        expLogsView.setTextColor(Color.parseColor("#A7F3D0"));
        expLogsView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.2f);
        expLogsView.setLineSpacing(dp(2), 1f);
        expLogsView.setPadding(dp(8), dp(5), dp(8), dp(5));
        expLogsView.setBackground(pillBg(Color.parseColor("#1E10B981"), Color.parseColor("#3310B981"), dp(9)));
        expLogsView.setVisibility(View.GONE);
        LinearLayout.LayoutParams lgLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lgLp.topMargin = dp(6);
        card.addView(expLogsView, lgLp);

        // 5) 文本消息展示区（可滚动，限高 118dp，看最新对话与回复）
        expMsgScroll = new ScrollView(this) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                int maxH = MeasureSpec.makeMeasureSpec(dp(118), MeasureSpec.AT_MOST);
                super.onMeasure(widthMeasureSpec, maxH);
            }
        };
        expMsgScroll.setVerticalScrollBarEnabled(true);
        expMsgScroll.setPadding(dp(9), dp(7), dp(9), dp(7));
        expMsgScroll.setBackground(pillBg(Color.parseColor("#1EFFFFFF"), Color.TRANSPARENT, dp(10)));
        expMsgView = new TextView(this);
        expMsgView.setTextColor(Color.parseColor("#EEF2FA"));
        expMsgView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.2f);
        expMsgView.setLineSpacing(dp(2), 1f);
        expMsgScroll.addView(expMsgView, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams msgLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        msgLp.topMargin = dp(6);
        card.addView(expMsgScroll, msgLp);

        // 6) 动作控制区
        expActionSlot = new LinearLayout(this);
        expActionSlot.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams actLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        actLp.topMargin = dp(6);
        card.addView(expActionSlot, actLp);

        // 7) 底部一行发消息输入条
        expInputRow = new LinearLayout(this);
        expInputRow.setOrientation(LinearLayout.HORIZONTAL);
        expInputRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams inRowLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        inRowLp.topMargin = dp(6);

        expInput = new EditText(this);
        expInput.setHint("发消息、补充指令，或点「另开闲聊」…");
        expInput.setHintTextColor(Color.parseColor("#8590A8"));
        expInput.setTextColor(Color.WHITE);
        expInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.2f);
        expInput.setSingleLine(true);
        expInput.setImeOptions(EditorInfo.IME_ACTION_SEND);
        expInput.setPadding(dp(10), dp(6), dp(10), dp(6));
        expInput.setBackground(pillBg(Color.parseColor("#2AFFFFFF"), Color.parseColor("#44FFFFFF"), dp(14)));
        wireOverlayEditTextFocus(expInput);
        expInput.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_SEND
                    || (event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                submitOverlayInput();
                return true;
            }
            return false;
        });
        LinearLayout.LayoutParams etLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        etLp.setMarginEnd(dp(6));
        expInputRow.addView(expInput, etLp);

        expInputRow.addView(chipBtn("发", Color.parseColor("#4F5BFF"), Color.WHITE, this::submitOverlayInput));
        card.addView(expInputRow, inRowLp);

        return card;
    }

    private void submitOverlayInput() {
        if (expInput == null) return;
        String text = expInput.getText() != null ? expInput.getText().toString().trim() : "";
        if (text.isEmpty()) {
            setInputFocusable(false);
            return;
        }
        expInput.setText("");
        setInputFocusable(false);
        emitOverlayAction("send", text);
    }

    private void bindExpandedCard(TaskState st) {
        if (expDotView == null || expHeadTitle == null || expSubView == null || expMsgView == null || expActionSlot == null) return;

        GradientDrawable dotBg = new GradientDrawable();
        dotBg.setShape(GradientDrawable.OVAL);
        dotBg.setColor(modeColor(st.mode));
        expDotView.setBackground(dotBg);
        expDotView.setAlpha(1f);

        expHeadTitle.setText(modeHeading(st));

        if (expElapsedView != null) {
            String el = "running".equals(st.mode) ? formatElapsed(st.startedAt) : "";
            expElapsedView.setText(el);
            expElapsedView.setVisibility(el.isEmpty() ? View.GONE : View.VISIBLE);
        }

        StringBuilder sub = new StringBuilder();
        if (!st.appName.isEmpty()) sub.append(st.appName);
        if (!st.title.isEmpty()) {
            if (sub.length() > 0) sub.append(" · ");
            sub.append(st.title);
        }
        if (!st.detail.isEmpty() && !st.detail.equals(st.title)) {
            if (sub.length() > 0) sub.append("\n");
            sub.append(st.detail);
        }
        if (sub.length() > 0) {
            expSubView.setText(sub.toString());
            expSubView.setVisibility(View.VISIBLE);
        } else {
            expSubView.setVisibility(View.GONE);
        }

        boolean isInteractive = "interactive".equals(st.mode) && st.interactive != null;
        refreshVirtualPreviewOnMain();

        // 独立思考流分区（流式回写，默认展开可手动折叠）
        if (expThinkBox != null && expThinkView != null && expThinkScroll != null) {
            boolean showThink = !isInteractive && !st.thinking.isEmpty();
            expThinkBox.setVisibility(showThink ? View.VISIBLE : View.GONE);
            if (showThink) {
                expThinkView.setText(st.thinking);
                if (expThinkToggle != null) {
                    expThinkToggle.setText(thinkingCollapsed ? "思考过程 ▸（点击展开）" : ("thinking".equals(st.phase) ? "思考过程（实时）▾" : "思考过程 ▾"));
                }
                expThinkScroll.setVisibility(thinkingCollapsed ? View.GONE : View.VISIBLE);
                if (!thinkingCollapsed) {
                    expThinkScroll.post(() -> expThinkScroll.fullScroll(View.FOCUS_DOWN));
                }
            }
        }

        // 独立执行轨迹分区（永不被 replyText 吞掉）
        if (expLogsView != null) {
            boolean showLogs = !isInteractive && !st.logs.isEmpty();
            expLogsView.setVisibility(showLogs ? View.VISIBLE : View.GONE);
            if (showLogs) {
                StringBuilder lb = new StringBuilder();
                int start = Math.max(0, st.logs.size() - 5);
                for (int i = start; i < st.logs.size(); i++) {
                    if (lb.length() > 0) lb.append("\n");
                    lb.append("· ").append(st.logs.get(i));
                }
                expLogsView.setText(lb.toString());
            }
        }

        // 文本对话展示区
        String msgBody = buildMessageBody(st);
        expMsgView.setText(msgBody);
        if (expMsgScroll != null) {
            boolean hasBody = !msgBody.isEmpty();
            boolean showMsg = hasBody && (!isInteractive || !st.replyText.isEmpty() || !st.userText.isEmpty());
            expMsgScroll.setVisibility(showMsg ? View.VISIBLE : View.GONE);
            if (showMsg) {
                expMsgScroll.post(() -> expMsgScroll.fullScroll(View.FOCUS_DOWN));
            }
        }

        if (expInputRow != null) {
            expInputRow.setVisibility(isInteractive ? View.GONE : View.VISIBLE);
        }

        String iaKey = isInteractive ? st.interactive.callId : "";
        String actionKey = isInteractive
                ? ("interactive|" + iaKey)
                : (st.mode + "|" + (st.canSwitchAway || st.step > 0 ? "1" : "0") + "|" + st.approvalSummary + "|" + st.detail);
        if (!actionKey.equals(lastRenderedActionKey)) {
            lastRenderedActionKey = actionKey;
            rebuildActionSlot(st);
        }
    }

    private String buildMessageBody(TaskState st) {
        StringBuilder sb = new StringBuilder();
        if (!st.userText.isEmpty()) {
            sb.append("你：").append(st.userText);
        }
        if (!st.replyText.isEmpty()) {
            if (sb.length() > 0) sb.append("\n\n");
            sb.append("AI：").append(st.replyText);
        }
        if (sb.length() == 0 && st.thinking.isEmpty() && st.logs.isEmpty()) {
            if ("running".equals(st.mode)) {
                return "正在与模型通信，思考与执行进度会实时回写到这里…";
            }
            return "在下方输入消息即可直接和 Polaris 对话；执行中可随时点「暂离」或「另开闲聊」。";
        }
        return sb.toString();
    }

    private void rebuildActionSlot(TaskState st) {
        expActionSlot.removeAllViews();
        if ("interactive".equals(st.mode) && st.interactive != null) {
            expActionSlot.setVisibility(View.VISIBLE);
            buildInteractiveSlot(st.interactive);
            return;
        }
        if ("approval".equals(st.mode)) {
            expActionSlot.setVisibility(View.VISIBLE);
            TextView warn = new TextView(this);
            String desc = !st.approvalSummary.isEmpty() ? st.approvalSummary : (!st.detail.isEmpty() ? st.detail : st.approvalLabel);
            warn.setText("确认敏感操作：" + (desc.isEmpty() ? "请核对当前动作" : desc));
            warn.setTextColor(Color.parseColor("#FFE4B5"));
            warn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
            warn.setPadding(dp(8), dp(6), dp(8), dp(6));
            warn.setBackground(pillBg(Color.parseColor("#33F59E0B"), Color.parseColor("#88F59E0B"), dp(10)));
            expActionSlot.addView(warn, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            LinearLayout acts = new LinearLayout(this);
            acts.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            aLp.topMargin = dp(6);
            acts.addView(flexBtn("允许", Color.parseColor("#1F9A62"), Color.WHITE, () -> emitOverlayAction("approve", null)));
            acts.addView(spacer(dp(6)));
            acts.addView(flexBtn("本次免审", Color.parseColor("#4F5BFF"), Color.WHITE, () -> emitOverlayAction("approve_all", null)));
            acts.addView(spacer(dp(6)));
            acts.addView(flexBtn("拒绝", Color.parseColor("#DC3D43"), Color.WHITE, () -> emitOverlayAction("deny", null)));
            expActionSlot.addView(acts, aLp);
            return;
        }

        if ("paused".equals(st.mode) || "handoff".equals(st.mode)) {
            expActionSlot.setVisibility(View.VISIBLE);
            if (!st.detail.isEmpty()) {
                TextView hint = new TextView(this);
                hint.setText(st.detail);
                hint.setTextColor(Color.parseColor("#D1FAE5"));
                hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                hint.setPadding(dp(8), dp(5), dp(8), dp(5));
                hint.setBackground(pillBg(Color.parseColor("#2A1F9A62"), Color.parseColor("#881F9A62"), dp(10)));
                expActionSlot.addView(hint, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            }
            LinearLayout acts = new LinearLayout(this);
            acts.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            aLp.topMargin = dp(6);
            acts.addView(flexBtn("交回 AI 继续", Color.parseColor("#1F9A62"), Color.WHITE, () -> emitOverlayAction("resume", null)));
            acts.addView(spacer(dp(6)));
            acts.addView(chipBtn("另开闲聊", Color.parseColor("#2B344A"), Color.parseColor("#D8E0FF"), () -> emitOverlayAction("new_chat", null)));
            acts.addView(spacer(dp(10)));
            acts.addView(chipBtn("中断", Color.parseColor("#DC3D43"), Color.WHITE, () -> emitOverlayAction("stop", null)));
            expActionSlot.addView(acts, aLp);
            return;
        }

        if ("running".equals(st.mode)) {
            expActionSlot.setVisibility(View.VISIBLE);
            LinearLayout acts = new LinearLayout(this);
            acts.setOrientation(LinearLayout.HORIZONTAL);
            if (st.canSwitchAway || st.step > 0) {
                acts.addView(flexBtn("暂离看别的", Color.parseColor("#2B344A"), Color.WHITE, () -> emitOverlayAction("switch_away", null)));
                acts.addView(spacer(dp(6)));
            }
            acts.addView(flexBtn("另开闲聊", Color.parseColor("#313B56"), Color.parseColor("#D8E0FF"), () -> emitOverlayAction("new_chat", null)));
            acts.addView(spacer(dp(10)));
            acts.addView(chipBtn("中断", Color.parseColor("#DC3D43"), Color.WHITE, () -> emitOverlayAction("stop", null)));
            expActionSlot.addView(acts, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            return;
        }

        expActionSlot.setVisibility(View.GONE);
    }

    /** 在悬浮窗内原生渲染阻塞式 interactive 卡片（confirm / question / form），提交后直接唤醒挂起的 AI 循环 */
    private void buildInteractiveSlot(InteractiveSpec ia) {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(9), dp(8), dp(9), dp(8));
        box.setBackground(pillBg(Color.parseColor("#2A4F5BFF"), Color.parseColor("#778B95FF"), dp(12)));

        TextView titleView = new TextView(this);
        titleView.setText(ia.title.isEmpty() ? "请确认或作答" : ia.title);
        titleView.setTextColor(Color.WHITE);
        titleView.setTypeface(null, Typeface.BOLD);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        box.addView(titleView);

        if (!ia.description.isEmpty()) {
            TextView descView = new TextView(this);
            descView.setText(ia.description);
            descView.setTextColor(Color.parseColor("#C7D2FE"));
            descView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            LinearLayout.LayoutParams dLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            dLp.topMargin = dp(3);
            box.addView(descView, dLp);
        }

        // 1) confirm：一步确认 / 取消
        if ("confirm".equals(ia.kind)) {
            LinearLayout acts = new LinearLayout(this);
            acts.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            aLp.topMargin = dp(8);
            acts.addView(flexBtn("确认", Color.parseColor("#1F9A62"), Color.WHITE, () -> {
                JSONObject ans = new JSONObject();
                try { ans.put("confirmed", true); } catch (Exception ignored) {}
                submitInteractiveAnswer(ia.callId, ans);
            }));
            acts.addView(spacer(dp(6)));
            acts.addView(flexBtn("取消", Color.parseColor("#3B4256"), Color.WHITE, () -> {
                JSONObject ans = new JSONObject();
                try { ans.put("confirmed", false); } catch (Exception ignored) {}
                submitInteractiveAnswer(ia.callId, ans);
            }));
            box.addView(acts, aLp);
            expActionSlot.addView(box, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            return;
        }

        // 中部可滚动内容区（限高 210dp，既能完整填表又不会顶出屏幕）
        ScrollView bodyScroll = new ScrollView(this) {
            @Override
            protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
                int maxH = MeasureSpec.makeMeasureSpec(dp(210), MeasureSpec.AT_MOST);
                super.onMeasure(widthMeasureSpec, maxH);
            }
        };
        bodyScroll.setVerticalScrollBarEnabled(true);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        bodyScroll.addView(body, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams scLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        scLp.topMargin = dp(7);

        TextView errView = new TextView(this);
        errView.setTextColor(Color.parseColor("#FCA5A5"));
        errView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        errView.setVisibility(View.GONE);
        LinearLayout.LayoutParams errLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        errLp.topMargin = dp(5);

        // 2) question：单选 / 多选 + 可选自定义补充
        if ("question".equals(ia.kind)) {
            final String[] singleSelected = new String[]{null};
            final Set<String> multiSelected = new LinkedHashSet<>();
            final List<TextView> optionViews = new ArrayList<>();

            Runnable refreshOptions = () -> {
                for (int i = 0; i < ia.options.size() && i < optionViews.size(); i++) {
                    String opt = ia.options.get(i);
                    boolean on = ia.multiple ? multiSelected.contains(opt) : opt.equals(singleSelected[0]);
                    TextView tv = optionViews.get(i);
                    String prefix = ia.multiple ? (on ? "☑ " : "☐ ") : (on ? "● " : "○ ");
                    tv.setText(prefix + opt);
                    tv.setTextColor(on ? Color.WHITE : Color.parseColor("#DCE3F5"));
                    tv.setBackground(pillBg(
                            on ? Color.parseColor("#5B67FF") : Color.parseColor("#24FFFFFF"),
                            on ? Color.parseColor("#B8C0FF") : Color.parseColor("#33FFFFFF"),
                            dp(10)));
                }
            };

            for (int i = 0; i < ia.options.size(); i++) {
                final String opt = ia.options.get(i);
                TextView optTv = new TextView(this);
                optTv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
                optTv.setPadding(dp(9), dp(7), dp(9), dp(7));
                LinearLayout.LayoutParams oLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                if (i > 0) oLp.topMargin = dp(5);
                optTv.setOnClickListener(v -> {
                    if (ia.multiple) {
                        if (multiSelected.contains(opt)) multiSelected.remove(opt);
                        else multiSelected.add(opt);
                    } else {
                        singleSelected[0] = opt;
                    }
                    errView.setVisibility(View.GONE);
                    refreshOptions.run();
                });
                optionViews.add(optTv);
                body.addView(optTv, oLp);
            }
            refreshOptions.run();

            EditText customEt = makeOverlayFieldInput("自定义补充回答（可选）", "text", "");
            LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            cLp.topMargin = dp(6);
            body.addView(customEt, cLp);

            box.addView(bodyScroll, scLp);
            box.addView(errView, errLp);

            LinearLayout acts = new LinearLayout(this);
            acts.setOrientation(LinearLayout.HORIZONTAL);
            LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            aLp.topMargin = dp(7);
            acts.addView(flexBtn("提交", Color.parseColor("#4F5BFF"), Color.WHITE, () -> {
                String custom = customEt.getText() != null ? customEt.getText().toString().trim() : "";
                JSONObject ans = new JSONObject();
                try {
                    if (ia.multiple) {
                        JSONArray arr = new JSONArray();
                        for (String s : multiSelected) arr.put(s);
                        ans.put("selected", arr);
                    } else if (singleSelected[0] != null) {
                        ans.put("selected", singleSelected[0]);
                    }
                    if (!custom.isEmpty()) ans.put("customInput", custom);
                } catch (Exception ignored) {}
                submitInteractiveAnswer(ia.callId, ans);
            }));
            acts.addView(spacer(dp(6)));
            acts.addView(chipBtn("跳过", Color.parseColor("#2B344A"), Color.parseColor("#CBD5E1"), () -> {
                JSONObject ans = new JSONObject();
                try { ans.put("__skipped", true); } catch (Exception ignored) {}
                submitInteractiveAnswer(ia.callId, ans);
            }));
            box.addView(acts, aLp);
            expActionSlot.addView(box, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            return;
        }

        // 3) form：完整支持 text / textarea / number / date / select(内联选项防 BadTokenException) / checkbox
        final Map<String, Object> formValues = new LinkedHashMap<>();
        final Map<String, EditText> textInputs = new LinkedHashMap<>();

        for (int i = 0; i < ia.fields.size(); i++) {
            final InteractiveFieldSpec f = ia.fields.get(i);
            TextView lbl = new TextView(this);
            lbl.setText(f.label + (f.required ? " *" : ""));
            lbl.setTextColor(Color.parseColor("#E2E8F0"));
            lbl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            LinearLayout.LayoutParams lLp = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            if (i > 0) lLp.topMargin = dp(7);
            body.addView(lbl, lLp);

            if ("checkbox".equals(f.type)) {
                boolean initChecked = Boolean.TRUE.equals(f.defaultValue);
                formValues.put(f.name, initChecked);
                TextView chk = new TextView(this);
                chk.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
                chk.setPadding(dp(9), dp(6), dp(9), dp(6));
                String hint = !f.placeholder.isEmpty() ? f.placeholder : "是";
                Runnable paintChk = () -> {
                    boolean on = Boolean.TRUE.equals(formValues.get(f.name));
                    chk.setText((on ? "☑ " : "☐ ") + hint);
                    chk.setTextColor(on ? Color.WHITE : Color.parseColor("#CBD5E1"));
                    chk.setBackground(pillBg(
                            on ? Color.parseColor("#445B67FF") : Color.parseColor("#1FFFFFFF"),
                            on ? Color.parseColor("#8892FF") : Color.parseColor("#33FFFFFF"),
                            dp(9)));
                };
                paintChk.run();
                chk.setOnClickListener(v -> {
                    boolean next = !Boolean.TRUE.equals(formValues.get(f.name));
                    formValues.put(f.name, next);
                    errView.setVisibility(View.GONE);
                    paintChk.run();
                });
                LinearLayout.LayoutParams cLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                cLp.topMargin = dp(3);
                body.addView(chk, cLp);
            } else if ("select".equals(f.type) && !f.options.isEmpty()) {
                String def = f.defaultValue != null ? String.valueOf(f.defaultValue) : f.options.get(0);
                if (!f.options.contains(def)) def = f.options.get(0);
                formValues.put(f.name, def);

                LinearLayout optCol = new LinearLayout(this);
                optCol.setOrientation(LinearLayout.VERTICAL);
                final List<TextView> optChips = new ArrayList<>();
                Runnable paintSelect = () -> {
                    String cur = String.valueOf(formValues.get(f.name));
                    for (int k = 0; k < f.options.size() && k < optChips.size(); k++) {
                        String opt = f.options.get(k);
                        boolean on = opt.equals(cur);
                        TextView tv = optChips.get(k);
                        tv.setText((on ? "● " : "○ ") + opt);
                        tv.setTextColor(on ? Color.WHITE : Color.parseColor("#CBD5E1"));
                        tv.setBackground(pillBg(
                                on ? Color.parseColor("#5B67FF") : Color.parseColor("#1FFFFFFF"),
                                on ? Color.parseColor("#B8C0FF") : Color.parseColor("#33FFFFFF"),
                                dp(9)));
                    }
                };
                for (int k = 0; k < f.options.size(); k++) {
                    final String opt = f.options.get(k);
                    TextView tv = new TextView(this);
                    tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
                    tv.setPadding(dp(9), dp(6), dp(9), dp(6));
                    LinearLayout.LayoutParams oLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    if (k > 0) oLp.topMargin = dp(4);
                    tv.setOnClickListener(v -> {
                        formValues.put(f.name, opt);
                        errView.setVisibility(View.GONE);
                        paintSelect.run();
                    });
                    optChips.add(tv);
                    optCol.addView(tv, oLp);
                }
                paintSelect.run();
                LinearLayout.LayoutParams scColLp = new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                scColLp.topMargin = dp(3);
                body.addView(optCol, scColLp);
            } else {
                String defStr = f.defaultValue != null ? String.valueOf(f.defaultValue) : "";
                String ph = !f.placeholder.isEmpty() ? f.placeholder : ("date".equals(f.type) ? "YYYY-MM-DD" : ("请输入" + f.label));
                EditText et = makeOverlayFieldInput(ph, f.type, defStr);
                textInputs.put(f.name, et);
                if ("date".equals(f.type)) {
                    LinearLayout dateRow = new LinearLayout(this);
                    dateRow.setOrientation(LinearLayout.HORIZONTAL);
                    dateRow.setGravity(Gravity.CENTER_VERTICAL);
                    LinearLayout.LayoutParams etLp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
                    etLp.setMarginEnd(dp(5));
                    dateRow.addView(et, etLp);
                    dateRow.addView(chipBtn("今天", Color.parseColor("#2B344A"), Color.parseColor("#D8E0FF"), () -> {
                        String today = new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
                        et.setText(today);
                        errView.setVisibility(View.GONE);
                    }));
                    LinearLayout.LayoutParams drLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    drLp.topMargin = dp(3);
                    body.addView(dateRow, drLp);
                } else {
                    LinearLayout.LayoutParams etLp = new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
                    etLp.topMargin = dp(3);
                    body.addView(et, etLp);
                }
            }
        }

        box.addView(bodyScroll, scLp);
        box.addView(errView, errLp);

        LinearLayout acts = new LinearLayout(this);
        acts.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams aLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        aLp.topMargin = dp(7);
        acts.addView(flexBtn("提交", Color.parseColor("#4F5BFF"), Color.WHITE, () -> {
            JSONObject ans = new JSONObject();
            for (InteractiveFieldSpec f : ia.fields) {
                Object val;
                if (textInputs.containsKey(f.name)) {
                    EditText et = textInputs.get(f.name);
                    String raw = et != null && et.getText() != null ? et.getText().toString().trim() : "";
                    if (f.required && raw.isEmpty()) {
                        errView.setText("请填写「" + f.label + "」");
                        errView.setVisibility(View.VISIBLE);
                        return;
                    }
                    if ("number".equals(f.type) && !raw.isEmpty()) {
                        try {
                            val = raw.contains(".") ? Double.parseDouble(raw) : Long.parseLong(raw);
                        } catch (Exception e) {
                            val = raw;
                        }
                    } else {
                        val = raw;
                    }
                } else {
                    val = formValues.get(f.name);
                    if (f.required && (val == null || "".equals(val))) {
                        errView.setText("请填写「" + f.label + "」");
                        errView.setVisibility(View.VISIBLE);
                        return;
                    }
                }
                try {
                    ans.put(f.name, val == null ? "" : val);
                } catch (Exception ignored) {
                }
            }
            submitInteractiveAnswer(ia.callId, ans);
        }));
        acts.addView(spacer(dp(6)));
        acts.addView(chipBtn("跳过", Color.parseColor("#2B344A"), Color.parseColor("#CBD5E1"), () -> {
            JSONObject ans = new JSONObject();
            try { ans.put("__skipped", true); } catch (Exception ignored) {}
            submitInteractiveAnswer(ia.callId, ans);
        }));
        box.addView(acts, aLp);
        expActionSlot.addView(box, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
    }

    private EditText makeOverlayFieldInput(String placeholder, String fieldType, String initialValue) {
        EditText et = new EditText(this);
        et.setHint(placeholder);
        et.setHintTextColor(Color.parseColor("#8590A8"));
        et.setTextColor(Color.WHITE);
        et.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        et.setPadding(dp(9), dp(6), dp(9), dp(6));
        et.setBackground(pillBg(Color.parseColor("#26FFFFFF"), Color.parseColor("#44FFFFFF"), dp(10)));
        if ("textarea".equals(fieldType)) {
            et.setSingleLine(false);
            et.setMinLines(2);
            et.setMaxLines(4);
            et.setGravity(Gravity.TOP | Gravity.START);
            et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        } else if ("number".equals(fieldType)) {
            et.setSingleLine(true);
            et.setInputType(InputType.TYPE_CLASS_NUMBER | InputType.TYPE_NUMBER_FLAG_DECIMAL | InputType.TYPE_NUMBER_FLAG_SIGNED);
        } else {
            et.setSingleLine(true);
            et.setInputType(InputType.TYPE_CLASS_TEXT);
        }
        if (initialValue != null && !initialValue.isEmpty()) {
            et.setText(initialValue);
        }
        wireOverlayEditTextFocus(et);
        return et;
    }

    private void submitInteractiveAnswer(String callId, JSONObject answer) {
        setInputFocusable(false);
        Events ev = activeEvents;
        if (ev == null) return;
        try {
            JSONObject d = new JSONObject();
            d.put("action", "interactive_submit");
            d.put("source", "overlay");
            d.put("callId", callId);
            d.put("answer", answer != null ? answer : new JSONObject());
            ev.emit(Events.OVERLAY_ACTION, d);
        } catch (Exception ignored) {
        }
    }

    private String capsuleText(TaskState st) {
        if ("approval".equals(st.mode)) return "待确认 · " + (st.approvalSummary.isEmpty() ? "敏感操作" : st.approvalSummary);
        if ("interactive".equals(st.mode)) {
            String t = st.interactive != null && !st.interactive.title.isEmpty() ? st.interactive.title : st.title;
            return "待作答 · " + (t.isEmpty() ? "请填写交互表单" : t);
        }
        if ("handoff".equals(st.mode)) return "等你接手 · " + (st.detail.isEmpty() ? "完成后点继续" : st.detail);
        if ("paused".equals(st.mode)) return "已暂停 · 点此继续";
        if ("done".equals(st.mode)) return !st.replyText.isEmpty() ? st.replyText.replace('\n', ' ') : "已完成 · " + (st.title.isEmpty() ? "点击展开" : st.title);
        if ("error".equals(st.mode)) return "已中断 · " + (st.title.isEmpty() ? "点击展开" : st.title);

        String el = formatElapsed(st.startedAt);
        String elTag = el.isEmpty() ? "" : (" " + el);
        String phase = st.phase == null ? "" : st.phase;
        if ("thinking".equals(phase)) {
            String hint = !st.detail.isEmpty() ? st.detail : st.title;
            return "思考" + elTag + (hint.isEmpty() ? "…" : (" · " + hint));
        }
        if ("tool_args".equals(phase)) {
            return "准备" + elTag + " · " + (st.title.isEmpty() ? "生成参数…" : st.title);
        }
        if ("executing".equals(phase) && st.step > 0) {
            return "#" + st.step + elTag + " · " + (st.title.isEmpty() ? "执行中…" : st.title);
        }
        if ("waiting_ui".equals(phase)) {
            return "规划下一步" + elTag + "…";
        }
        if ("replying".equals(phase) && !st.replyText.isEmpty()) {
            return "回复中" + elTag + " · " + st.replyText.replace('\n', ' ');
        }
        String prefix = st.step > 0 ? ("#" + st.step + elTag + " · ") : ("处理中" + elTag + " · ");
        return prefix + (!st.title.isEmpty() ? st.title : "等待模型响应…");
    }

    private String modeHeading(TaskState st) {
        switch (st.mode) {
            case "approval": return "Polaris · 等待确认";
            case "interactive": return "Polaris · 等待作答";
            case "handoff": return "Polaris · 请人工接手";
            case "paused": return "Polaris · 已暂停";
            case "done": return "Polaris · 已完成";
            case "error": return "Polaris · 已中断";
            case "idle": return "Polaris · 快捷浮窗";
            default: {
                String p = st.phase == null ? "" : st.phase;
                if ("thinking".equals(p)) return "Polaris · 思考中";
                if ("tool_args".equals(p)) return "Polaris · 准备操作";
                if ("executing".equals(p)) return st.step > 0 ? ("Polaris · 第 " + st.step + " 步") : "Polaris · 执行中";
                if ("waiting_ui".equals(p)) return "Polaris · 规划中";
                if ("replying".equals(p)) return "Polaris · 回复中";
                return st.step > 0 ? ("Polaris · 第 " + st.step + " 步") : "Polaris · 生成中…";
            }
        }
    }

    private int modeColor(String mode) {
        switch (mode == null ? "" : mode) {
            case "approval": return Color.parseColor("#F59E0B");
            case "interactive": return Color.parseColor("#A78BFA");
            case "handoff":
            case "paused": return Color.parseColor("#34D399");
            case "done": return Color.parseColor("#22C55E");
            case "error": return Color.parseColor("#EF4444");
            case "idle": return Color.parseColor("#94A3B8");
            default: return Color.parseColor("#7B86FF");
        }
    }

    private TextView chipBtn(String text, int bgColor, int fgColor, Runnable onClick) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(fgColor);
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
        tv.setTypeface(null, Typeface.BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setPadding(dp(9), dp(5), dp(9), dp(5));
        tv.setBackground(pillBg(bgColor, Color.TRANSPARENT, dp(14)));
        tv.setOnClickListener(v -> onClick.run());
        return tv;
    }

    private TextView flexBtn(String text, int bgColor, int fgColor, Runnable onClick) {
        TextView tv = chipBtn(text, bgColor, fgColor, onClick);
        tv.setPadding(dp(8), dp(7), dp(8), dp(7));
        tv.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return tv;
    }

    private View spacer(int widthPx) {
        View v = new View(this);
        v.setLayoutParams(new LinearLayout.LayoutParams(widthPx, 1));
        return v;
    }

    private GradientDrawable pillBg(int fill, int stroke, int radiusPx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.RECTANGLE);
        d.setCornerRadius(radiusPx);
        d.setColor(fill);
        if (stroke != Color.TRANSPARENT) d.setStroke(dp(1), stroke);
        return d;
    }

    private void attachDrag(View handle, Runnable onTap, boolean snapEdge) {
        handle.setOnTouchListener(new View.OnTouchListener() {
            int initX, initY;
            float downX, downY;
            boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (lp == null || wm == null || rootBox == null) return false;
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        dragging = true;
                        initX = lp.x;
                        initY = lp.y;
                        downX = e.getRawX();
                        downY = e.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        int dx = Math.round(e.getRawX() - downX);
                        int dy = Math.round(e.getRawY() - downY);
                        if (Math.abs(dx) > 8 || Math.abs(dy) > 8) moved = true;
                        lp.x = initX + dx;
                        lp.y = initY + dy;
                        clampWindowPosition();
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        dragging = false;
                        if (moved && snapEdge) {
                            DisplayMetrics dm = getResources().getDisplayMetrics();
                            int orbW = rootBox.getWidth() > 0 ? rootBox.getWidth() : dp(48);
                            int center = lp.x + orbW / 2;
                            lp.x = center < dm.widthPixels / 2 ? dp(8) : Math.max(dp(8), dm.widthPixels - orbW - dp(8));
                            clampWindowPosition();
                        }
                        if (!moved && e.getAction() == MotionEvent.ACTION_UP && onTap != null) {
                            onTap.run();
                        }
                        return true;
                    default:
                        return false;
                }
            }
        });
    }

    private void clampWindowPosition() {
        if (lp == null || wm == null || rootBox == null) return;
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int viewW = rootBox.getWidth() > 0 ? rootBox.getWidth() : (expanded ? Math.min(dp(324), dm.widthPixels - dp(20)) : dp(48));
        int viewH = rootBox.getHeight() > 0 ? rootBox.getHeight() : dp(48);
        int maxX = Math.max(dp(6), dm.widthPixels - viewW - dp(6));
        int maxY = Math.max(dp(40), dm.heightPixels - viewH - dp(24));
        lp.x = Math.max(dp(6), Math.min(maxX, lp.x));
        lp.y = Math.max(dp(32), Math.min(maxY, lp.y));
        try {
            wm.updateViewLayout(rootBox, lp);
        } catch (Exception ignored) {
        }
    }

    private void bringMainToFront() {
        try {
            Intent open = new Intent(PolarisOverlayService.this, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(open);
        } catch (Exception ignored) {
        }
    }

    private void emitOverlayAction(String action, String text) {
        Events ev = activeEvents;
        if (ev == null) return;
        try {
            JSONObject d = new JSONObject();
            d.put("action", action);
            d.put("source", "overlay");
            if (text != null) d.put("text", text);
            ev.emit(Events.OVERLAY_ACTION, d);
        } catch (Exception ignored) {
        }
    }

    private int dp(int v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    @Override
    public void onDestroy() {
        cancelAutoDismiss();
        cancelElapsedTicker();
        setInputFocusable(false);
        clearExpandedRefs();
        clearCompactRefs();
        running = false;
        if (instance == this) instance = null;
        if (wm != null && rootBox != null) {
            try { wm.removeView(rootBox); } catch (Exception ignored) {}
            rootBox = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
