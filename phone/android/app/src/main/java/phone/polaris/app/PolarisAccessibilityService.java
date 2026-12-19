package phone.polaris.app;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Bundle;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 无障碍跨 App 自动化服务（Phone Use v3.7 提速 + A11y-Ref + 连招 + 自动让路）：
 * - 可见性去噪 + 1-based [ref] 索引缓存，支持 click_ref / input_ref / scroll_ref 优先无障碍直达；
 * - executeBatch 单次原语执行多步连招，显著减少 LLM 轮次往返；
 * - 用户主动切去别的应用时自动发送 A11Y_USER_AWAY 事件让路暂停，绝不与用户抢屏；
 * - 动作后事件驱动早退等待稳定，兼顾速度与画面新鲜度。
 */
public class PolarisAccessibilityService extends AccessibilityService {
    private static final class RefTarget {
        final String text;
        final String desc;
        final String viewId;
        final int cx;
        final int cy;

        RefTarget(String text, String desc, String viewId, int cx, int cy) {
            this.text = text;
            this.desc = desc;
            this.viewId = viewId;
            this.cx = cx;
            this.cy = cy;
        }
    }

    private static volatile PolarisAccessibilityService instance;
    private static volatile Events activeEvents = null;
    private static volatile String lastPackage = "";
    private static volatile boolean watchTargetEnabled = false;
    private static volatile String expectedTargetPkg = "";
    private static final AtomicLong lastAiActionAt = new AtomicLong(0);
    private static final AtomicLong lastExternalEventAt = new AtomicLong(0);

    private final Map<Integer, RefTarget> refCache = new HashMap<>();

    static void attachEvents(Events ev) {
        activeEvents = ev;
    }

    static void setWatchTarget(boolean enabled, String targetPkg) {
        watchTargetEnabled = enabled;
        if (enabled && targetPkg != null && !targetPkg.trim().isEmpty()) {
            expectedTargetPkg = targetPkg.trim();
        } else if (!enabled) {
            expectedTargetPkg = "";
        }
        lastAiActionAt.set(System.currentTimeMillis());
    }

    static void markAiAction(String pkg) {
        lastAiActionAt.set(System.currentTimeMillis());
        if (pkg != null && !pkg.trim().isEmpty() && !isIgnoredSystemPkg(pkg)) {
            expectedTargetPkg = pkg.trim();
            watchTargetEnabled = true;
        }
    }

    static PolarisAccessibilityService getInstance() {
        return instance;
    }

    static boolean isConnected() {
        return instance != null;
    }

