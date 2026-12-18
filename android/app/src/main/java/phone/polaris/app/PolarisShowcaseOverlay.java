package phone.polaris.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.DisplayMetrics;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * AI 宣传演播视觉层（与录屏引擎解耦，可随内置录屏启停，也可单独开启配合系统录屏 / scrcpy）：
 * - 全屏完全透传（FLAG_NOT_TOUCHABLE | FLAG_NOT_FOCUSABLE），绝不拦截用户或无障碍手势；
 * - 绘制 AI 触控可视化特效：点击双环扩散波纹 + 步数角标、滑动渐变轨迹与移动光珠、输入/全局动作提示；
 * - 绘制抖音/B 站安全区「实况步骤字幕胶囊」（避开右侧点赞栏与底部文案区）；
 * - 支持起录 3-2-1 居中倒计时动画；
 * - 提供 setCaptureHidden(true/false) 在无障碍多模态截屏前瞬时隐藏，避免干扰视觉识别。
 */
final class PolarisShowcaseOverlay {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static volatile PolarisShowcaseOverlay instance;

    private final Context appCtx;
    private final WindowManager wm;
    private final OverlayCanvasView view;
    private final WindowManager.LayoutParams lp;

    private boolean attached = false;
    private boolean showcaseEnabled = false;
    private boolean recordingActive = false;
    private boolean touchFxEnabled = true;
    private boolean stepBadgeEnabled = true;
    private String capsulePosition = "top"; // top | mid_bottom | hidden
    private String capsuleText = "";
    private boolean captureHidden = false;
    private int countdownNumber = 0;

