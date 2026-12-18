package phone.polaris.app;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.os.SystemClock;
import android.util.Base64;
import android.view.View;

import org.json.JSONObject;

/**
 * Android 跨应用悬浮窗迷你桌宠原生 Canvas 视图（v4.1）：
 * - 漫级角色优先渲染前端同步的 128px 高清透明动漫头像 Bitmap（圆形裁切 + 柔和呼吸律动）；
 * - 白模角色回落绘制精致立体素体轮廓，零额外 WebView，内存占用 <1MB；
 * - 复用 PolarisOverlayService 的拖拽/贴边/setGestureHidden，无障碍点击与截屏前自动瞬时隐身。
 */
final class PetOverlayCanvasView extends View {
    private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint strokePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint bmpPaint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
    private final RectF rect = new RectF();
    private final Path path = new Path();
    private Bitmap avatarBitmap = null;
    private String lastAvatarHash = "";

    private String rigId = "chibi_human";
    private String ears = "";
    private String hat = "";
    private int skinColor = Color.parseColor("#FFE6D5");
    private int hairColor = Color.parseColor("#3B4275");
    private int primaryColor = Color.parseColor("#6366F1");
    private int accentColor = Color.parseColor("#F472B6");
    private int eyeColor = Color.parseColor("#4F46E5");
    private int blushColor = Color.parseColor("#FDA4AF");
    private int outlineColor = Color.parseColor("#27293D");

    private boolean attached = false;
    private long startMs = SystemClock.uptimeMillis();

    PetOverlayCanvasView(Context context) {
        super(context);
        fillPaint.setStyle(Paint.Style.FILL);
        strokePaint.setStyle(Paint.Style.STROKE);
        strokePaint.setStrokeCap(Paint.Cap.ROUND);
        strokePaint.setStrokeJoin(Paint.Join.ROUND);
    }

    void applySpec(JSONObject spec) {
        if (spec == null) return;
        rigId = spec.optString("rigId", "white_model");
        ears = spec.optString("ears", "");
        hat = spec.optString("hat", "");
        String b64 = spec.optString("avatarBase64", "").trim();
        if (b64.isEmpty()) {
            avatarBitmap = null;
            lastAvatarHash = "";
        } else {
            String h = b64.length() + ":" + b64.substring(0, Math.min(24, b64.length()));
            if (!h.equals(lastAvatarHash)) {
                lastAvatarHash = h;
                try {
                    byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                    avatarBitmap = BitmapFactory.decodeByteArray(raw, 0, raw.length);
                } catch (Exception ignored) {
                    avatarBitmap = null;
                }
            }
        }
        JSONObject p = spec.optJSONObject("palette");
        if (p != null) {
            skinColor = parseColorSafe(p.optString("skin"), skinColor);
            hairColor = parseColorSafe(p.optString("hair"), hairColor);
            primaryColor = parseColorSafe(p.optString("primary"), primaryColor);
            accentColor = parseColorSafe(p.optString("accent"), accentColor);
            eyeColor = parseColorSafe(p.optString("eye"), eyeColor);
            blushColor = parseColorSafe(p.optString("blush"), blushColor);
            outlineColor = parseColorSafe(p.optString("outline"), outlineColor);
        }
        invalidate();
    }

    private static int parseColorSafe(String raw, int fallback) {
        if (raw == null || raw.trim().isEmpty()) return fallback;
        try {
            return Color.parseColor(raw.trim());
        } catch (Exception ignored) {
            return fallback;
        }
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        attached = true;
        startMs = SystemClock.uptimeMillis();
        postInvalidateOnAnimation();
    }

    @Override
    protected void onDetachedFromWindow() {
        attached = false;
        super.onDetachedFromWindow();
    }

