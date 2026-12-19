package com.polarislite.app;

import android.accessibilityservice.AccessibilityService;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.atomic.AtomicReference;

/**
 * 无障碍读屏服务（0.4.4 一期 MVP）。
 *
 * 架构说明（2026-12-06 规划）：本服务是【系统级】组件，与 WebView 壳架构无关——
 * 注册在 Manifest、由系统绑定，用户在设置里开一次授权后长期有效。
 * 用途：AI 读手机上任何应用的界面元素树（首验场景=系统时钟的闹钟列表）。
 *
 * 工作方式：
 * 1) 系统把 TYPE_WINDOW_STATE_CHANGED / TYPE_WINDOW_CONTENT_CHANGED 事件推给服务；
 *    服务只缓存「根节点快照」（浅拷贝引用），不解析——节流在 dump 时做。
 * 2) AI 调 PolarisNative dispatch("screen.read") 时，PolarisNative 找本服务单例，
 *    遍历当前活动窗口的元素树，序列化成 JSON（限深 25 / 限节点 1200，防爆量）。
 * 3) 服务进程被杀时静态单例置空，JS 侧拿到 no-service 提示（=未开授权或被系统回收）。
 *
 * 安全边界：只读不点（一期不注册 performGesture / 不做模拟点击）；事件不外传，
 * 仅响应本 App 内部 dispatch 拉取快照。
 */
public class PolarisAccessService extends AccessibilityService {

    /** 静态单例：服务存活时非空。PolarisNative 经此取 dump。 */
    private static final AtomicReference<PolarisAccessService> INSTANCE = new AtomicReference<>(null);

    /** 最近一次窗口变化事件的时间戳（服务内部诊断用） */
    private volatile long lastEventAt = 0L;

    public static PolarisAccessService getInstance() {
        return INSTANCE.get();
    }

    /** 服务是否已获授权且存活（JS 侧提示用） */
    public static boolean isAlive() {
        return INSTANCE.get() != null;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        INSTANCE.set(this);
        lastEventAt = System.currentTimeMillis();
    }

    @Override
    public void onDestroy() {
        INSTANCE.compareAndSet(this, null);
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // 只记时间戳 + 触发懒抓根节点；不在这里解析（事件量可能很大）
        lastEventAt = event.getEventTime() > 0 ? event.getEventTime() : System.currentTimeMillis();
        int t = event.getEventType();
        if (t == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                || t == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) {
            // 窗口切换：主动缓存一次根节点（getCurrentRootInActiveWindow 在事件后短暂为 null 的情况
            // 常见于过渡动画，这里多试一次即可，不做重试循环）
            cacheRoot();
        }
    }

    @Override
    public void onInterrupt() {
        // 无障碍服务被系统打断（如被关闭）：清单例
    }

    // ------------------------------------------------------------------
    // 根节点缓存
    // ------------------------------------------------------------------

    private final Object rootLock = new Object();
    private AccessibilityNodeInfo cachedRoot = null;

    private void cacheRoot() {
        try {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root != null) {
                synchronized (rootLock) {
                    this.cachedRoot = root;
                }
            }
        } catch (Exception ignored) {
            // 过渡期 getWindowId 可能失效，忽略即可（下次事件再抓）
        }
    }

    /**
     * dump 当前活动窗口的元素树摘要（供 PolarisNative 调用，已在后台线程）。
     * 返回 JSON：{ ok, data:{ at, packageName, className, maxDepth, nodeCount, nodes:[...] } }
     */
    public JSONObject dumpScreen(int maxNodes) {
        AccessibilityNodeInfo root;
        synchronized (rootLock) {
            root = cachedRoot != null ? AccessibilityNodeInfo.obtain(cachedRoot) : null;
        }
        // 缓存没有就现场抓一次（服务刚连上还没事件时）
        if (root == null) {
            root = getRootInActiveWindow();
        }
        if (root == null) {
            JSONObject out = new JSONObject();
            try {
                out.put("ok", false);
                out.put("code", "empty-window");
                out.put("error", "当前无活动窗口可读（可能在锁屏/过渡动画，稍后再试）");
            } catch (Exception ignored) { }
            return out;
        }
        try {
            long t0 = System.currentTimeMillis();
            JSONArray nodes = new JSONArray();
            int[] count = new int[]{0};
            int limit = maxNodes > 0 ? Math.min(maxNodes, 4000) : 1200;
            walk(root, 0, 25, limit, nodes, count);
            JSONObject data = new JSONObject();
            data.put("at", lastEventAt > 0 ? lastEventAt : System.currentTimeMillis());
            data.put("dumpMs", System.currentTimeMillis() - t0);
            data.put("packageName", root.getPackageName() == null ? null : root.getPackageName().toString());
            data.put("className", root.getClassName() == null ? null : root.getClassName().toString());
            data.put("nodeCount", count[0]);
            data.put("truncated", count[0] >= limit);
            data.put("nodes", nodes);
            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("data", data);
            return out;
        } catch (Exception e) {
            JSONObject out = new JSONObject();
            try {
                out.put("ok", false);
                out.put("code", "api-error");
                out.put("error", "dump 失败：" + e);
            } catch (Exception ignored) { }
            return out;
        } finally {
            try { root.recycle(); } catch (Exception ignored) { }
        }
    }

    /** 深度优先遍历元素树，收集可读元素（有文本/描述/可点击的才收，纯布局节点跳过但继续下钻） */
    private void walk(AccessibilityNodeInfo node, int depth, int maxDepth, int limit, JSONArray out, int[] count) {
        if (node == null || depth > maxDepth || count[0] >= limit) return;
        CharSequence text = node.getText();
        CharSequence desc = node.getContentDescription();
        boolean clickable = node.isClickable();
        // 只收有信息量的节点（纯容器跳过，但子节点继续走）
        boolean informative = (text != null && text.length() > 0) || (desc != null && desc.length() > 0);
        if (informative || clickable) {
            JSONObject o = new JSONObject();
            try {
                o.put("d", depth);
                if (text != null && text.length() > 0) o.put("text", text.toString());
                if (desc != null && desc.length() > 0) o.put("desc", desc.toString());
                if (clickable) o.put("clickable", true);
                CharSequence cid = node.getViewIdResourceName();
                if (cid != null) o.put("id", cid.toString());
                CharSequence cls = node.getClassName();
                if (cls != null) o.put("cls", shortClass(cls.toString()));
                android.graphics.Rect r = new android.graphics.Rect();
                node.getBoundsInScreen(r);
                o.put("rect", r.flattenToString());
            } catch (Exception ignored) { }
            out.put(o);
            count[0]++;
        }
        for (int i = 0; i < node.getChildCount() && count[0] < limit; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            try {
                walk(child, depth + 1, maxDepth, limit, out, count);
            } finally {
                try { child.recycle(); } catch (Exception ignored) { }
            }
        }
    }

    /** 类名去包前缀（android.widget.TextView → TextView），省流量 */
    private static String shortClass(String cls) {
        if (cls == null) return null;
        int dot = cls.lastIndexOf('.');
        return dot >= 0 && dot < cls.length() - 1 ? cls.substring(dot + 1) : cls;
    }
}