    private PolarisShowcaseOverlay(Context ctx) {
        this.appCtx = ctx.getApplicationContext();
        this.wm = (WindowManager) appCtx.getSystemService(Context.WINDOW_SERVICE);
        this.view = new OverlayCanvasView(appCtx);
        int type = Build.VERSION.SDK_INT >= 26
                ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                : WindowManager.LayoutParams.TYPE_PHONE;
        int flags = WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
                | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS;
        lp = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                type,
                flags,
                PixelFormat.TRANSLUCENT);
        lp.gravity = Gravity.TOP | Gravity.START;
        if (Build.VERSION.SDK_INT >= 28) {
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }
    }

    private static PolarisShowcaseOverlay get(Context ctx) {
        if (instance == null && ctx != null) {
            synchronized (PolarisShowcaseOverlay.class) {
                if (instance == null) {
                    instance = new PolarisShowcaseOverlay(ctx);
                }
            }
        }
        return instance;
    }

    static boolean isActive() {
        PolarisShowcaseOverlay inst = instance;
        return inst != null && (inst.showcaseEnabled || inst.recordingActive);
    }

    static void configure(Context ctx, Boolean active, Boolean touchFx, String capsule, Boolean stepBadge) {
        if (ctx == null) return;
        MAIN.post(() -> {
            PolarisShowcaseOverlay inst = get(ctx);
            if (inst == null) return;
            if (active != null) inst.showcaseEnabled = active;
            if (touchFx != null) inst.touchFxEnabled = touchFx;
            if (capsule != null && !capsule.isEmpty()) inst.capsulePosition = capsule;
            if (stepBadge != null) inst.stepBadgeEnabled = stepBadge;
            inst.syncAttachmentOnMain();
            inst.view.invalidate();
        });
    }

    static void setRecordingActive(Context ctx, boolean active, boolean touchFx, String capsule, boolean stepBadge) {
        if (ctx == null) return;
        MAIN.post(() -> {
            PolarisShowcaseOverlay inst = get(ctx);
            if (inst == null) return;
            inst.recordingActive = active;
            inst.touchFxEnabled = touchFx;
            if (capsule != null && !capsule.isEmpty()) inst.capsulePosition = capsule;
            inst.stepBadgeEnabled = stepBadge;
            if (!active) {
                inst.countdownNumber = 0;
                if (!inst.showcaseEnabled) inst.capsuleText = "";
            }
            inst.syncAttachmentOnMain();
            inst.view.invalidate();
        });
    }

    static void showCountdown(Context ctx, int number) {
        if (ctx == null) return;
        MAIN.post(() -> {
            PolarisShowcaseOverlay inst = get(ctx);
            if (inst == null) return;
            inst.countdownNumber = Math.max(0, number);
            inst.syncAttachmentOnMain();
            inst.view.invalidate();
        });
    }

    static void updateCaption(Context ctx, String text) {
        PolarisShowcaseOverlay inst = ctx != null ? get(ctx) : instance;
        if (inst == null) return;
        MAIN.post(() -> {
            inst.capsuleText = text == null ? "" : text.trim();
            if (inst.attached) inst.view.invalidate();
        });
    }

    static void emitTap(Context ctx, float x, float y, String label, int step) {
        PolarisShowcaseOverlay inst = ctx != null ? get(ctx) : instance;
        if (inst == null) return;
        MAIN.post(() -> {
            if (!inst.shouldRenderFx()) return;
            if (label != null && !label.isEmpty()) inst.capsuleText = label;
            if (inst.touchFxEnabled) {
                inst.view.addTap(x, y, inst.stepBadgeEnabled ? step : 0);
            }
            inst.view.invalidate();
        });
    }

    static void emitSwipe(Context ctx, float x1, float y1, float x2, float y2, int durationMs, String label, int step) {
        PolarisShowcaseOverlay inst = ctx != null ? get(ctx) : instance;
        if (inst == null) return;
        MAIN.post(() -> {
            if (!inst.shouldRenderFx()) return;
            if (label != null && !label.isEmpty()) inst.capsuleText = label;
            if (inst.touchFxEnabled) {
                inst.view.addSwipe(x1, y1, x2, y2, Math.max(300, durationMs), inst.stepBadgeEnabled ? step : 0);
            }
            inst.view.invalidate();
        });
    }

    static void emitDemo(Context ctx, String kind) {
        if (ctx == null) return;
        MAIN.post(() -> {
            PolarisShowcaseOverlay inst = get(ctx);
            if (inst == null) return;
            if (!Settings.canDrawOverlays(inst.appCtx)) return;
            DisplayMetrics dm = inst.appCtx.getResources().getDisplayMetrics();
            boolean prev = inst.showcaseEnabled;
            inst.showcaseEnabled = true;
            inst.syncAttachmentOnMain();
            if ("swipe".equals(kind)) {
                inst.capsuleText = "↑ 演示滑动轨迹：上滑浏览列表";
                inst.view.addSwipe(dm.widthPixels * 0.52f, dm.heightPixels * 0.62f,
                        dm.widthPixels * 0.52f, dm.heightPixels * 0.30f, 480, 2);
            } else {
                inst.capsuleText = "👆 演示点击波纹：点击「立即出发」";
                inst.view.addTap(dm.widthPixels * 0.50f, dm.heightPixels * 0.46f, 1);
            }
            if (!prev && !inst.recordingActive) {
                MAIN.postDelayed(() -> {
                    if (!inst.recordingActive && !prev) {
                        inst.showcaseEnabled = false;
                        inst.capsuleText = "";
                        inst.syncAttachmentOnMain();
                    }
                }, 1400);
            }
        });
    }

    /** 多模态无障碍截屏前临时隐藏特效与字幕层，避免遮挡 AI 视觉识图 */
    static void setCaptureHidden(boolean hidden) {
        PolarisShowcaseOverlay inst = instance;
        if (inst == null || !inst.attached) return;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            inst.captureHidden = hidden;
            inst.view.setVisibility(hidden ? View.INVISIBLE : View.VISIBLE);
            return;
        }
        CountDownLatch latch = new CountDownLatch(1);
        MAIN.post(() -> {
            try {
                inst.captureHidden = hidden;
                if (inst.attached) inst.view.setVisibility(hidden ? View.INVISIBLE : View.VISIBLE);
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(180, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
        }
    }

    private boolean shouldRenderFx() {
        return attached && (showcaseEnabled || recordingActive);
    }

    private void syncAttachmentOnMain() {
        boolean need = (showcaseEnabled || recordingActive || countdownNumber > 0)
                && Settings.canDrawOverlays(appCtx);
        if (need && !attached) {
            try {
                view.setVisibility(captureHidden ? View.INVISIBLE : View.VISIBLE);
                wm.addView(view, lp);
                attached = true;
            } catch (Exception ignored) {
            }
        } else if (!need && attached) {
            try {
                wm.removeViewImmediate(view);
            } catch (Exception ignored) {
            }
            attached = false;
            view.clearFx();
        }
    }

    private static final class TapFx {
        final float x, y;
        final int step;
        final long startAt;
        final long durationMs = 560;

        TapFx(float x, float y, int step) {
            this.x = x;
            this.y = y;
            this.step = step;
            this.startAt = SystemClock.uptimeMillis();
        }
    }

    private static final class SwipeFx {
        final float x1, y1, x2, y2;
        final int step;
        final long startAt;
        final long durationMs;

        SwipeFx(float x1, float y1, float x2, float y2, long moveMs, int step) {
            this.x1 = x1;
            this.y1 = y1;
            this.x2 = x2;
            this.y2 = y2;
            this.step = step;
            this.startAt = SystemClock.uptimeMillis();
            this.durationMs = Math.max(600, moveMs + 340);
        }
    }

    private final class OverlayCanvasView extends View {
        private final List<TapFx> taps = new ArrayList<>();
        private final List<SwipeFx> swipes = new ArrayList<>();
        private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint linePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint capsuleBg = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint capsuleBorder = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint badgeText = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint countPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final RectF rect = new RectF();
        private final float dp;

        OverlayCanvasView(Context context) {
            super(context);
            dp = context.getResources().getDisplayMetrics().density;

            ringPaint.setStyle(Paint.Style.STROKE);
            fillPaint.setStyle(Paint.Style.FILL);
            linePaint.setStyle(Paint.Style.STROKE);
            linePaint.setStrokeCap(Paint.Cap.ROUND);

            capsuleBg.setStyle(Paint.Style.FILL);
            capsuleBg.setColor(0xD811141E);

            capsuleBorder.setStyle(Paint.Style.STROKE);
            capsuleBorder.setStrokeWidth(1.2f * dp);
            capsuleBorder.setColor(0x558EA4FF);

            textPaint.setColor(Color.WHITE);
            textPaint.setTextSize(14f * dp);
            textPaint.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD));

            badgeText.setColor(Color.WHITE);
            badgeText.setTextSize(11f * dp);
            badgeText.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD));
            badgeText.setTextAlign(Paint.Align.CENTER);

            countPaint.setColor(Color.WHITE);
            countPaint.setTextSize(72f * dp);
            countPaint.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD));
            countPaint.setTextAlign(Paint.Align.CENTER);
        }

        void addTap(float x, float y, int step) {
            taps.add(new TapFx(x, y, step));
            if (taps.size() > 8) taps.remove(0);
            postInvalidateOnAnimation();
        }

        void addSwipe(float x1, float y1, float x2, float y2, long moveMs, int step) {
            swipes.add(new SwipeFx(x1, y1, x2, y2, moveMs, step));
            if (swipes.size() > 4) swipes.remove(0);
            postInvalidateOnAnimation();
        }

        void clearFx() {
            taps.clear();
            swipes.clear();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            long now = SystemClock.uptimeMillis();
            boolean animating = false;
            int w = getWidth();
            int h = getHeight();
            if (w <= 0 || h <= 0) return;

            // 1. 起录居中大号倒计时（3-2-1）
            if (countdownNumber > 0) {
                float cx = w * 0.5f;
                float cy = h * 0.44f;
                fillPaint.setColor(0xCC11141E);
                canvas.drawCircle(cx, cy, 62f * dp, fillPaint);
                ringPaint.setColor(0xFF6373FF);
                ringPaint.setStrokeWidth(4f * dp);
                canvas.drawCircle(cx, cy, 62f * dp, ringPaint);
                Paint.FontMetrics fm = countPaint.getFontMetrics();
                float ty = cy - (fm.ascent + fm.descent) * 0.5f;
                canvas.drawText(String.valueOf(countdownNumber), cx, ty, countPaint);
                return;
            }

            // 2. AI 点击波纹特效
            Iterator<TapFx> tapIt = taps.iterator();
            while (tapIt.hasNext()) {
                TapFx fx = tapIt.next();
                float p = (now - fx.startAt) / (float) fx.durationMs;
                if (p >= 1f) {
                    tapIt.remove();
                    continue;
                }
                animating = true;
                float ease = 1f - (1f - p) * (1f - p);
                int alphaOuter = Math.max(0, Math.min(255, Math.round((1f - p) * 230)));
                int alphaInner = Math.max(0, Math.min(255, Math.round((1f - p * 0.7f) * 240)));

                // 外扩散光环
                ringPaint.setStrokeWidth(3.2f * dp * (1f - 0.4f * p));
                ringPaint.setColor(Color.argb(alphaOuter, 99, 115, 255));
                canvas.drawCircle(fx.x, fx.y, (14f + 42f * ease) * dp, ringPaint);

                // 次级内波纹
                if (p > 0.12f) {
                    float p2 = (p - 0.12f) / 0.88f;
                    int a2 = Math.max(0, Math.min(255, Math.round((1f - p2) * 180)));
                    ringPaint.setStrokeWidth(2f * dp);
                    ringPaint.setColor(Color.argb(a2, 56, 224, 184));
                    canvas.drawCircle(fx.x, fx.y, (10f + 28f * p2) * dp, ringPaint);
                }

                // 中心靶点
                fillPaint.setColor(Color.argb(alphaInner, 99, 115, 255));
                canvas.drawCircle(fx.x, fx.y, 11f * dp * (1f - 0.35f * p), fillPaint);
                fillPaint.setColor(Color.argb(alphaInner, 255, 255, 255));
                canvas.drawCircle(fx.x, fx.y, 4.5f * dp, fillPaint);

                // 步数角标
                if (fx.step > 0) {
                    float bx = fx.x + 22f * dp;
                    float by = fx.y - 22f * dp;
                    fillPaint.setColor(Color.argb(alphaInner, 20, 24, 38));
                    canvas.drawCircle(bx, by, 11f * dp, fillPaint);
                    ringPaint.setStrokeWidth(1.5f * dp);
                    ringPaint.setColor(Color.argb(alphaInner, 99, 115, 255));
                    canvas.drawCircle(bx, by, 11f * dp, ringPaint);
                    badgeText.setAlpha(alphaInner);
                    Paint.FontMetrics fm = badgeText.getFontMetrics();
                    canvas.drawText(String.valueOf(fx.step), bx, by - (fm.ascent + fm.descent) * 0.5f, badgeText);
                }
            }

            // 3. AI 滑动轨迹特效
            Iterator<SwipeFx> swIt = swipes.iterator();
            while (swIt.hasNext()) {
                SwipeFx fx = swIt.next();
                float p = (now - fx.startAt) / (float) fx.durationMs;
                if (p >= 1f) {
                    swIt.remove();
                    continue;
                }
                animating = true;
                float moveP = Math.min(1f, p / 0.65f);
                float fade = p > 0.65f ? Math.max(0f, 1f - (p - 0.65f) / 0.35f) : 1f;
                int alpha = Math.max(0, Math.min(255, Math.round(fade * 235)));

                float curX = fx.x1 + (fx.x2 - fx.x1) * moveP;
                float curY = fx.y1 + (fx.y2 - fx.y1) * moveP;

                linePaint.setStrokeWidth(7f * dp);
                linePaint.setShader(new LinearGradient(
                        fx.x1, fx.y1, curX, curY,
                        Color.argb(alpha / 3, 56, 224, 184),
                        Color.argb(alpha, 99, 115, 255),
                        Shader.TileMode.CLAMP));
                canvas.drawLine(fx.x1, fx.y1, curX, curY, linePaint);
                linePaint.setShader(null);

                // 移动光珠
                fillPaint.setColor(Color.argb(alpha, 99, 115, 255));
                canvas.drawCircle(curX, curY, 13f * dp, fillPaint);
                fillPaint.setColor(Color.argb(alpha, 255, 255, 255));
                canvas.drawCircle(curX, curY, 5.5f * dp, fillPaint);

                // 起点淡圈
                ringPaint.setStrokeWidth(2f * dp);
                ringPaint.setColor(Color.argb(alpha / 2, 56, 224, 184));
                canvas.drawCircle(fx.x1, fx.y1, 9f * dp, ringPaint);
            }

            // 4. 抖音 / B 站安全区实况步骤字幕胶囊
            if (!"hidden".equals(capsulePosition) && !capsuleText.isEmpty() && (recordingActive || showcaseEnabled)) {
                drawSafeCapsule(canvas, w, h, now);
                if (recordingActive) animating = true;
            }

            if (animating) {
                postInvalidateOnAnimation();
            }
        }

        private void drawSafeCapsule(Canvas canvas, int w, int h, long now) {
            float maxTextW = w * 0.70f;
            String txt = capsuleText;
            while (txt.length() > 6 && textPaint.measureText(txt) > maxTextW) {
                txt = txt.substring(0, txt.length() - 2) + "…";
            }
            float textW = textPaint.measureText(txt);
            float padH = 14f * dp;
            float dotGap = 18f * dp;
            float boxW = Math.min(w * 0.80f, padH * 2 + dotGap + textW);
            float boxH = 38f * dp;

            // 左侧轻微偏移以远离抖音右侧 18% 互动栏（点赞/评论头像）
            float left = "mid_bottom".equals(capsulePosition)
                    ? Math.max(14f * dp, (w * 0.82f - boxW) * 0.5f)
                    : (w - boxW) * 0.5f;
            float top = "mid_bottom".equals(capsulePosition) ? h * 0.68f : h * 0.11f;

            rect.set(left, top, left + boxW, top + boxH);
            float r = boxH * 0.5f;
            canvas.drawRoundRect(rect, r, r, capsuleBg);
            canvas.drawRoundRect(rect, r, r, capsuleBorder);

            // 状态呼吸点（录屏中=红点呼吸，纯特效=主题蓝点）
            float pulse = 0.65f + 0.35f * (float) Math.sin(now / 260.0);
            int dotAlpha = Math.round(pulse * 255);
            fillPaint.setColor(recordingActive
                    ? Color.argb(dotAlpha, 255, 77, 94)
                    : Color.argb(240, 108, 126, 255));
            canvas.drawCircle(left + padH + 4.5f * dp, top + boxH * 0.5f, 4.5f * dp, fillPaint);

            Paint.FontMetrics fm = textPaint.getFontMetrics();
            float ty = top + boxH * 0.5f - (fm.ascent + fm.descent) * 0.5f;
            canvas.drawText(txt, left + padH + dotGap, ty, textPaint);
        }
    }
}