    @Override
    protected void onDraw(Canvas c) {
        super.onDraw(c);
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        float tSec = (SystemClock.uptimeMillis() - startMs) / 1000f;
        float breath = (float) Math.sin(tSec * 2.6f) * 1.8f;
        // 每 3.6 秒自然眨眼一次（持续 0.16 秒）
        float cycle = tSec % 3.6f;
        boolean blinking = cycle > 3.44f;

        float cx = w * 0.5f;
        float cy = h * 0.56f + breath;
        float u = Math.min(w, h) / 48f;

        // 优先绘制漫级高清透明动漫头像（圆形柔光遮罩 + 柔和呼吸起伏）
        if (avatarBitmap != null && !avatarBitmap.isRecycled()) {
            float rad = Math.min(w, h) * 0.48f;
            int save = c.save();
            path.reset();
            path.addCircle(w * 0.5f, h * 0.5f, rad, Path.Direction.CW);
            c.clipPath(path);
            float pad = breath * 0.6f;
            rect.set(w * 0.5f - rad, h * 0.5f - rad + pad, w * 0.5f + rad, h * 0.5f + rad + pad);
            c.drawBitmap(avatarBitmap, null, rect, bmpPaint);
            c.restoreToCount(save);
            if (attached && getVisibility() == VISIBLE) postInvalidateDelayed(33L);
            return;
        }

        strokePaint.setColor(outlineColor);
        strokePaint.setStrokeWidth(Math.max(1.5f, 1.8f * u));

        // 1) 兽耳（如猫耳/狐耳/兔耳）
        if (ears.contains("cat") || ears.contains("fox") || "critter_quad".equals(rigId)) {
            int earCol = "critter_quad".equals(rigId) ? primaryColor : hairColor;
            for (int side : new int[]{-1, 1}) {
                path.reset();
                path.moveTo(cx + side * 6f * u, cy - 10f * u);
                path.quadTo(cx + side * 14f * u, cy - 23f * u, cx + side * 15f * u, cy - 8f * u);
                path.close();
                fillPaint.setColor(earCol);
                c.drawPath(path, fillPaint);
                c.drawPath(path, strokePaint);
            }
        } else if (ears.contains("bunny")) {
            for (int side : new int[]{-1, 1}) {
                rect.set(cx + side * 7f * u - 3.5f * u, cy - 24f * u, cx + side * 7f * u + 3.5f * u, cy - 8f * u);
                fillPaint.setColor(Color.WHITE);
                c.drawOval(rect, fillPaint);
                c.drawOval(rect, strokePaint);
            }
        }

        // 2) 头部 / 团子主体
        int bodyCol = "chibi_human".equals(rigId) ? skinColor : primaryColor;
        rect.set(cx - 15.5f * u, cy - 14.5f * u, cx + 15.5f * u, cy + 14.5f * u);
        fillPaint.setColor(bodyCol);
        c.drawOval(rect, fillPaint);
        c.drawOval(rect, strokePaint);

        // 人形白模刘海弧
        if ("chibi_human".equals(rigId)) {
            path.reset();
            rect.set(cx - 16f * u, cy - 15.5f * u, cx + 16f * u, cy + 12f * u);
            path.arcTo(rect, 195f, 150f);
            path.quadTo(cx + 6f * u, cy - 3f * u, cx, cy - 6.5f * u);
            path.quadTo(cx - 7f * u, cy - 3f * u, cx - 15.2f * u, cy - 5.5f * u);
            path.close();
            fillPaint.setColor(hairColor);
            c.drawPath(path, fillPaint);
            c.drawPath(path, strokePaint);
        }

        // 3) 双眼
        for (int side : new int[]{-1, 1}) {
            float ex = cx + side * 6.2f * u;
            float ey = cy + 0.5f * u;
            if (blinking) {
                c.drawLine(ex - 2.8f * u, ey, ex + 2.8f * u, ey, strokePaint);
            } else {
                fillPaint.setColor(eyeColor);
                c.drawCircle(ex, ey, 3.1f * u, fillPaint);
                fillPaint.setColor(Color.WHITE);
                c.drawCircle(ex - 1f * u, ey - 1f * u, 1.1f * u, fillPaint);
            }
        }

        // 4) 腮红 & 猫嘴
        fillPaint.setColor(blushColor);
        fillPaint.setAlpha(135);
        c.drawCircle(cx - 9.5f * u, cy + 4.5f * u, 2.5f * u, fillPaint);
        c.drawCircle(cx + 9.5f * u, cy + 4.5f * u, 2.5f * u, fillPaint);
        fillPaint.setAlpha(255);

        path.reset();
        path.moveTo(cx - 3.2f * u, cy + 5.2f * u);
        path.quadTo(cx - 1.5f * u, cy + 7.4f * u, cx, cy + 5.2f * u);
        path.quadTo(cx + 1.5f * u, cy + 7.4f * u, cx + 3.2f * u, cy + 5.2f * u);
        c.drawPath(path, strokePaint);

        // 5) 头饰（光环 / 皇冠 / 嫩芽）
        if (hat.contains("halo")) {
            Paint haloP = new Paint(strokePaint);
            haloP.setColor(Color.parseColor("#FACC15"));
            haloP.setStrokeWidth(Math.max(1.8f, 2f * u));
            rect.set(cx - 9.5f * u, cy - 21f * u, cx + 9.5f * u, cy - 16f * u);
            c.drawOval(rect, haloP);
        } else if (hat.contains("sprout")) {
            fillPaint.setColor(Color.parseColor("#4ADE80"));
            c.drawCircle(cx - 3.5f * u, cy - 18f * u, 3.2f * u, fillPaint);
            c.drawCircle(cx + 3.5f * u, cy - 18f * u, 3.2f * u, fillPaint);
        } else if (hat.contains("crown")) {
            path.reset();
            path.moveTo(cx - 6f * u, cy - 14f * u);
            path.lineTo(cx - 7f * u, cy - 21f * u);
            path.lineTo(cx, cy - 17f * u);
            path.lineTo(cx + 7f * u, cy - 21f * u);
            path.lineTo(cx + 6f * u, cy - 14f * u);
            path.close();
            fillPaint.setColor(Color.parseColor("#FBBF24"));
            c.drawPath(path, fillPaint);
            c.drawPath(path, strokePaint);
        }

        if (attached && getVisibility() == VISIBLE) {
            postInvalidateDelayed(33L); // ~30fps 低功耗省电跨应用伴随动画
        }
    }
}