    static String currentPackage() {
        return lastPackage;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null || event.getPackageName() == null) return;
        String pkg = event.getPackageName().toString();
        if (!pkg.equals(getPackageName())) {
            String prev = lastPackage;
            boolean ignored = isIgnoredSystemPkg(pkg);
            if (!ignored) {
                lastPackage = pkg;
            }
            lastExternalEventAt.set(System.currentTimeMillis());
            if (!ignored && !pkg.equals(prev) && !pkg.isEmpty()) {
                PolarisScreenRecordService.recordTimelineEvent(
                        this, "app_switch", "切换至 " + shortAppLabel(pkg), null, pkg, null, null, null, null);
                // 检测用户主动切到其他应用：超过 AI 动作宽限窗（1.8s）即通知上层自动暂停让路
                if (watchTargetEnabled && !expectedTargetPkg.isEmpty() && !pkg.equals(expectedTargetPkg)) {
                    long sinceAi = System.currentTimeMillis() - lastAiActionAt.get();
                    if (sinceAi > 1800L) {
                        String exp = expectedTargetPkg;
                        watchTargetEnabled = false;
                        Events ev = activeEvents;
                        if (ev != null) {
                            try {
                                ev.emit(Events.A11Y_USER_AWAY, new JSONObject()
                                        .put("currentPkg", pkg)
                                        .put("expectedPkg", exp));
                            } catch (Exception ignoredEx) {
                            }
                        }
                    }
                }
            }
        } else if (lastPackage.isEmpty()) {
            lastPackage = pkg;
        }
    }

    /** 过滤系统弹窗、安全中心、权限框、输入法与启动器噪声，避免宣传字幕胶囊被「安全服务/输入法」污染 */
    private static boolean isIgnoredSystemPkg(String pkg) {
        if (pkg == null || pkg.isEmpty()) return true;
        String p = pkg.toLowerCase();
        return p.startsWith("com.android.systemui")
                || p.contains("permissioncontroller")
                || p.contains("securitycenter")
                || p.contains("securitycore")
                || p.contains("inputmethod")
                || p.contains("keyboard")
                || p.contains(".ime")
                || p.endsWith("ime")
                || p.contains("sogou")
                || p.contains("baidu.input")
                || p.contains("iflytek.input")
                || p.contains("gboard")
                || p.equals("android");
    }

    @Override
    public void onInterrupt() {
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        super.onDestroy();
    }

    /** 查找目标前台应用窗口根（优先排除自家悬浮窗窗口，避免读到 Polaris 自身浮窗） */
    private AccessibilityNodeInfo findTargetRoot() {
        String selfPkg = getPackageName();
        AccessibilityNodeInfo active = getRootInActiveWindow();
        if (active != null && active.getPackageName() != null && !selfPkg.equals(active.getPackageName().toString())) {
            return active;
        }
        try {
            List<AccessibilityWindowInfo> windows = getWindows();
            if (windows != null) {
                for (AccessibilityWindowInfo w : windows) {
                    if (w == null || w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                    AccessibilityNodeInfo r = w.getRoot();
                    if (r != null) {
                        CharSequence p = r.getPackageName();
                        if (p != null && !selfPkg.equals(p.toString())) {
                            if (active != null) active.recycle();
                            return r;
                        }
                        r.recycle();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return active;
    }

    /** 事件驱动早退等待：最少等 minMs，外部窗口安静 150ms 或到达 maxMs 即立刻返回 */
    void waitForStable(int minMs, int maxMs) {
        long start = System.currentTimeMillis();
        sleepQuiet(minMs);
        while (System.currentTimeMillis() - start < maxMs) {
            long sinceEv = System.currentTimeMillis() - lastExternalEventAt.get();
            if (sinceEv >= 150) break;
            sleepQuiet(50);
        }
    }

    private static void sleepQuiet(long ms) {
        if (ms <= 0) return;
        try {
            Thread.sleep(ms);
        } catch (InterruptedException ignored) {
        }
    }

    /** 读取当前前台窗口高信噪比控件树，并为每个有效节点分配 1-based [ref] 索引缓存 */
    JSONObject dumpTree() throws Exception {
        AccessibilityNodeInfo root = findTargetRoot();
        DisplayMetrics dm = getResources().getDisplayMetrics();
        Rect screenRect = new Rect(0, 0, dm.widthPixels, dm.heightPixels);
        JSONObject out = new JSONObject();
        String pkg = root != null && root.getPackageName() != null ? root.getPackageName().toString() : lastPackage;
        out.put("package", pkg);
        out.put("screenW", dm.widthPixels);
        out.put("screenH", dm.heightPixels);
        JSONArray nodes = new JSONArray();
        Map<Integer, RefTarget> freshRefs = new HashMap<>();
        if (root != null) {
            collectNodes(root, nodes, 0, screenRect, freshRefs);
            root.recycle();
        }
        synchronized (refCache) {
            refCache.clear();
            refCache.putAll(freshRefs);
        }
        out.put("count", nodes.length());
        out.put("nodes", nodes);
        return out;
    }

    /** 动作后的极简当前屏摘要（最多 10 个可见文本/描述，帮助模型判断是否已切页） */
    String compactScreenHint() {
        AccessibilityNodeInfo root = findTargetRoot();
        if (root == null) return "";
        DisplayMetrics dm = getResources().getDisplayMetrics();
        Rect screenRect = new Rect(0, 0, dm.widthPixels, dm.heightPixels);
        JSONArray nodes = new JSONArray();
        try {
            collectNodes(root, nodes, 0, screenRect, null);
        } finally {
            root.recycle();
        }
        StringBuilder sb = new StringBuilder();
        int picked = 0;
        for (int i = 0; i < nodes.length() && picked < 10; i++) {
            JSONObject o = nodes.optJSONObject(i);
            if (o == null) continue;
            String lbl = o.optString("text", "");
            if (lbl.isEmpty()) lbl = o.optString("desc", "");
            if (lbl.isEmpty()) continue;
            if (picked > 0) sb.append(" | ");
            sb.append(lbl.length() > 24 ? lbl.substring(0, 24) : lbl);
            picked++;
        }
        return sb.toString();
    }

    private void collectNodes(AccessibilityNodeInfo node, JSONArray out, int depth, Rect screenRect, Map<Integer, RefTarget> refs) {
        if (node == null || out.length() >= 90 || depth > 16) return;
        if (!node.isVisibleToUser()) return;

        CharSequence t = node.getText();
        CharSequence d = node.getContentDescription();
        String text = t == null ? "" : t.toString().trim();
        String desc = d == null ? "" : d.toString().trim();
        String vid = shortViewId(node.getViewIdResourceName());
        boolean clickable = node.isClickable();
        boolean editable = node.isEditable();
        boolean scrollable = node.isScrollable();
        boolean checked = node.isChecked();
        boolean selected = node.isSelected();

        boolean meaningful = !text.isEmpty() || !desc.isEmpty() || editable
                || (clickable && (!vid.isEmpty() || node.getChildCount() == 0))
                || (scrollable && !vid.isEmpty());

        if (meaningful) {
            Rect r = new Rect();
            node.getBoundsInScreen(r);
            if (r.width() > 2 && r.height() > 2 && Rect.intersects(screenRect, r)) {
                try {
                    int refId = out.length() + 1;
                    int cx = Math.max(0, Math.min(screenRect.right, r.centerX()));
                    int cy = Math.max(0, Math.min(screenRect.bottom, r.centerY()));
                    JSONObject o = new JSONObject();
                    o.put("ref", refId);
                    if (!text.isEmpty()) o.put("text", text.length() > 80 ? text.substring(0, 80) : text);
                    if (!desc.isEmpty()) o.put("desc", desc.length() > 80 ? desc.substring(0, 80) : desc);
                    if (!vid.isEmpty()) o.put("id", vid);
                    o.put("cls", shortClass(node.getClassName()));
                    if (clickable) o.put("clickable", true);
                    if (editable) o.put("editable", true);
                    if (scrollable) o.put("scrollable", true);
                    if (checked) o.put("checked", true);
                    if (selected) o.put("selected", true);
                    o.put("cx", cx);
                    o.put("cy", cy);
                    o.put("w", r.width());
                    o.put("h", r.height());
                    out.put(o);
                    if (refs != null) {
                        refs.put(refId, new RefTarget(text, desc, vid, cx, cy));
                    }
                } catch (Exception ignored) {
                }
            }
        }
        int childCount = node.getChildCount();
        for (int i = 0; i < childCount && out.length() < 90; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                collectNodes(child, out, depth + 1, screenRect, refs);
                child.recycle();
            }
        }
    }

    private String shortClass(CharSequence c) {
        if (c == null) return "";
        String s = c.toString();
        int idx = s.lastIndexOf('.');
        return idx >= 0 ? s.substring(idx + 1) : s;
    }

    private String shortViewId(String raw) {
        if (raw == null || raw.isEmpty()) return "";
        int slash = raw.indexOf('/');
        String s = slash >= 0 ? raw.substring(slash + 1) : raw;
        return s.length() > 40 ? s.substring(0, 40) : s;
    }

    private String shortAppLabel(String pkg) {
        try {
            android.content.pm.PackageManager pm = getPackageManager();
            CharSequence l = pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0));
            if (l != null && l.length() > 0) return l.toString();
        } catch (Exception ignored) {
        }
        int dot = pkg.lastIndexOf('.');
        return dot >= 0 ? pkg.substring(dot + 1) : pkg;
    }

    private AccessibilityNodeInfo findNodeNearRef(AccessibilityNodeInfo root, RefTarget ref, int depth) {
        if (root == null || ref == null || depth > 16 || !root.isVisibleToUser()) return null;
        Rect r = new Rect();
        root.getBoundsInScreen(r);
        boolean nearCenter = Math.abs(r.centerX() - ref.cx) <= 28 && Math.abs(r.centerY() - ref.cy) <= 28;
        if (nearCenter) {
            String t = root.getText() == null ? "" : root.getText().toString().trim();
            String d = root.getContentDescription() == null ? "" : root.getContentDescription().toString().trim();
            String vid = shortViewId(root.getViewIdResourceName());
            if ((!ref.viewId.isEmpty() && ref.viewId.equals(vid))
                    || (!ref.text.isEmpty() && ref.text.equals(t))
                    || (!ref.desc.isEmpty() && ref.desc.equals(d))
                    || (ref.text.isEmpty() && ref.desc.isEmpty() && (root.isClickable() || root.isEditable() || root.isScrollable()))) {
                return AccessibilityNodeInfo.obtain(root);
            }
        }
        for (int i = 0; i < root.getChildCount(); i++) {
            AccessibilityNodeInfo c = root.getChild(i);
            if (c != null) {
                AccessibilityNodeInfo hit = findNodeNearRef(c, ref, depth + 1);
                c.recycle();
                if (hit != null) return hit;
            }
        }
        return null;
    }

    /** 按 dumpTree() 分配的 [ref] 编号精准点击（优先无障碍 ACTION_CLICK，不闪浮窗；失败回退坐标手势） */
    boolean clickByRef(int ref) {
        RefTarget target;
        synchronized (refCache) {
            target = refCache.get(ref);
        }
        if (target == null) return false;
        markAiAction(currentPackage());
        String lbl = !target.text.isEmpty() ? target.text : (!target.desc.isEmpty() ? target.desc : ("#" + ref));
        AccessibilityNodeInfo root = findTargetRoot();
        if (root != null) {
            try {
                AccessibilityNodeInfo hit = findNodeNearRef(root, target, 0);
                if (hit != null) {
                    try {
                        AccessibilityNodeInfo cur = hit;
                        while (cur != null && !cur.isClickable()) {
                            cur = cur.getParent();
                        }
                        if (cur != null && cur.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                            int step = PolarisScreenRecordService.recordTimelineEvent(
                                    this, "tap", "点击「" + lbl + "」", null, currentPackage(),
                                    target.cx, target.cy, null, null);
                            PolarisShowcaseOverlay.emitTap(this, target.cx, target.cy, "👆 点击「" + lbl + "」", step);
                            return true;
                        }
                    } finally {
                        hit.recycle();
                    }
                }
            } finally {
                root.recycle();
            }
        }
        return tapWithLabel(target.cx, target.cy, "点击「" + lbl + "」");
    }

    /** 按 [ref] 编号精准聚焦并填入文本 */
    boolean inputByRef(int ref, String text) {
        RefTarget target;
        synchronized (refCache) {
            target = refCache.get(ref);
        }
        if (target == null) return inputText(text);
        markAiAction(currentPackage());
        String val = text == null ? "" : text;
        AccessibilityNodeInfo root = findTargetRoot();
        if (root != null) {
            try {
                AccessibilityNodeInfo hit = findNodeNearRef(root, target, 0);
                if (hit != null) {
                    try {
                        hit.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
                        hit.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                        Bundle b = new Bundle();
                        b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, val);
                        if (hit.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b)) {
                            String preview = val.length() > 18 ? val.substring(0, 18) + "…" : val;
                            PolarisScreenRecordService.recordTimelineEvent(
                                    this, "input", "输入「" + preview + "」", null, currentPackage(), null, null, null, null);
                            PolarisShowcaseOverlay.updateCaption(this, "⌨ 输入「" + preview + "」");
                            return true;
                        }
                    } finally {
                        hit.recycle();
                    }
                }
            } finally {
                root.recycle();
            }
        }
        tapWithLabel(target.cx, target.cy, "聚焦输入框");
        sleepQuiet(120);
        return inputText(val);
    }

    /** 按 [ref] 编号滚动容器（优先 ACTION_SCROLL，失败回退滑动手势） */
    boolean scrollByRef(int ref, String direction) {
        RefTarget target;
        synchronized (refCache) {
            target = refCache.get(ref);
        }
        markAiAction(currentPackage());
        boolean backward = "up".equalsIgnoreCase(direction) || "backward".equalsIgnoreCase(direction) || "left".equalsIgnoreCase(direction);
        if (target != null) {
            AccessibilityNodeInfo root = findTargetRoot();
            if (root != null) {
                try {
                    AccessibilityNodeInfo hit = findNodeNearRef(root, target, 0);
                    if (hit != null) {
                        try {
                            AccessibilityNodeInfo cur = hit;
                            while (cur != null && !cur.isScrollable()) cur = cur.getParent();
                            if (cur != null) {
                                int act = backward ? AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD : AccessibilityNodeInfo.ACTION_SCROLL_FORWARD;
                                if (cur.performAction(act)) return true;
                            }
                        } finally {
                            hit.recycle();
                        }
                    }
                } finally {
                    root.recycle();
                }
            }
        }
        DisplayMetrics dm = getResources().getDisplayMetrics();
        int x = target != null ? target.cx : dm.widthPixels / 2;
        int y1 = backward ? Math.round(dm.heightPixels * 0.32f) : Math.round(dm.heightPixels * 0.72f);
        int y2 = backward ? Math.round(dm.heightPixels * 0.72f) : Math.round(dm.heightPixels * 0.32f);
        return swipe(x, y1, x, y2, 260);
    }

    /** 单次下发复合连招（最多 8 步，步间自动等待稳定并检测用户是否已切走让路） */
    JSONObject executeBatch(JSONArray steps) throws Exception {
        JSONArray results = new JSONArray();
        int total = Math.min(8, steps.length());
        int okCount = 0;
        for (int i = 0; i < total; i++) {
            if (!watchTargetEnabled && i > 0 && !expectedTargetPkg.isEmpty()) {
                // 用户中途切走应用触发了自动让路，立即中止后续连招
                results.put(new JSONObject().put("step", i + 1).put("ok", false).put("error", "用户已切换应用，连招自动让路中止"));
                break;
            }
            JSONObject st = steps.optJSONObject(i);
            if (st == null) continue;
            String act = st.optString("action", st.optString("op", "")).trim();
            boolean stepOk = false;
            switch (act) {
                case "click_ref": stepOk = clickByRef(st.optInt("ref", -1)); break;
                case "input_ref": stepOk = inputByRef(st.optInt("ref", -1), st.optString("text", "")); break;
                case "scroll_ref": stepOk = scrollByRef(st.optInt("ref", -1), st.optString("direction", "down")); break;
                case "click_text": stepOk = clickByText(st.optString("text", "")); break;
                case "tap": stepOk = tap((float) st.optDouble("x", 0), (float) st.optDouble("y", 0)); break;
                case "swipe": stepOk = swipe((float) st.optDouble("x1", 500), (float) st.optDouble("y1", 1200),
                        (float) st.optDouble("x2", 500), (float) st.optDouble("y2", 400), st.optInt("ms", 280)); break;
                case "input": stepOk = inputText(st.optString("text", "")); break;
                case "global": stepOk = performGlobal(st.optString("key", "back")); break;
                case "wait": sleepQuiet(Math.max(100, Math.min(4000, st.optInt("ms", 500)))); stepOk = true; break;
                default: stepOk = false; break;
            }
            results.put(new JSONObject().put("step", i + 1).put("action", act).put("ok", stepOk));
            if (!stepOk) break;
            okCount++;
            if (!"wait".equals(act) && i + 1 < total) {
                waitForStable(120, 480);
            }
        }
        waitForStable(120, 560);
        JSONObject out = new JSONObject();
        out.put("ok", okCount == total);
        out.put("executed", okCount);
        out.put("total", total);
        out.put("results", results);
        out.put("package", currentPackage());
        String hint = compactScreenHint();
        if (!hint.isEmpty()) out.put("screenHint", hint);
        return out;
    }

    boolean clickByText(String query) {
        markAiAction(currentPackage());
        AccessibilityNodeInfo root = findTargetRoot();
        if (root == null || query == null || query.trim().isEmpty()) return false;
        String q = query.trim();
        try {
            List<AccessibilityNodeInfo> found = root.findAccessibilityNodeInfosByText(q);
            if (found != null) {
                for (AccessibilityNodeInfo n : found) {
                    if (!n.isVisibleToUser()) continue;
                    Rect r = new Rect();
                    n.getBoundsInScreen(r);
                    AccessibilityNodeInfo target = n;
                    while (target != null && !target.isClickable()) {
                        target = target.getParent();
                    }
                    if (target != null && target.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                        int step = PolarisScreenRecordService.recordTimelineEvent(
                                this, "tap", "点击「" + q + "」", null, currentPackage(),
                                r.width() > 0 ? r.centerX() : null, r.height() > 0 ? r.centerY() : null, null, null);
                        if (r.width() > 0 && r.height() > 0) {
                            PolarisShowcaseOverlay.emitTap(this, r.centerX(), r.centerY(), "👆 点击「" + q + "」", step);
                        } else {
                            PolarisShowcaseOverlay.updateCaption(this, "👆 点击「" + q + "」");
                        }
                        return true;
                    }
                    if (r.width() > 0 && r.height() > 0 && tapWithLabel(r.centerX(), r.centerY(), "点击「" + q + "」")) {
                        return true;
                    }
                }
            }
            return false;
        } finally {
            root.recycle();
        }
    }

    boolean tap(float x, float y) {
        markAiAction(currentPackage());
        return tapWithLabel(x, y, "点击 (" + Math.round(x) + "," + Math.round(y) + ")");
    }

    private boolean tapWithLabel(float x, float y, String label) {
        int step = PolarisScreenRecordService.recordTimelineEvent(
                this, "tap", label, null, currentPackage(), Math.round(x), Math.round(y), null, null);
        PolarisShowcaseOverlay.emitTap(this, x, y, "👆 " + label, step);
        Path p = new Path();
        p.moveTo(x, y);
        GestureDescription gd = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, 60))
                .build();
        return dispatchSync(gd);
    }

    boolean swipe(float x1, float y1, float x2, float y2, int durationMs) {
        markAiAction(currentPackage());
        int dur = Math.max(80, Math.min(2500, durationMs));
        String dir = Math.abs(y2 - y1) >= Math.abs(x2 - x1)
                ? (y2 < y1 ? "向上滑动" : "向下滑动")
                : (x2 < x1 ? "向左滑动" : "向右滑动");
        int step = PolarisScreenRecordService.recordTimelineEvent(
                this, "swipe", dir, null, currentPackage(),
                Math.round(x1), Math.round(y1), Math.round(x2), Math.round(y2));
        PolarisShowcaseOverlay.emitSwipe(this, x1, y1, x2, y2, dur, "↕ " + dir, step);
        Path p = new Path();
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
        GestureDescription gd = new GestureDescription.Builder()
                .addStroke(new GestureDescription.StrokeDescription(p, 0, dur))
                .build();
        return dispatchSync(gd);
    }

    private boolean dispatchSync(GestureDescription gd) {
        // 手势瞬间隐藏并透传自家浮窗，确保不会误点到浮窗自身
        PolarisOverlayService.setGestureHidden(true);
        sleepQuiet(45);
        try {
            CountDownLatch latch = new CountDownLatch(1);
            AtomicBoolean ok = new AtomicBoolean(false);
            boolean sent = dispatchGesture(gd, new GestureResultCallback() {
                @Override
                public void onCompleted(GestureDescription gestureDescription) {
                    ok.set(true);
                    latch.countDown();
                }

                @Override
                public void onCancelled(GestureDescription gestureDescription) {
                    ok.set(false);
                    latch.countDown();
                }
            }, null);
            if (!sent) return false;
            try {
                latch.await(3, TimeUnit.SECONDS);
            } catch (InterruptedException ignored) {
            }
            return ok.get();
        } finally {
            PolarisOverlayService.setGestureHidden(false);
        }
    }

    boolean inputText(String text) {
        markAiAction(currentPackage());
        AccessibilityNodeInfo root = findTargetRoot();
        if (root == null) return false;
        try {
            AccessibilityNodeInfo focus = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (focus == null) focus = findFirstEditable(root, 0);
            if (focus == null) return false;
            Bundle b = new Bundle();
            String val = text == null ? "" : text;
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, val);
            boolean ok = focus.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
            if (ok) {
                String preview = val.length() > 18 ? val.substring(0, 18) + "…" : val;
                PolarisScreenRecordService.recordTimelineEvent(
                        this, "input", "输入「" + preview + "」", null, currentPackage(), null, null, null, null);
                PolarisShowcaseOverlay.updateCaption(this, "⌨ 输入「" + preview + "」");
            }
            return ok;
        } finally {
            root.recycle();
        }
    }

    private AccessibilityNodeInfo findFirstEditable(AccessibilityNodeInfo node, int depth) {
        if (node == null || depth > 12) return null;
        if (node.isEditable() && node.isVisibleToUser()) return node;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            AccessibilityNodeInfo found = findFirstEditable(c, depth + 1);
            if (found != null) return found;
        }
        return null;
    }

    boolean performGlobal(String name) {
        String key = name == null ? "" : name.toLowerCase();
        boolean ok;
        String label;
        switch (key) {
            case "back": ok = performGlobalAction(GLOBAL_ACTION_BACK); label = "返回上一页"; break;
            case "home": ok = performGlobalAction(GLOBAL_ACTION_HOME); label = "回到桌面"; break;
            case "recents": ok = performGlobalAction(GLOBAL_ACTION_RECENTS); label = "切换多任务"; break;
            case "notifications": ok = performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS); label = "展开通知栏"; break;
            case "quick_settings": ok = performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS); label = "快捷设置"; break;
            default: return false;
        }
        if (ok) {
            PolarisScreenRecordService.recordTimelineEvent(
                    this, "global", label, null, currentPackage(), null, null, null, null);
            PolarisShowcaseOverlay.updateCaption(this, "⚡ " + label);
        }
        return ok;
    }

    /**
     * Android 11+ 无障碍截屏（视觉兜底：供多模态模型直接看清小程序/图标按钮/验证码页面）。
     * 自动缩放至 maxEdge 并 JPEG 压缩以控制 token 与传输体积。
     */
    JSONObject captureScreenshot(int maxEdge, int quality) throws Exception {
        if (Build.VERSION.SDK_INT < 30) {
            throw new IllegalStateException("无障碍截屏需要 Android 11（API 30）及以上系统");
        }
        int clampedEdge = Math.max(320, Math.min(1280, maxEdge));
        int clampedQuality = Math.max(35, Math.min(92, quality));

        PolarisOverlayService.setGestureHidden(true);
        PolarisShowcaseOverlay.setCaptureHidden(true);
        sleepQuiet(60);
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<JSONObject> resultRef = new AtomicReference<>(null);
        AtomicReference<String> errorRef = new AtomicReference<>(null);

        try {
            takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
                @Override
                public void onSuccess(ScreenshotResult res) {
                    HardwareBuffer buf = null;
                    Bitmap hw = null;
                    Bitmap sw = null;
                    Bitmap scaled = null;
                    try {
                        buf = res.getHardwareBuffer();
                        hw = Bitmap.wrapHardwareBuffer(buf, res.getColorSpace());
                        if (hw == null) {
                            errorRef.set("截屏缓冲为空");
                            return;
                        }
                        sw = hw.copy(Bitmap.Config.ARGB_8888, false);
                        if (sw == null) {
                            errorRef.set("截屏转软件位图失败");
                            return;
                        }
                        int origW = sw.getWidth();
                        int origH = sw.getHeight();
                        int outW = origW;
                        int outH = origH;
                        int longest = Math.max(origW, origH);
                        Bitmap encodeBmp = sw;
                        if (longest > clampedEdge) {
                            float ratio = (float) clampedEdge / (float) longest;
                            outW = Math.max(1, Math.round(origW * ratio));
                            outH = Math.max(1, Math.round(origH * ratio));
                            scaled = Bitmap.createScaledBitmap(sw, outW, outH, true);
                            encodeBmp = scaled;
                        }
                        ByteArrayOutputStream baos = new ByteArrayOutputStream();
                        encodeBmp.compress(Bitmap.CompressFormat.JPEG, clampedQuality, baos);
                        String b64 = Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
                        JSONObject j = new JSONObject();
                        j.put("data", b64);
                        j.put("dataUrl", "data:image/jpeg;base64," + b64);
                        j.put("mime", "image/jpeg");
                        j.put("width", outW);
                        j.put("height", outH);
                        j.put("screenW", origW);
                        j.put("screenH", origH);
                        j.put("package", currentPackage());
                        resultRef.set(j);
                    } catch (Exception e) {
                        errorRef.set("截屏处理失败：" + e.getMessage());
                    } finally {
                        if (scaled != null && !scaled.isRecycled()) scaled.recycle();
                        if (sw != null && !sw.isRecycled()) sw.recycle();
                        if (hw != null && !hw.isRecycled()) hw.recycle();
                        if (buf != null) buf.close();
                        latch.countDown();
                    }
                }

                @Override
                public void onFailure(int errorCode) {
                    errorRef.set("系统无障碍截屏失败（code=" + errorCode + "，请确认系统设置已重新授权无障碍权限）");
                    latch.countDown();
                }
            });
            if (!latch.await(5, TimeUnit.SECONDS)) {
                throw new IllegalStateException("无障碍截屏超时（5s）");
            }
        } finally {
            PolarisShowcaseOverlay.setCaptureHidden(false);
            PolarisOverlayService.setGestureHidden(false);
        }

        if (errorRef.get() != null) {
            throw new IllegalStateException(errorRef.get());
        }
        JSONObject out = resultRef.get();
        if (out == null) throw new IllegalStateException("截屏未返回图像");
        return out;
    }
}
