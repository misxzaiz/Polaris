package phone.polaris.app;

import android.content.Context;
import android.os.Build;
import android.os.SystemClock;
import android.system.ErrnoException;
import android.system.Os;
import android.system.OsConstants;
import android.system.StructStat;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * 终端引擎：本机 bash 能力的唯一所有者（规格见 docs/terminal-bash-capability-spec.md）。
 *
 * - 工具箱：首次使用时把安装包里 assets/toolbox/&lt;abi&gt;.zip 解到 files/usr，得到 bash、coreutils、git、tmux、proot 等；
 * - 会话：AI 用管道会话（一条命令一帧哨兵，输出进按序号递增的环形缓冲），
 *   用户用 tmux 会话（真 TTY，屏幕快照经 capture-pane 取回）；
 * - 后台任务：命令脱离会话落盘运行，日志按偏移量增量读取；
 * - 发行版：下载固定版本的 Alpine / Ubuntu rootfs，经 proot 进入，得到 apt / apk 全量软件源。
 *
 * 安装包里没有当前 CPU 架构的工具箱，或系统不允许执行数据目录里的程序（targetSdk ≥ 29）时，
 * 会话降级成系统自带的 /system/bin/sh，协议不变。只有完整版安装包会装配它（见 NativeActions）。
 */
final class TermEngine {
    private static final String TAG = "PolarisTerm";

    static final List<String> ACTIONS = Collections.unmodifiableList(Arrays.asList(
            "term.status", "term.bootstrap",
            "term.session.open", "term.session.list", "term.session.read", "term.session.write", "term.session.close",
            "term.run.start", "term.run.poll", "term.run.cancel",
            "term.job.start", "term.job.list", "term.job.output", "term.job.stop",
            "term.pty.read", "term.pty.write", "term.pty.key", "term.pty.resize",
            "term.fs.list", "term.fs.read", "term.fs.write", "term.fs.stat",
            "term.env.install", "term.env.progress", "term.env.remove"));

    /** 工具箱修订号：与 toolbox.lock.json 的 lockedAt 一致，变了就重新解压 */
    static final String TOOLBOX_REVISION = "2026-12-26";
    /** 工具箱前缀。源包里写死的路径在构建时已被改写成它，这里改了就得重新构建工具箱 */
    private static final String PREFIX_PATH = "/data/data/phone.polaris.app/files/usr";
    private static final String SYSTEM_SH = "/system/bin/sh";
    private static final int MAX_SESSIONS = 12;
    private static final long RUN_MAX_TIMEOUT_MS = 15 * 60_000L;
    private static final long POLL_MAX_WAIT_MS = 25_000L;
    private static final int RUN_READ_MAX_CHARS = 32_000;
    private static final int JOB_READ_MAX_CHARS = 24_000;
    private static final int FS_READ_MAX_BYTES = 256 * 1024;
    private static final int SESSION_BUFFER_CHARS = 512 * 1024;
    private static final Set<String> PTY_KEYS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
            "Escape", "Esc", "Enter", "Return", "Tab", "BTab", "BSpace", "BS", "DC", "Home", "End", "PgUp", "PgDn",
            "Up", "Down", "Left", "Right", "Space", "IC",
            "C-a", "C-b", "C-c", "C-d", "C-e", "C-f", "C-h", "C-k", "C-l", "C-n", "C-p", "C-q", "C-r", "C-s", "C-t",
            "C-u", "C-v", "C-w", "C-x", "C-y", "C-z", "C-\\", "C-_", "M-b", "M-f", "M-d", "M-BSpace",
            "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12")));

    /** 环境没准备好（工具箱还在解压、缺工具箱、缺发行版） */
    static final class NotReadyException extends Exception {
        NotReadyException(String message) {
            super(message);
        }
    }

    /** 一次前台运行：从写入哨兵帧到读回哨兵 */
    private static final class Run {
        final String id;
        final long startedAt;
        final long timeoutMs;
        final File stdinFile;
        volatile boolean done;
        volatile int exitCode = -1;
        volatile boolean cancelled;
        volatile boolean timedOut;
        volatile boolean sessionDead;
        /** 这次运行结束时的输出序号：之后的输出属于下一次运行 */
        volatile long endSeq = -1;
        ScheduledFuture<?> watchdog;

        Run(String id, long timeoutMs, File stdinFile) {
            this.id = id;
            this.startedAt = System.currentTimeMillis();
            this.timeoutMs = timeoutMs;
            this.stdinFile = stdinFile;
        }
    }

    /** 会话：AI 的管道会话，或用户的终端会话 */
    private static final class Session {
        final String id;
        final String kind;
        final String mode;
        final String distro;
        final long createdAt = System.currentTimeMillis();
        final TermBuffer buf = new TermBuffer(SESSION_BUFFER_CHARS);
        final Object runLock = new Object();
        volatile boolean alive = true;
        volatile String cwd = "";
        Process proc;
        OutputStream stdin;
        volatile int pid = -1;
        File pidFile;
        /** 当前在跑的运行（受 runLock 保护） */
        Run active;
        /** 最近一次结束的运行，供收尾的那次轮询取结果 */
        Run lastRun;
        // tmux 会话
        String tmuxName;
        volatile int cols = 80;
        volatile int rows = 24;
        String lastPtyKey = "";
        volatile int ptyRev = 0;

        Session(String id, String kind, String mode, String distro) {
            this.id = id;
            this.kind = kind;
            this.mode = mode;
            this.distro = distro;
        }
    }

    /** 后台任务：命令脱离会话运行，日志与退出码落盘，原生进程还在时页面刷新也还能查 */
    private static final class Job {
        final String id;
        final String command;
        final String cwd;
        final String distro;
        final long startedAt;
        final File dir;
        volatile long endedAt;
        volatile int pid = -1;
        volatile boolean stopping;

        Job(String id, String command, String cwd, String distro, File dir, long startedAt) {
            this.id = id;
            this.command = command;
            this.cwd = cwd;
            this.distro = distro;
            this.dir = dir;
            this.startedAt = startedAt;
        }

        File logFile() {
            return new File(dir, "log");
        }

        File rcFile() {
            return new File(dir, "rc");
        }

        File pidFile() {
            return new File(dir, "pid");
        }
    }

    private static final class Distro {
        final String id;
        final String title;
        final String version;
        final String approx;

        Distro(String id, String title, String version, String approx) {
            this.id = id;
            this.title = title;
            this.version = version;
            this.approx = approx;
        }
    }

    /** 可安装的发行版。版本固定，下载后校验 SHA256 */
    private static final Map<String, Distro> DISTROS = new LinkedHashMap<>();

    static {
        DISTROS.put("alpine", new Distro("alpine", "Alpine Linux", "3.25.1", "约 3 MB"));
        DISTROS.put("ubuntu", new Distro("ubuntu", "Ubuntu", "24.04.5", "约 30 MB"));
    }

    private static final class Capture {
        final int exit;
        final String out;

        Capture(int exit, String out) {
            this.exit = exit;
            this.out = out;
        }
    }

    private static final class ReadText {
        final String text;
        final long next;

        ReadText(String text, long next) {
            this.text = text;
            this.next = next;
        }
    }

    private interface Progress {
        void on(long received, long total);
    }

    private final Context context;
    private final String abi;
    private final File prefix;
    private final File home;
    private final String homePath;
    private final File state;
    private final File jobsDir;
    private final File runDir;
    private final File distroDir;
    private final File dlDir;
    private final File tmpDir;
    private final File tmuxConf;
    private final File tmuxSocket;
    private final ExecutorService io = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "polaris-term");
        t.setDaemon(true);
        return t;
    });
    private final ScheduledExecutorService timers = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "polaris-term-timer");
        t.setDaemon(true);
        return t;
    });
    private final Object bootLock = new Object();
    /** needed | running | ready | missing | failed */
    private volatile String bootstrap = "needed";
    private volatile String bootstrapError = "";
    /** 安装包里有没有当前架构的工具箱；null = 还没看过 */
    private volatile Boolean assetPresent;
    /** 能不能执行数据目录里的程序（targetSdk ≥ 29 时系统会拒绝）；null = 还没探测 */
    private volatile Boolean execFromData;
    private volatile boolean readyCached;
    private final Map<String, Session> sessions = new ConcurrentHashMap<>();
    private final Map<String, Job> jobs = new ConcurrentHashMap<>();
    private final AtomicInteger seq = new AtomicInteger();
    private final Object envLock = new Object();
    /** 发行版安装进度；null = 没有在安装 */
    private volatile JSONObject envProgress;
    private volatile String installing;
    private volatile String lastEnvError = "";

    TermEngine(Context ctx) {
        context = ctx.getApplicationContext();
        String[] abis = Build.SUPPORTED_ABIS;
        abi = abis != null && abis.length > 0 ? abis[0] : "";
        File files = context.getFilesDir();
        // 前缀必须和构建脚本改写出来的路径完全一致，否则工具箱里的脚本与配置找不到自己
        prefix = new File(PREFIX_PATH);
        home = new File(files, "home");
        homePath = canonical(home).getPath();
        state = new File(files, "term");
        jobsDir = new File(home, ".polaris/jobs");
        runDir = new File(home, ".polaris/run");
        distroDir = new File(state, "distro");
        dlDir = new File(state, "dl");
        tmpDir = new File(context.getCacheDir(), "term");
        tmuxConf = new File(state, "tmux.conf");
        tmuxSocket = new File(state, "tmux.sock");
        for (File d : new File[]{prefix, home, state, jobsDir, runDir, distroDir, dlDir, tmpDir}) d.mkdirs();
        bootstrap = isToolboxRevisionCurrent() ? "ready" : "needed";
    }

    void destroy() {
        io.shutdownNow();
        timers.shutdownNow();
    }

    // ------------------------------------------------------------ 入口

    boolean handle(String action, JSONObject args, NativeActions.Callback cb) {
        if (!action.startsWith("term.")) return false;
        final String name = action.substring("term.".length());
        final JSONObject a = args == null ? new JSONObject() : args;
        io.execute(() -> {
            try {
                cb.ok(dispatch(name, a));
            } catch (NotReadyException e) {
                cb.fail(NativeActions.UNAVAILABLE, e.getMessage());
            } catch (IllegalArgumentException e) {
                cb.fail(NativeActions.BAD_REQUEST, e.getMessage());
            } catch (Exception e) {
                Log.w(TAG, "term." + name + " 失败", e);
                cb.fail(NativeActions.FAILED, "终端操作失败：" + e.getMessage());
            }
        });
        return true;
    }

    private JSONObject dispatch(String name, JSONObject a) throws Exception {
        switch (name) {
            case "status":
                return statusJson();
            case "bootstrap":
                startBootstrap();
                return statusJson();
            case "session.open":
                return openSession(a);
            case "session.list":
                return obj("ok", true, "sessions", sessionsJson());
            case "session.read":
                return sessionRead(a);
            case "session.write":
                sessionWrite(a);
                return obj("ok", true);
            case "session.close":
                closeSession(a);
                return obj("ok", true);
            case "run.start":
                return startRun(a);
            case "run.poll":
                return pollRun(a);
            case "run.cancel":
                return cancelRun(a);
            case "job.start":
                return startJob(a);
            case "job.list":
                return obj("ok", true, "jobs", jobsJson());
            case "job.output":
                return jobOutput(a);
            case "job.stop":
                return stopJob(a);
            case "pty.read":
                return ptyRead(a);
            case "pty.write":
                ptyWrite(a);
                return obj("ok", true);
            case "pty.key":
                ptyKey(a);
                return obj("ok", true);
            case "pty.resize":
                ptyResize(a);
                return obj("ok", true);
            case "fs.list":
                return fsList(a);
            case "fs.read":
                return fsRead(a);
            case "fs.write":
                return fsWrite(a);
            case "fs.stat":
                return fsStat(a);
            case "env.install":
                return envInstall(a);
            case "env.progress":
                return envStatusJson();
            case "env.remove":
                return envRemove(a);
            default:
                throw new IllegalArgumentException("未知的终端动作：" + name);
        }
    }

    // ------------------------------------------------------------ 状态

    private JSONObject statusJson() {
        boolean usable = usable();
        JSONArray installed = new JSONArray();
        for (String id : DISTROS.keySet()) if (isInstalled(id)) installed.put(id);
        return obj(
                "abi", abi,
                "backend", usable ? "toolbox" : "degraded",
                "bootstrap", bootstrap,
                "bootstrapError", bootstrapError,
                "execFromData", execFromData == null ? JSONObject.NULL : execFromData,
                "toolbox", obj(
                        "revision", TOOLBOX_REVISION,
                        "prefix", prefix.getPath(),
                        "tmux", usable && new File(prefix, "bin/tmux").isFile(),
                        "proot", usable && new File(prefix, "bin/proot").isFile()),
                "home", home.getPath(),
                "shell", usable ? new File(prefix, "bin/bash").getPath() : SYSTEM_SH,
                "maxSessions", MAX_SESSIONS,
                "distro", obj(
                        "installed", installed,
                        "installing", installing == null ? JSONObject.NULL : envProgress,
                        "lastError", lastEnvError,
                        "catalog", catalogJson()),
                "sessions", sessionsJson(),
                "jobs", jobsJson());
    }

    private JSONArray catalogJson() {
        JSONArray list = new JSONArray();
        for (Distro d : DISTROS.values()) {
            list.put(obj("id", d.id, "title", d.title, "version", d.version, "approx", d.approx, "installed", isInstalled(d.id)));
        }
        return list;
    }

    private JSONArray sessionsJson() {
        JSONArray arr = new JSONArray();
        for (Session s : sessions.values()) arr.put(describeSession(s));
        return arr;
    }

    private JSONObject describeSession(Session s) {
        Run active;
        synchronized (s.runLock) {
            active = s.active;
        }
        return obj(
                "sessionId", s.id,
                "kind", s.kind,
                "mode", s.mode,
                "distro", s.distro,
                "alive", s.alive,
                "cwd", s.cwd,
                "busy", active != null,
                "runningRunId", active == null ? JSONObject.NULL : active.id,
                "createdAt", s.createdAt,
                "cols", s.cols,
                "rows", s.rows);
    }

    /** 工具箱已经解好且修订号一致（只看文件，不解压） */
    private boolean isToolboxRevisionCurrent() {
        File rev = new File(prefix, ".rev");
        if (!rev.isFile() || !new File(prefix, "bin/busybox").isFile()) return false;
        String text = readFile(rev, 64);
        return TOOLBOX_REVISION.equals(text.trim());
    }

    private boolean isToolboxReady() {
        if (readyCached) return true;
        boolean ok = isToolboxRevisionCurrent();
        if (ok) readyCached = true;
        return ok;
    }

    /** 工具箱就绪，且系统允许执行它 */
    private boolean usable() {
        if (!isToolboxReady()) return false;
        if (execFromData == null) probeExec();
        return Boolean.TRUE.equals(execFromData);
    }

    /** 会话类操作可以开始前的检查：工具箱要么就绪，要么明确没有（降级），不能还在准备中 */
    private void requireUsable() throws NotReadyException {
        if (isToolboxReady()) return;
        startBootstrap();
        if ("running".equals(bootstrap)) throw new NotReadyException("工具箱正在准备，请稍后再试");
        // missing / failed：降级成系统 shell，照常可用
    }

    /** 需要完整工具箱的操作（发行版）：降级状态下做不了 */
    private void requireToolbox() throws NotReadyException {
        requireUsable();
        if (!usable()) {
            String reason = "missing".equals(bootstrap)
                    ? "这个安装包没有当前 CPU 架构的工具箱"
                    : "failed".equals(bootstrap) && !bootstrapError.isEmpty() ? "工具箱没能准备好：" + bootstrapError
                    : "当前系统不允许运行内置工具箱";
            throw new NotReadyException("完整 Linux 环境需要内置工具箱，而" + reason);
        }
    }

    // ------------------------------------------------------------ 工具箱解压

    private String assetName() {
        return "toolbox/" + abi + ".zip";
    }

    private boolean assetPresent() {
        Boolean cached = assetPresent;
        if (cached != null) return cached;
        boolean present;
        try (InputStream ignored = context.getAssets().open(assetName())) {
            present = true;
        } catch (IOException e) {
            present = false;
        }
        assetPresent = present;
        return present;
    }

    /** 开始解压工具箱（幂等）。解压在后台线程，调用方靠 term.status 轮询到 ready */
    private void startBootstrap() {
        synchronized (bootLock) {
            if ("running".equals(bootstrap)) return;
            if (isToolboxReady()) {
                bootstrap = "ready";
                return;
            }
            if (!assetPresent()) {
                bootstrap = "missing";
                return;
            }
            bootstrap = "running";
            bootstrapError = "";
        }
        io.execute(() -> {
            try {
                extractToolbox();
                synchronized (bootLock) {
                    bootstrap = "ready";
                    bootstrapError = "";
                }
                readyCached = true;
                execFromData = null;
                probeExec();
            } catch (Throwable t) {
                Log.w(TAG, "工具箱解压失败", t);
                synchronized (bootLock) {
                    bootstrap = "failed";
                    bootstrapError = String.valueOf(t.getMessage());
                }
            }
        });
    }

    private void extractToolbox() throws Exception {
        byte[] buf = new byte[64 * 1024];
        JSONObject manifest = null;
        try (ZipInputStream zip = new ZipInputStream(context.getAssets().open(assetName()))) {
            ZipEntry e;
            while ((e = zip.getNextEntry()) != null) {
                if ("manifest.json".equals(e.getName())) {
                    manifest = new JSONObject(readUtf8(zip, 4 * 1024 * 1024));
                    break;
                }
            }
        }
        if (manifest == null) throw new IOException("工具箱包里没有 manifest.json");

        try (ZipInputStream zip = new ZipInputStream(context.getAssets().open(assetName()))) {
            ZipEntry e;
            while ((e = zip.getNextEntry()) != null) {
                String name = e.getName();
                if (e.isDirectory() || !name.startsWith("files/") || name.length() <= "files/".length()) continue;
                File target = safeChild(prefix, name.substring("files/".length()));
                if (target == null) continue;
                File parent = target.getParentFile();
                if (parent != null) parent.mkdirs();
                // 旧版本可能在这里留了符号链接，先删掉再写，避免写到链接指向的位置
                if (isSymlink(target)) target.delete();
                try (OutputStream out = new FileOutputStream(target)) {
                    int n;
                    while ((n = zip.read(buf)) > 0) out.write(buf, 0, n);
                }
            }
        }

        // 文件全部落盘后再建符号链接，避免解压中途链接指向尚未写出的文件
        JSONArray links = manifest.optJSONArray("symlinks");
        if (links != null) {
            for (int i = 0; i < links.length(); i++) {
                JSONObject l = links.optJSONObject(i);
                if (l == null) continue;
                File link = safeChild(prefix, l.optString("name"));
                if (link == null) continue;
                File parent = link.getParentFile();
                if (parent != null) parent.mkdirs();
                if (isSymlink(link)) link.delete();
                try {
                    Os.symlink(l.optString("target"), link.getPath());
                } catch (ErrnoException ex) {
                    if (ex.errno != OsConstants.EEXIST) {
                        throw new IOException("创建符号链接失败：" + link.getPath() + "：" + ex.getMessage());
                    }
                }
            }
        }
        JSONArray exec = manifest.optJSONArray("exec");
        if (exec != null) {
            for (int i = 0; i < exec.length(); i++) {
                File f = safeChild(prefix, exec.optString(i));
                // 第二个参数 false：同组与其他用户也置位，和源包的权限位保持一致
                if (f != null && f.isFile()) f.setExecutable(true, false);
            }
        }
        writeUtf8(new File(prefix, ".rev"), TOOLBOX_REVISION);
    }

    /** 探测能不能执行数据目录里的程序：targetSdk ≥ 29 时这里会被系统拒绝 */
    private synchronized void probeExec() {
        if (execFromData != null) return;
        try {
            // 库路径要一并带上：工具箱的二进制动态链接 usr/lib 里的库，没有它第一步就 link 失败。
            // 这里不能走 baseEnv()——它依赖 usable()，而 usable() 又依赖本探测的结果，会死锁在降级态
            Map<String, String> env = new HashMap<>(System.getenv());
            env.put("LD_LIBRARY_PATH", new File(prefix, "lib").getPath());
            env.put("PATH", new File(prefix, "bin").getPath() + ":" + System.getenv("PATH"));
            Capture c = runCapture(Arrays.asList(new File(prefix, "bin/busybox").getPath(), "true"), env, home, 8000);
            execFromData = c.exit == 0;
            if (!execFromData) Log.w(TAG, "工具箱程序无法执行，退出码 " + c.exit + "：" + c.out);
        } catch (Exception e) {
            execFromData = false;
            Log.w(TAG, "工具箱程序无法执行，终端降级为系统 shell", e);
        }
    }

    // ------------------------------------------------------------ 环境与启动命令

    /** 工具箱进程的环境：在应用自己的环境上覆盖路径等变量 */
    private Map<String, String> baseEnv() {
        Map<String, String> env = new HashMap<>(System.getenv());
        boolean ok = usable();
        String systemPath = System.getenv("PATH");
        env.put("HOME", home.getPath());
        env.put("PREFIX", prefix.getPath());
        env.put("PATH", (ok ? new File(prefix, "bin").getPath() + ":" : "") + (systemPath == null ? "/system/bin" : systemPath));
        env.put("TMPDIR", tmpDir.getPath());
        env.put("TERM", "xterm-256color");
        env.put("COLORTERM", "truecolor");
        env.put("LANG", "C.UTF-8");
        env.put("SHELL", ok ? new File(prefix, "bin/bash").getPath() : SYSTEM_SH);
        env.remove("LD_PRELOAD");
        if (ok) {
            env.put("LD_LIBRARY_PATH", new File(prefix, "lib").getPath());
            env.put("TERMINFO", new File(prefix, "share/terminfo").getPath());
            env.put("GIT_EXEC_PATH", new File(prefix, "libexec/git-core").getPath());
            env.put("GIT_TEMPLATE_DIR", new File(prefix, "share/git-core/templates").getPath());
            env.put("CURL_CA_BUNDLE", new File(prefix, "etc/tls/cert.pem").getPath());
            env.put("SSL_CERT_FILE", new File(prefix, "etc/tls/cert.pem").getPath());
            env.put("PROOT_TMP_DIR", new File(tmpDir, "proot").getPath());
            env.put("PROOT_LOADER", new File(prefix, "lib/proot/loader").getPath());
            env.put("PROOT_LOADER_32", new File(prefix, "lib/proot/loader-m32").getPath());
            env.put("PROOT_NO_SECCOMP", "1");
        }
        return env;
    }

    /** 会话 shell 的启动命令。distro 为空是工具箱（或降级后的系统 sh），否则经 proot 进入发行版 */
    private List<String> shellCommand(String distro, boolean interactive) {
        List<String> cmd = new ArrayList<>();
        if (distro != null && !distro.isEmpty()) {
            cmd.addAll(prootPrefix(distro));
            cmd.add("/bin/bash");
            if (!interactive) {
                cmd.add("--noprofile");
                cmd.add("--norc");
            }
            return cmd;
        }
        if (usable()) {
            cmd.add(new File(prefix, "bin/bash").getPath());
            // 两类会话都不读登录配置；AI 会话连 ~/.bashrc 也不读，输出保持干净
            cmd.add("--noprofile");
            if (!interactive) cmd.add("--norc");
        } else {
            cmd.add(SYSTEM_SH);
            if (interactive) cmd.add("-i");
        }
        return cmd;
    }

    /**
     * proot 进入发行版的启动前缀。发行版里用 env -i 起一个干净环境：
     * 宿主的 LD_LIBRARY_PATH、PATH 指向工具箱的 bionic 库，带进去会让 glibc 程序加载到错误的库。
     */
    private List<String> prootPrefix(String distro) {
        Distro d = DISTROS.get(distro);
        File rootfs = new File(distroDir, distro);
        List<String> a = new ArrayList<>();
        a.add(new File(prefix, "bin/proot").getPath());
        Collections.addAll(a, "--kill-on-exit", "-0");
        a.add("-r");
        a.add(rootfs.getPath());
        Collections.addAll(a, "-b", "/dev", "-b", "/proc", "-b", "/sys", "-b", "/system", "-b", "/storage");
        // 手机的家目录挂进发行版，AI 的文件两边都能看到
        a.add("-b");
        a.add(home.getPath() + ":/mnt/polaris");
        a.add("-w");
        a.add("/root");
        a.add("/usr/bin/env");
        a.add("-i");
        a.add("HOME=/root");
        a.add("TERM=xterm-256color");
        a.add("COLORTERM=truecolor");
        a.add("LANG=C.UTF-8");
        a.add("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
        a.add("PS1=" + (d == null ? distro : d.title) + " \\w \\$ ");
        return a;
    }

    /** 手机家目录里的路径在发行版里对应的路径 */
    private String guestPath(String distro, File host) {
        String p = host.getPath();
        if ((distro == null || distro.isEmpty()) || !p.startsWith(home.getPath())) return p;
        return "/mnt/polaris" + p.substring(home.getPath().length());
    }

    /** 会话所在环境的默认工作目录；null = 工具箱环境的家目录 */
    private static String defaultCwd(String distro) {
        return distro == null || distro.isEmpty() ? null : "/root";
    }

    // ------------------------------------------------------------ 会话

    private JSONObject openSession(JSONObject a) throws Exception {
        requireUsable();
        String kind = "ai".equals(a.optString("kind")) ? "ai" : "user";
        String distro = a.optString("distro", "");
        if (!distro.isEmpty()) {
            requireToolbox();
            if (!isInstalled(distro)) throw new NotReadyException("发行版「" + distro + "」还没有安装");
        }
        boolean tmux = usable() && new File(prefix, "bin/tmux").isFile();
        String mode = a.optString("mode", "");
        if (!"pty".equals(mode) && !"pipe".equals(mode)) mode = "user".equals(kind) && tmux ? "pty" : "pipe";
        if ("pty".equals(mode) && !tmux) mode = "pipe";
        synchronized (sessions) {
            if (sessions.size() >= MAX_SESSIONS) throw new IllegalArgumentException("打开的会话太多了（最多 " + MAX_SESSIONS + " 个），先关掉几个");
        }
        int n = seq.incrementAndGet();
        Session s = new Session("t" + n, kind, mode, distro);
        s.cols = (int) clamp(a.optLong("cols", 80), 20, 500);
        s.rows = (int) clamp(a.optLong("rows", 24), 5, 300);
        String def = defaultCwd(distro);
        s.cwd = def == null ? home.getPath() : def;
        String cwdArg = a.optString("cwd", "");
        if (!cwdArg.isEmpty() && distro.isEmpty()) {
            File c = "~".equals(cwdArg) ? home : resolveHome(cwdArg);
            if (c != null && c.isDirectory()) s.cwd = c.getPath();
        }
        if ("pty".equals(mode)) {
            s.tmuxName = ("ai".equals(kind) ? "a-" : "u-") + n;
            startPty(s);
        } else {
            startPipe(s, "user".equals(kind));
        }
        sessions.put(s.id, s);
        return obj("ok", true, "session", describeSession(s), "sessionId", s.id, "mode", s.mode, "cwd", s.cwd);
    }

    private Session session(String id) {
        Session s = sessions.get(id);
        if (s == null) throw new IllegalArgumentException("会话不存在或已关闭：" + id);
        return s;
    }

    /** 读会话缓冲里 since 之后的全部输出，不区分属于哪次运行；面板显示 AI 会话用 */
    private JSONObject sessionRead(JSONObject a) {
        Session s = session(need(a, "sessionId", "会话"));
        long since = Math.max(0, a.optLong("since", 0));
        int maxChars = (int) clamp(a.optLong("maxChars", RUN_READ_MAX_CHARS), 256, RUN_READ_MAX_CHARS);
        TermBuffer.Chunk c = s.buf.read(since, maxChars);
        return obj("ok", true, "sessionId", s.id, "data", c.data, "next", c.next, "trimmed", c.trimmed, "session", describeSession(s));
    }

    /**
     * 往会话的标准输入写一整行（用户接管 AI 会话时用）。
     * 管道会话正有命令在跑时拒绝：随手写进去的文本会打断哨兵协议的输出边界。
     */
    private void sessionWrite(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        String data = a.optString("data", "");
        if (data.isEmpty()) return;
        if (data.length() > 16 * 1024) throw new IllegalArgumentException("一次输入的文本太长");
        if (!data.endsWith("\n")) data = data + "\n";
        synchronized (s.runLock) {
            if (!s.alive || s.stdin == null) throw new IllegalArgumentException("会话已经断开");
            if ("pipe".equals(s.mode) && s.active != null && !s.active.done) {
                throw new IllegalArgumentException("这条会话里有命令正在执行，等它结束再输入");
            }
            try {
                s.stdin.write(data.getBytes(StandardCharsets.UTF_8));
                s.stdin.flush();
            } catch (IOException e) {
                s.alive = false;
                throw new IllegalArgumentException("会话已经断开");
            }
        }
    }

    private void closeSession(JSONObject a) throws Exception {
        Session s = sessions.remove(need(a, "sessionId", "会话"));
        if (s == null) return;
        s.alive = false;
        if (s.pid > 0) killTree(s.pid, true);
        if (s.proc != null) s.proc.destroy();
        if (s.tmuxName != null) {
            try {
                runCapture(tmux("kill-session", "-t", s.tmuxName), null, home, 4000);
            } catch (Exception ignored) {
                // 会话可能已经自己退出了
            }
        }
        synchronized (s.runLock) {
            if (s.active != null && !s.active.done) finishRun(s, s.active, -1, true, false);
        }
    }

    /** 管道会话：长驻的 shell 从标准输入读命令。用户会话带提示符，AI 会话保持安静 */
    private void startPipe(Session s, boolean interactive) throws Exception {
        s.pidFile = new File(tmpDir, "session-" + s.id + ".pid");
        // 外面再包一层系统 sh：Java 侧拿不到 Process 的进程号，先让 shell 把自己写到文件再 exec 成真正的会话 shell
        List<String> argv = new ArrayList<>();
        argv.add(SYSTEM_SH);
        argv.add("-c");
        argv.add("echo $$ > '" + quote(s.pidFile.getPath()) + "'; exec \"$@\"");
        argv.add("sh");
        argv.addAll(shellCommand(s.distro, interactive));
        ProcessBuilder pb = new ProcessBuilder(argv);
        Map<String, String> env = baseEnv();
        if (interactive) {
            env.put("PS1", usable() && s.distro.isEmpty() ? "\\[\\e[32m\\]\\w\\[\\e[0m\\] \\$ " : "$PWD \\$ ");
        }
        pb.environment().putAll(env);
        pb.directory(home.isDirectory() ? home : null);
        pb.redirectErrorStream(true);
        s.proc = pb.start();
        s.stdin = s.proc.getOutputStream();
        Thread reader = new Thread(() -> pumpPipe(s), "polaris-term-read-" + s.id);
        reader.setDaemon(true);
        reader.start();
        for (int i = 0; i < 80 && s.pid <= 0; i++) {
            Thread.sleep(25);
            s.pid = readPid(s.pidFile);
        }
        s.pidFile.delete();
    }

    /** 把会话的标准输出（已与标准错误合并）读进缓冲，顺带识别哨兵 */
    private void pumpPipe(Session s) {
        InputStream in = s.proc.getInputStream();
        byte[] buf = new byte[8192];
        ByteArrayOutputStream held = new ByteArrayOutputStream();
        long heldSince = 0;
        try {
            int n;
            while ((n = in.read(buf)) > 0) {
                long now = SystemClock.elapsedRealtime();
                // 上一包末尾那个「像哨兵的开头」等了这么久还没等到下半截：它就是普通输出
                if (held.size() > 0 && now - heldSince > 2000) {
                    appendData(s, held.toByteArray(), 0, held.size());
                    held.reset();
                }
                byte[] chunk;
                if (held.size() > 0) {
                    chunk = Arrays.copyOf(held.toByteArray(), held.size() + n);
                    System.arraycopy(buf, 0, chunk, held.size(), n);
                } else {
                    chunk = Arrays.copyOf(buf, n);
                }
                if (held.size() == 0) heldSince = now;
                held.reset();
                int consumed = scanAndAppend(s, chunk);
                if (consumed < chunk.length) held.write(chunk, consumed, chunk.length - consumed);
            }
        } catch (IOException ignored) {
            // 会话被关闭或进程退出
        }
        if (held.size() > 0) appendData(s, held.toByteArray(), 0, held.size());
        s.buf.flush();
        int rc;
        try {
            rc = s.proc.waitFor();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            rc = -1;
        }
        s.alive = false;
        synchronized (s.runLock) {
            if (s.active != null && !s.active.done) {
                s.active.sessionDead = true;
                finishRun(s, s.active, rc, false, false);
            }
        }
    }

    /**
     * 处理一段输出：普通字节进缓冲，形如 \001退出码\002目录\003 的哨兵用来结束当前运行。
     * 返回处理掉的字节数；开头可能是哨兵的剩余字节由调用方留到下一包。
     */
    private int scanAndAppend(Session s, byte[] b) {
        int pos = 0;
        while (pos < b.length) {
            int start = indexOf(b, pos, 1);
            if (start < 0) break;
            if (start > pos) appendData(s, b, pos, start - pos);
            int mid = indexOf(b, start + 1, 2);
            int end = mid < 0 ? -1 : indexOf(b, mid + 1, 3);
            // 帧末尾的换行也是哨兵的一部分：输出里碰巧出现 \001数字\002\003 而后面不是换行的，不算
            boolean complete = mid >= 0 && end >= 0 && end + 1 < b.length && b[end + 1] == '\n';
            if (!complete) {
                // 不完整。后面已经攒了很多字节就说明那只是输出里的普通控制字符，不可能是还没到的哨兵
                if (b.length - start > 512) {
                    appendData(s, b, start, 1);
                    pos = start + 1;
                    continue;
                }
                return start;
            }
            Run run;
            synchronized (s.runLock) {
                run = s.active;
            }
            String rcText = new String(b, start + 1, mid - start - 1, StandardCharsets.UTF_8);
            boolean sentinel = run != null && !run.done && rcText.matches("\\d{1,7}") && isDirField(b, mid + 1, end);
            if (sentinel) {
                try {
                    s.cwd = new String(Base64.decode(new String(b, mid + 1, end - mid - 1, StandardCharsets.US_ASCII), Base64.NO_WRAP),
                            StandardCharsets.UTF_8);
                } catch (IllegalArgumentException ignored) {
                    // 目录解不出来就不更新会话目录
                }
                synchronized (s.runLock) {
                    finishRun(s, run, Integer.parseInt(rcText), false, false);
                }
                pos = end + 2;
            } else {
                // 不是这次运行的哨兵：只放行这个 \001，接着找下一个，免得把后面真正的哨兵一起吞掉
                appendData(s, b, start, 1);
                pos = start + 1;
            }
        }
        if (pos < b.length) {
            appendData(s, b, pos, b.length - pos);
            pos = b.length;
        }
        return pos;
    }

    /** 哨兵中间那段是不是合法的目录字段：base64，解出来以 / 开头 */
    private static boolean isDirField(byte[] b, int from, int to) {
        if (to <= from || to - from > 8192) return false;
        String text = new String(b, from, to - from, StandardCharsets.US_ASCII);
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            boolean ok = c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '+' || c == '/' || c == '=';
            if (!ok) return false;
        }
        try {
            String dir = new String(Base64.decode(text, Base64.NO_WRAP), StandardCharsets.UTF_8);
            return dir.startsWith("/");
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private void appendData(Session s, byte[] b, int off, int len) {
        if (len <= 0) return;
        s.buf.append(b, off, len);
        Run run;
        synchronized (s.runLock) {
            run = s.active;
        }
        if (run != null) synchronized (run) {
            run.notifyAll();
        }
    }

    /**
     * 写进会话的一整行。命令以 base64 装进 eval，多行、heredoc、没写完的语法都吞不掉后面的哨兵；
     * 控制字符用 $'…' 生成，不依赖各家 printf 的转义方言（bash 与系统的 mksh 都支持）。
     */
    private static String buildFrame(String command, String stdinPath) {
        String b64 = Base64.encodeToString(command.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
        String input = stdinPath == null ? "</dev/null " : "<'" + quote(stdinPath) + "' ";
        return "__PP=$'\\001' __QQ=$'\\002' __RR=$'\\003'; { eval \"$(printf %s '" + b64 + "' | base64 -d)\"; } " + input
                + "; __rc=$?; printf '%s%s%s%s%s\\n' \"$__PP\" \"$__rc\" \"$__QQ\" \"$(pwd | base64 | tr -d '\\n')\" \"$__RR\"\n";
    }

    // ------------------------------------------------------------ 前台运行

    private JSONObject startRun(JSONObject a) throws Exception {
        requireUsable();
        Session s = session(need(a, "sessionId", "会话"));
        String command = a.optString("command", "");
        if (command.trim().isEmpty()) throw new IllegalArgumentException("缺少参数：command");
        long timeoutMs = clamp(a.optLong("timeoutMs", 0), 0, RUN_MAX_TIMEOUT_MS);
        String stdin = a.isNull("stdin") ? null : a.optString("stdin", "");
        Run run;
        long started;
        synchronized (s.runLock) {
            if (!s.alive) throw new NotReadyException("会话已经结束，请重新打开");
            if (s.active != null) throw new IllegalArgumentException("这个会话里还有命令在执行，等它结束或先取消");
            File stdinFile = null;
            String stdinPath = null;
            if (stdin != null) {
                // 喂给命令的输入落成文件：会话自己的标准输入要留给下一帧。
                // 放在家目录下，是因为家目录挂进了发行版，缓存目录没有
                stdinFile = new File(runDir, "run-" + s.id + "-" + seq.incrementAndGet() + ".in");
                writeUtf8(stdinFile, stdin);
                stdinPath = guestPath(s.distro, stdinFile);
            }
            run = new Run("r" + seq.incrementAndGet(), timeoutMs, stdinFile);
            s.active = run;
            // 记下这次运行开始前的输出末尾：调用方从这里开始读，就不会把更早的输出算进这次的结果
            long since = s.buf.endSeq();
            try {
                s.stdin.write(buildFrame(command, stdinPath).getBytes(StandardCharsets.UTF_8));
                s.stdin.flush();
            } catch (IOException e) {
                s.active = null;
                s.alive = false;
                throw new NotReadyException("会话已经断开，请重新打开");
            }
            if (timeoutMs > 0) {
                run.watchdog = timers.schedule(() -> timeoutRun(s, run), timeoutMs, TimeUnit.MILLISECONDS);
            }
            started = since;
        }
        return obj("ok", true, "runId", run.id, "sessionId", s.id, "since", started);
    }

    private JSONObject pollRun(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        String runId = need(a, "runId", "运行");
        Run run;
        synchronized (s.runLock) {
            run = s.active != null && s.active.id.equals(runId) ? s.active
                    : s.lastRun != null && s.lastRun.id.equals(runId) ? s.lastRun : null;
        }
        if (run == null) throw new IllegalArgumentException("这次运行已经结束并被新的运行取代，取不到它的输出了");
        long since = Math.max(0, a.optLong("since", 0));
        long waitMs = clamp(a.optLong("waitMs", 0), 0, POLL_MAX_WAIT_MS);
        int maxChars = (int) clamp(a.optLong("maxChars", RUN_READ_MAX_CHARS), 256, RUN_READ_MAX_CHARS);
        long deadline = SystemClock.elapsedRealtime() + waitMs;
        for (;;) {
            synchronized (run) {
                long limit = run.done ? run.endSeq : s.buf.endSeq();
                boolean hasData = since < limit;
                if (hasData || run.done || SystemClock.elapsedRealtime() >= deadline) {
                    TermBuffer.Chunk c = s.buf.read(since, maxChars, limit);
                    return obj(
                            "ok", true,
                            "runId", run.id,
                            "sessionId", s.id,
                            "data", c.data,
                            "next", c.next,
                            "done", run.done,
                            "endSeq", limit,
                            "exitCode", run.done ? (Object) Integer.valueOf(run.exitCode) : JSONObject.NULL,
                            "cwd", s.cwd,
                            "cancelled", run.cancelled,
                            "timedOut", run.timedOut,
                            "sessionDead", run.sessionDead,
                            "trimmed", c.trimmed,
                            "startedAt", run.startedAt);
                }
                long left = deadline - SystemClock.elapsedRealtime();
                if (left <= 0) continue;
                try {
                    run.wait(Math.min(left, 500));
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    continue;
                }
            }
        }
    }

    /** 调用方必须持有会话的 runLock */
    private void finishRun(Session s, Run run, int exitCode, boolean cancelled, boolean timedOut) {
        synchronized (run) {
            if (run.done) return;
            run.done = true;
            run.exitCode = exitCode;
            run.cancelled |= cancelled;
            run.timedOut |= timedOut;
            run.endSeq = s.buf.endSeq();
            if (run.watchdog != null) run.watchdog.cancel(false);
            run.notifyAll();
        }
        synchronized (s.runLock) {
            if (s.active == run) s.active = null;
            s.lastRun = run;
        }
        if (run.stdinFile != null) run.stdinFile.delete();
    }

    private void timeoutRun(Session s, Run run) {
        synchronized (run) {
            if (run.done) return;
            run.timedOut = true;
        }
        if (s.pid > 0) killTree(s.pid, false);
        // 哨兵可能因为 shell 卡死而出不来：兜底收尾，不让轮询永远等下去
        timers.schedule(() -> {
            synchronized (s.runLock) {
                if (s.active == run) finishRun(s, run, -1, false, true);
            }
        }, 2500, TimeUnit.MILLISECONDS);
    }

    private JSONObject cancelRun(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        String runId = need(a, "runId", "运行");
        Run run;
        synchronized (s.runLock) {
            run = s.active;
        }
        if (run == null || !run.id.equals(runId)) return obj("ok", true, "cancelled", false, "message", "这次运行已经结束");
        synchronized (run) {
            run.cancelled = true;
        }
        // 只杀会话 shell 的子进程树，shell 自己留着继续接后面的命令
        if (s.pid > 0) killTree(s.pid, false);
        timers.schedule(() -> {
            synchronized (s.runLock) {
                if (s.active == run) finishRun(s, run, -1, true, false);
            }
        }, 2500, TimeUnit.MILLISECONDS);
        return obj("ok", true, "cancelled", true);
    }

    // ------------------------------------------------------------ 后台任务

    private JSONObject startJob(JSONObject a) throws Exception {
        requireUsable();
        String command = a.optString("command", "");
        if (command.trim().isEmpty()) throw new IllegalArgumentException("缺少参数：command");
        String distro = a.optString("distro", "");
        if (!distro.isEmpty()) {
            requireToolbox();
            if (!isInstalled(distro)) throw new NotReadyException("发行版「" + distro + "」还没有安装");
        }
        String def = defaultCwd(distro);
        String cwd = a.optString("cwd", "");
        if (cwd.isEmpty()) cwd = def == null ? home.getPath() : def;
        int n = seq.incrementAndGet();
        Job j = new Job("j" + n, command, cwd, distro, new File(jobsDir, "j" + n), System.currentTimeMillis());
        if (!j.dir.mkdirs() && !j.dir.isDirectory()) throw new IOException("建不了任务目录：" + j.dir.getPath());
        String guestDir = guestPath(distro, j.dir);
        // 命令同样以 base64 装进子 shell 里的 eval：语法错误、exit 都不会让后面的退出码落不下来
        String b64 = Base64.encodeToString(command.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
        String script = "#!/bin/sh\n"
                + "cd '" + quote(cwd) + "' 2>/dev/null\n"
                + "( eval \"$(printf %s '" + b64 + "' | base64 -d)\" ) </dev/null\n"
                + "__rc=$?\n"
                + "echo \"$__rc\" > '" + quote(guestDir + "/rc") + "'\n";
        writeUtf8(new File(j.dir, "job.sh"), script);
        writeUtf8(new File(j.dir, "meta.json"),
                obj("id", j.id, "command", command, "cwd", cwd, "distro", distro, "startedAt", j.startedAt).toString());
        List<String> argv = new ArrayList<>();
        argv.add(SYSTEM_SH);
        argv.add("-c");
        // 外层系统 sh 跑在宿主上，进程号文件写宿主路径；任务脚本跑在目标环境里，用目标环境里的路径
        argv.add("echo $$ > '" + quote(j.pidFile().getPath()) + "'; exec \"$@\"");
        argv.add("sh");
        argv.addAll(shellCommand(distro, false));
        argv.add(guestDir + "/job.sh");
        ProcessBuilder pb = new ProcessBuilder(argv);
        pb.environment().putAll(baseEnv());
        pb.directory(home.isDirectory() ? home : null);
        pb.redirectErrorStream(true);
        pb.redirectOutput(ProcessBuilder.Redirect.to(j.logFile()));
        pb.redirectInput(ProcessBuilder.Redirect.from(new File("/dev/null")));
        Process p = pb.start();
        jobs.put(j.id, j);
        Thread watcher = new Thread(() -> {
            int rc;
            try {
                rc = p.waitFor();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                rc = -1;
            }
            j.endedAt = System.currentTimeMillis();
            // 正常情况下脚本自己写了退出码；命令把脚本一起带走（比如 exec 了东西）时在这里补上
            if (!j.rcFile().isFile()) writeUtf8Quietly(j.rcFile(), String.valueOf(j.stopping ? 130 : rc));
        }, "polaris-term-job-" + j.id);
        watcher.setDaemon(true);
        watcher.start();
        for (int i = 0; i < 40 && j.pid <= 0; i++) {
            Thread.sleep(25);
            j.pid = readPid(j.pidFile());
        }
        pruneJobs();
        return obj("ok", true, "job", describeJob(j));
    }

    /** 任务目录只留最近的一批已经结束的，免得日志越攒越多 */
    private void pruneJobs() {
        File[] dirs = jobsDir.listFiles();
        if (dirs == null || dirs.length <= 40) return;
        Arrays.sort(dirs, (x, y) -> Long.compare(x.lastModified(), y.lastModified()));
        int excess = dirs.length - 30;
        for (File d : dirs) {
            if (excess <= 0) break;
            // 没有退出码文件的可能还在跑，不动
            if (!new File(d, "rc").isFile()) continue;
            if (deleteTree(d)) excess--;
        }
    }

    private JSONArray jobsJson() {
        List<Job> list = new ArrayList<>();
        File[] dirs = jobsDir.listFiles();
        if (dirs != null) {
            for (File d : dirs) {
                if (d.isDirectory()) list.add(jobFromDisk(d));
            }
        }
        list.sort((x, y) -> Long.compare(y.startedAt, x.startedAt));
        JSONArray arr = new JSONArray();
        int keep = 0;
        for (Job j : list) {
            arr.put(describeJob(j));
            if (++keep >= 50) break;
        }
        return arr;
    }

    /** 内存里没有的任务按目录里的元数据还原（原生进程重启之后） */
    private Job jobFromDisk(File dir) {
        Job live = jobs.get(dir.getName());
        if (live != null) return live;
        String meta = readFile(new File(dir, "meta.json"), 64 * 1024);
        String command = "", cwd = "", distro = "";
        long startedAt = dir.lastModified();
        try {
            JSONObject m = new JSONObject(meta);
            command = m.optString("command");
            cwd = m.optString("cwd");
            distro = m.optString("distro");
            startedAt = m.optLong("startedAt", startedAt);
        } catch (JSONException ignored) {
            // 元数据损坏：按目录里还看得见的日志与退出码如实呈现
        }
        Job j = new Job(dir.getName(), command, cwd, distro, dir, startedAt);
        j.pid = readPid(j.pidFile());
        if (j.rcFile().isFile()) j.endedAt = j.rcFile().lastModified();
        return j;
    }

    private JSONObject describeJob(Job j) {
        boolean hasRc = j.rcFile().isFile();
        boolean alive = j.pid > 0 && new File("/proc/" + j.pid).isDirectory();
        Integer rc = null;
        if (hasRc) {
            try {
                rc = Integer.parseInt(readFile(j.rcFile(), 32).trim());
            } catch (NumberFormatException ignored) {
                rc = -1;
            }
        }
        String status = hasRc ? (rc != null && rc == 0 ? "done" : rc != null && rc == 130 ? "stopped" : "failed")
                : alive ? "running" : "stopped";
        return obj(
                "jobId", j.id,
                "command", j.command,
                "cwd", j.cwd,
                "distro", j.distro,
                "status", status,
                "exitCode", rc == null ? JSONObject.NULL : rc,
                "pid", j.pid > 0 ? (Object) Integer.valueOf(j.pid) : JSONObject.NULL,
                "startedAt", j.startedAt,
                "endedAt", j.endedAt > 0 ? (Object) Long.valueOf(j.endedAt) : JSONObject.NULL,
                "logBytes", j.logFile().length());
    }

    private JSONObject jobOutput(JSONObject a) throws Exception {
        String id = need(a, "jobId", "任务");
        Job j = jobs.get(id);
        if (j == null) {
            File dir = new File(jobsDir, id);
            if (!dir.isDirectory()) throw new IllegalArgumentException("任务不存在：" + id);
            j = jobFromDisk(dir);
        }
        long since = Math.max(0, a.optLong("since", 0));
        long waitMs = clamp(a.optLong("waitMs", 0), 0, POLL_MAX_WAIT_MS);
        int maxChars = (int) clamp(a.optLong("maxChars", JOB_READ_MAX_CHARS), 256, JOB_READ_MAX_CHARS);
        long deadline = SystemClock.elapsedRealtime() + waitMs;
        for (;;) {
            JSONObject status = describeJob(j);
            boolean running = "running".equals(status.optString("status"));
            long size = j.logFile().length();
            if (since < size || !running || SystemClock.elapsedRealtime() >= deadline) {
                // UTF-8 里字符数不会多于字节数，按字节数封顶就不会超出字符上限
                ReadText r = readTextFrom(j.logFile(), since, maxChars);
                return obj(
                        "ok", true,
                        "jobId", j.id,
                        "data", r.text,
                        "next", r.next,
                        "done", !running && r.next >= size,
                        "logBytes", size, "command", j.command, "cwd", j.cwd, "distro", j.distro,
                        "status", status.optString("status"),
                        "exitCode", status.opt("exitCode"),
                        "startedAt", j.startedAt);
            }
            long left = deadline - SystemClock.elapsedRealtime();
            if (left <= 0) continue;
            Thread.sleep(Math.min(left, 300));
        }
    }

    private JSONObject stopJob(JSONObject a) throws Exception {
        String id = need(a, "jobId", "任务");
        Job j = jobs.get(id);
        if (j == null) {
            File dir = new File(jobsDir, id);
            if (!dir.isDirectory()) throw new IllegalArgumentException("任务不存在：" + id);
            j = jobFromDisk(dir);
        }
        if (j.pid > 0) {
            j.stopping = true;
            killTree(j.pid, true);
        }
        if (!j.rcFile().isFile()) writeUtf8(j.rcFile(), "130");
        j.endedAt = System.currentTimeMillis();
        return obj("ok", true, "job", describeJob(j));
    }

    // ------------------------------------------------------------ 终端会话（tmux）

    private List<String> tmux(String... args) {
        List<String> a = new ArrayList<>();
        a.add(new File(prefix, "bin/tmux").getPath());
        a.add("-S");
        a.add(tmuxSocket.getPath());
        Collections.addAll(a, args);
        return a;
    }

    private void ensureTmuxConf() throws IOException {
        if (tmuxConf.isFile()) return;
        writeUtf8(tmuxConf, "set -g mouse off\n"
                + "set -g history-limit 50000\n"
                + "set -g escape-time 0\n"
                + "set -g default-terminal \"xterm-256color\"\n"
                + "set -g status off\n"
                + "set -g focus-events on\n"
                + "set -g destroy-unattached off\n");
    }

    private void startPty(Session s) throws Exception {
        ensureTmuxConf();
        List<String> argv = tmux("-f", tmuxConf.getPath(), "new-session", "-d", "-s", s.tmuxName,
                "-x", String.valueOf(s.cols), "-y", String.valueOf(s.rows));
        argv.addAll(shellCommand(s.distro, true));
        Capture c = runCapture(argv, baseEnv(), home, 15000);
        if (c.exit != 0) throw new IOException("tmux 没能开会话：" + c.out.trim());
    }

    /** 屏幕快照：capture-pane 取回已经排好版的行（带颜色转义），光标位置跟在后面单独问一句 */
    private JSONObject ptyRead(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        if (s.tmuxName == null) throw new IllegalArgumentException("这不是终端会话");
        long sinceRev = a.optLong("sinceRev", -1);
        Capture c = runCapture(tmux("capture-pane", "-p", "-e", "-t", s.tmuxName, ";",
                "display-message", "-p", "-t", s.tmuxName, "__P__#{cursor_x} #{cursor_y} #{alternate_on} #{pane_width} #{pane_height}"),
                baseEnv(), home, 8000);
        int idx = c.out.lastIndexOf("\n__P__");
        if (idx < 0) {
            s.alive = false;
            return obj("ok", true, "sessionId", s.id, "rev", s.ptyRev, "alive", false, "unchanged", false,
                    "text", "", "cursorX", 0, "cursorY", 0, "cols", s.cols, "rows", s.rows, "alternate", false);
        }
        String text = c.out.substring(0, idx);
        String[] meta = c.out.substring(idx + "\n__P__".length()).trim().split(" ");
        boolean unchanged = c.out.equals(s.lastPtyKey) && sinceRev == s.ptyRev;
        if (!unchanged) {
            s.lastPtyKey = c.out;
            s.ptyRev++;
            s.cols = intOr(meta, 3, s.cols);
            s.rows = intOr(meta, 4, s.rows);
        }
        return obj("ok", true, "sessionId", s.id, "rev", s.ptyRev, "alive", true, "unchanged", unchanged,
                "text", unchanged ? "" : text, "cursorX", intOr(meta, 0, 0), "cursorY", intOr(meta, 1, 0),
                "cols", s.cols, "rows", s.rows, "alternate", "1".equals(at(meta, 2)));
    }

    /** 往终端会话里打字：按行拆开逐行发送，行尾补回车 */
    private void ptyWrite(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        if (s.tmuxName == null) throw new IllegalArgumentException("这不是终端会话");
        String text = a.optString("data", "").replace("\r\n", "\n").replace('\r', '\n');
        if (text.length() > 16 * 1024) throw new IllegalArgumentException("一次输入的文本太长");
        String[] lines = text.split("\n", -1);
        // tmux 把单独一个「;」参数当成命令分隔符，整行只是一个分号时改用字节值发送
        List<List<String>> cmds = new ArrayList<>();
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (";".equals(line)) cmds.add(Arrays.asList("send-keys", "-t", s.tmuxName, "-H", "3b"));
            else if (!line.isEmpty()) cmds.add(Arrays.asList("send-keys", "-t", s.tmuxName, "-l", "--", line));
            // 行与行之间补回车；结尾没有换行的（面板「发送」的单行命令）最后也要补一个，否则只打字不执行
            if (i < lines.length - 1 || !text.endsWith("\n")) cmds.add(Arrays.asList("send-keys", "-t", s.tmuxName, "Enter"));
        }
        if (cmds.isEmpty()) return;
        List<String> argv = tmux();
        for (int i = 0; i < cmds.size(); i++) {
            if (i > 0) argv.add(";");
            argv.addAll(cmds.get(i));
        }
        runCapture(argv, baseEnv(), home, 8000);
    }

    private void ptyKey(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        if (s.tmuxName == null) throw new IllegalArgumentException("这不是终端会话");
        String key = need(a, "key", "按键");
        if (!PTY_KEYS.contains(key)) throw new IllegalArgumentException("不支持的按键：" + key);
        runCapture(tmux("send-keys", "-t", s.tmuxName, key), baseEnv(), home, 8000);
    }

    private void ptyResize(JSONObject a) throws Exception {
        Session s = session(need(a, "sessionId", "会话"));
        if (s.tmuxName == null) throw new IllegalArgumentException("这不是终端会话");
        int cols = (int) clamp(a.optLong("cols", s.cols), 20, 500);
        int rows = (int) clamp(a.optLong("rows", s.rows), 5, 300);
        s.cols = cols;
        s.rows = rows;
        runCapture(tmux("resize-window", "-t", s.tmuxName, "-x", String.valueOf(cols), "-y", String.valueOf(rows)),
                baseEnv(), home, 8000);
    }

    // ------------------------------------------------------------ 家目录文件

    /** 把页面给的路径收进家目录（工具箱环境里 AI 的 ~）之内；越界的返回 null */
    private File resolveHome(String raw) {
        String p = raw == null ? "" : raw.trim();
        if (p.isEmpty() || p.equals("~")) return home;
        if (p.startsWith("~/")) p = p.substring(2);
        File f = p.startsWith("/") ? new File(p) : new File(home, p);
        File canon = canonical(f);
        // 家目录本身不算「之内的子路径」，拼上分隔符再比，免得 /a/bc 骗过 /a/b
        if (canon == null || !(canon.getPath().equals(homePath) || canon.getPath().startsWith(homePath + "/"))) return null;
        return canon;
    }

    /** 家目录里的路径写成 ~/… 的形式回给页面（发行版会话里的绝对路径原样返回） */
    private String tilde(File f) {
        File canon = canonical(f);
        String p = canon == null ? f.getPath() : canon.getPath();
        return p.equals(homePath) ? "~" : p.startsWith(homePath + "/") ? "~/" + p.substring(homePath.length() + 1) : p;
    }

    private JSONObject fsList(JSONObject a) throws Exception {
        String raw = a.optString("path", "~");
        File dir = resolveHome(raw);
        if (dir == null) throw new IllegalArgumentException("只允许访问家目录里的路径");
        if (!dir.exists()) throw new IllegalArgumentException("目录不存在：" + raw);
        if (!dir.isDirectory()) throw new IllegalArgumentException("不是目录：" + raw);
        File[] children = dir.listFiles();
        if (children == null) children = new File[0];
        Arrays.sort(children, (x, y) -> {
            if (x.isDirectory() != y.isDirectory()) return x.isDirectory() ? -1 : 1;
            return x.getName().compareToIgnoreCase(y.getName());
        });
        JSONArray arr = new JSONArray();
        int n = 0;
        for (File f : children) {
            if (++n > 500) break;
            arr.put(obj("name", f.getName(), "path", tilde(f), "dir", f.isDirectory(), "size", f.length(), "mtime", f.lastModified()));
        }
        return obj("ok", true, "path", tilde(dir), "entries", arr, "truncated", children.length > 500);
    }

    private JSONObject fsRead(JSONObject a) throws Exception {
        String raw = need(a, "path", "路径");
        File f = resolveHome(raw);
        if (f == null) throw new IllegalArgumentException("只允许访问家目录里的路径");
        if (!f.isFile()) throw new IllegalArgumentException("文件不存在：" + raw);
        int max = (int) clamp(a.optLong("maxBytes", FS_READ_MAX_BYTES), 64, FS_READ_MAX_BYTES);
        long offset = Math.max(0, a.optLong("offset", 0));
        byte[] data;
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            if (offset >= raf.length()) {
                data = new byte[0];
            } else {
                raf.seek(offset);
                data = new byte[(int) Math.min(max, raf.length() - offset)];
                raf.readFully(data);
            }
        }
        boolean binary = indexOf(data, 0, 0) >= 0;
        return obj("ok", true, "path", raw, "size", f.length(), "offset", offset,
                "next", offset + data.length, "truncated", offset + data.length < f.length(), "binary", binary,
                "text", binary ? JSONObject.NULL : new String(data, StandardCharsets.UTF_8));
    }

    private JSONObject fsWrite(JSONObject a) throws Exception {
        String raw = need(a, "path", "路径");
        File f = resolveHome(raw);
        if (f == null) throw new IllegalArgumentException("只允许访问家目录里的路径");
        if (f.isDirectory()) throw new IllegalArgumentException("这是个目录：" + raw);
        String content = a.isNull("content") ? "" : a.optString("content", "");
        if (content.length() > 4 * 1024 * 1024) throw new IllegalArgumentException("文件内容过大");
        File parent = f.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new IOException("建不了目录：" + parent.getPath());
        boolean append = a.optBoolean("append", false);
        try (OutputStream out = new FileOutputStream(f, append)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
        return obj("ok", true, "path", raw, "bytes", f.length(), "appended", append);
    }

    private JSONObject fsStat(JSONObject a) {
        String raw = need(a, "path", "路径");
        File f = resolveHome(raw);
        if (f == null) throw new IllegalArgumentException("只允许访问家目录里的路径");
        if (!f.exists()) return obj("ok", true, "path", raw, "exists", false);
        return obj("ok", true, "path", raw, "exists", true, "dir", f.isDirectory(),
                "size", f.length(), "mtime", f.lastModified());
    }

    // ------------------------------------------------------------ 发行版

    private boolean isInstalled(String distro) {
        return new File(distroDir, distro + "/.polaris-distro.json").isFile();
    }

    /** 下载地址与校验值，按设备架构固定版本；镜像取不到就换官方源 */
    private String[][] distroSources(String id) {
        boolean arm = "arm64-v8a".equals(abi);
        if (!arm && !"x86_64".equals(abi)) return new String[0][];
        if ("alpine".equals(id)) {
            String arch = arm ? "aarch64" : "x86_64";
            String file = "alpine-minirootfs-" + DISTROS.get("alpine").version + "-" + arch + ".tar.gz";
            String sha = arm
                    ? "ec3045bc27d4fdb0a6f4405f7f8a71058477832225c03f853f062e949d442964"
                    : "b1382140c8e6c1b83d2aa7a1e2f1ea96d049110e9e75f79ea64af63ec0fa5a53";
            String rel = "alpine/v" + DISTROS.get("alpine").version.substring(0, 4) + "/releases/" + arch + "/" + file;
            return new String[][]{
                    {"https://mirrors.tuna.tsinghua.edu.cn/" + rel, sha},
                    {"https://dl-cdn.alpinelinux.org/" + rel, sha}};
        }
        if ("ubuntu".equals(id)) {
            String arch = arm ? "arm64" : "amd64";
            String file = "ubuntu-base-" + DISTROS.get("ubuntu").version + "-base-" + arch + ".tar.gz";
            String sha = arm
                    ? "a91d5a93010193712d346d761372b7c9db6dfcf093893161c64ca107f05914f2"
                    : "e77b6f10c2590cef872b33ee9f635a0e3fd1f57fb074c0e52b5c7f56147a0c86";
            String rel = "ubuntu-base/releases/24.04/release/" + file;
            return new String[][]{
                    {"https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/" + rel, sha},
                    {"https://cdimage.ubuntu.com/" + rel, sha}};
        }
        return new String[0][];
    }

    private JSONObject envInstall(JSONObject a) throws Exception {
        requireToolbox();
        String id = need(a, "distro", "发行版");
        Distro d = DISTROS.get(id);
        if (d == null) throw new IllegalArgumentException("不认识的发行版：" + id + "（可选 " + String.join(" / ", DISTROS.keySet()) + "）");
        synchronized (envLock) {
            if (installing != null) throw new IllegalArgumentException("已有发行版正在安装，等它结束");
            if (isInstalled(id)) throw new IllegalArgumentException("「" + d.title + "」已经安装了");
            installing = id;
        }
        lastEnvError = "";
        setProgress(id, "starting", 0, 0, "准备下载");
        io.execute(() -> {
            try {
                installDistroNow(d);
                setProgress(id, "ready", 0, 0, d.title + " " + d.version + " 就绪");
            } catch (Throwable t) {
                Log.w(TAG, "发行版安装失败", t);
                lastEnvError = String.valueOf(t.getMessage());
                setProgress(id, "error", 0, 0, lastEnvError);
            } finally {
                synchronized (envLock) {
                    installing = null;
                }
            }
        });
        return obj("ok", true, "distro", id, "status", "starting");
    }

    private void setProgress(String distro, String stage, long received, long total, String message) {
        envProgress = obj("distro", distro, "stage", stage, "received", received, "total", total,
                "message", message, "at", System.currentTimeMillis());
    }

    private JSONObject envStatusJson() {
        // 安装结束后保留最后一条进度（就绪或出错），页面据此收尾；进行中的进度只在真的在安装时才报
        JSONObject progress = envProgress;
        if (installing == null && progress != null) {
            String stage = progress.optString("stage");
            if (!"ready".equals(stage) && !"error".equals(stage)) progress = null;
        }
        return obj("ok", true,
                "installing", installing == null && progress == null ? JSONObject.NULL : progress,
                "lastError", lastEnvError,
                "catalog", catalogJson());
    }

    private JSONObject envRemove(JSONObject a) throws Exception {
        String id = need(a, "distro", "发行版");
        if (!DISTROS.containsKey(id)) throw new IllegalArgumentException("不认识的发行版：" + id);
        synchronized (envLock) {
            if (id.equals(installing)) throw new IllegalArgumentException("「" + DISTROS.get(id).title + "」正在安装，先等它结束");
            deleteTree(new File(distroDir, id));
        }
        return obj("ok", true, "distro", id, "installed", isInstalled(id));
    }

    private void installDistroNow(Distro d) throws Exception {
        String id = d.id;
        String[][] sources = distroSources(id);
        if (sources.length == 0) throw new IOException("这台设备的 CPU 架构（" + abi + "）没有可用的发行版镜像");
        File rootfs = new File(distroDir, id);
        File archive = new File(dlDir, id + "-" + abi + ".tar.gz");
        Exception last = null;
        for (String[] src : sources) {
            String label = src[0].contains("tuna.tsinghua") ? "镜像站" : "官方源";
            try {
                setProgress(id, "downloading", 0, 0, "正在从" + label + "下载 " + d.title + " " + d.version);
                download(new URL(src[0]), archive, src[1],
                        (received, total) -> setProgress(id, "downloading", received, total, "正在从" + label + "下载"));
                last = null;
                break;
            } catch (Exception e) {
                last = e;
                Log.w(TAG, "下载失败，换下一个源：" + src[0], e);
            }
        }
        if (last != null) throw new IOException("下载失败：" + last.getMessage(), last);
        setProgress(id, "extracting", archive.length(), archive.length(), "正在解压");
        deleteTree(rootfs);
        if (!rootfs.mkdirs()) throw new IOException("建不了目录：" + rootfs.getPath());
        List<String> tar = new ArrayList<>();
        tar.add(new File(prefix, "bin/tar").getPath());
        // 设备节点建不出来（没有 root），镜像里若带了就跳过；归档里的成员名有的带 ./ 前缀，两种都排除
        Collections.addAll(tar, "-xzf", archive.getPath(), "-C", rootfs.getPath(), "--no-same-owner",
                "--exclude=dev/*", "--exclude=./dev/*", "--exclude=proc/*", "--exclude=./proc/*",
                "--exclude=sys/*", "--exclude=./sys/*");
        Capture c = runCapture(tar, baseEnv(), home, RUN_MAX_TIMEOUT_MS);
        if (c.exit != 0) throw new IOException("解压失败：" + c.out.trim());
        for (String name : new String[]{"dev", "proc", "sys"}) {
            new File(rootfs, name).mkdirs();
        }
        archive.delete();
        setProgress(id, "configuring", 0, 0, "正在配置软件源");
        configureDistro(id, rootfs);
        writeUtf8(new File(rootfs, ".polaris-distro.json"),
                obj("id", id, "version", d.version, "abi", abi, "installedAt", System.currentTimeMillis()).toString());
        // 刷新索引只是让第一次装软件快一点，失败（比如暂时没网）不影响发行版可用
        setProgress(id, "refreshing", 0, 0, "正在刷新软件源索引");
        try {
            String refresh = "alpine".equals(id) ? "apk update" : "apt-get update";
            runCapture(distroCommand(id, "/bin/sh", "-c", refresh), baseEnv(), home, RUN_MAX_TIMEOUT_MS);
        } catch (Exception e) {
            Log.w(TAG, "刷新软件源索引失败（不影响使用）", e);
        }
    }

    /** 在发行版里执行一条命令 */
    private List<String> distroCommand(String distro, String... command) {
        List<String> a = new ArrayList<>(prootPrefix(distro));
        Collections.addAll(a, command);
        return a;
    }

    private void configureDistro(String id, File rootfs) throws IOException {
        // 发行版里的 libc 读的是 rootfs 自己的 /etc/resolv.conf，没有它域名解析不了
        writeUtf8(new File(rootfs, "etc/resolv.conf"),
                "nameserver 223.5.5.5\nnameserver 119.29.29.29\nnameserver 1.1.1.1\n");
        File certs = new File(rootfs, "etc/ssl/certs/ca-certificates.crt");
        if (!certs.isFile()) {
            certs.getParentFile().mkdirs();
            copy(new File(prefix, "etc/tls/cert.pem"), certs);
        }
        if ("alpine".equals(id)) {
            String base = "https://mirrors.tuna.tsinghua.edu.cn/alpine/v" + DISTROS.get("alpine").version.substring(0, 4);
            writeUtf8(new File(rootfs, "etc/apk/repositories"), base + "/main\n" + base + "/community\n");
            return;
        }
        // Ubuntu 24.04 的源是 deb822 格式；arm64 的包在 ubuntu-ports 仓
        String repo = "arm64-v8a".equals(abi) ? "ubuntu-ports" : "ubuntu";
        File list = new File(rootfs, "etc/apt/sources.list");
        if (list.exists()) list.delete();
        String mirror = "https://mirrors.tuna.tsinghua.edu.cn/" + repo + "/";
        writeUtf8(new File(rootfs, "etc/apt/sources.list.d/ubuntu.sources"),
                "Types: deb\n"
                + "URIs: " + mirror + "\n"
                + "Suites: noble noble-updates noble-security\n"
                + "Components: main restricted universe multiverse\n"
                + "Signed-By: /usr/share/keyrings/ubuntu-keyring.gpg\n\n"
                + "Types: deb\n"
                + "URIs: " + mirror + "\n"
                + "Suites: noble-backports\n"
                + "Components: main restricted universe multiverse\n"
                + "Signed-By: /usr/share/keyrings/ubuntu-keyring.gpg\n");
    }

    /** 下载到临时文件，校验通过才改名；校验值对不上就删掉，绝不留下半截文件 */
    private void download(URL url, File dest, String sha256, Progress progress) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setInstanceFollowRedirects(true);
        File part = new File(dest.getPath() + ".part");
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new IOException("HTTP " + code);
            long total = conn.getContentLengthLong();
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            try (InputStream in = conn.getInputStream(); OutputStream out = new FileOutputStream(part)) {
                byte[] buf = new byte[64 * 1024];
                long received = 0;
                long last = 0;
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    md.update(buf, 0, n);
                    received += n;
                    long now = SystemClock.elapsedRealtime();
                    if (now - last > 250) {
                        last = now;
                        progress.on(received, total);
                    }
                }
            }
            String hex = hex(md.digest());
            if (!sha256.equalsIgnoreCase(hex)) throw new IOException("校验值不符（下载到 " + hex + "，期望 " + sha256 + "）");
            if (dest.exists()) dest.delete();
            if (!part.renameTo(dest)) throw new IOException("保存下载文件失败");
        } finally {
            conn.disconnect();
            if (part.exists()) part.delete();
        }
    }

    // ------------------------------------------------------------ 进程树

    /**
     * 收掉一个进程的所有子孙（includeRoot 时连它自己）。先发 TERM 请它退出，
     * 给一点时间，还活着的再 KILL。会话取消时不带根进程：shell 自己要留着继续接命令。
     */
    private void killTree(int rootPid, boolean includeRoot) {
        Map<Integer, List<Integer>> children = new HashMap<>();
        for (Map.Entry<Integer, Integer> e : readParents().entrySet()) {
            children.computeIfAbsent(e.getValue(), k -> new ArrayList<>()).add(e.getKey());
        }
        List<Integer> targets = new ArrayList<>();
        Set<Integer> seen = new HashSet<>();
        Deque<Integer> queue = new ArrayDeque<>();
        queue.add(rootPid);
        seen.add(rootPid);
        while (!queue.isEmpty()) {
            List<Integer> kids = children.get(queue.poll());
            if (kids == null) continue;
            for (int k : kids) {
                if (seen.add(k)) {
                    targets.add(k);
                    queue.add(k);
                }
            }
        }
        if (includeRoot) targets.add(rootPid);
        for (int p : targets) signal(p, OsConstants.SIGTERM);
        long deadline = SystemClock.elapsedRealtime() + 800;
        while (SystemClock.elapsedRealtime() < deadline && anyAlive(targets)) {
            try {
                Thread.sleep(40);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        for (int p : targets) {
            if (new File("/proc/" + p).isDirectory()) signal(p, OsConstants.SIGKILL);
        }
    }

    /** 全系统进程号 → 父进程号。/proc 对所有应用可读，读得到别的进程，但只能给自己 uid 的发信号 */
    private static Map<Integer, Integer> readParents() {
        Map<Integer, Integer> parents = new HashMap<>();
        File[] procs = new File("/proc").listFiles();
        if (procs == null) return parents;
        for (File p : procs) {
            String name = p.getName();
            boolean digits = !name.isEmpty();
            for (int i = 0; i < name.length() && digits; i++) {
                if (!Character.isDigit(name.charAt(i))) digits = false;
            }
            if (!digits) continue;
            // 进程名里可能有空格和括号，所以从最后一个「)」之后开始切
            String stat = readFile(new File(p, "stat"), 2048);
            int close = stat.lastIndexOf(')');
            if (close < 0) continue;
            String[] parts = stat.substring(close + 2).split(" ");
            if (parts.length < 2) continue;
            try {
                parents.put(Integer.parseInt(name), Integer.parseInt(parts[1]));
            } catch (NumberFormatException ignored) {
                // 进程刚退出，文件内容变了
            }
        }
        return parents;
    }

    private static boolean anyAlive(List<Integer> pids) {
        for (int p : pids) {
            if (new File("/proc/" + p).isDirectory()) return true;
        }
        return false;
    }

    private static void signal(int pid, int sig) {
        try {
            Os.kill(pid, sig);
        } catch (ErrnoException ignored) {
            // 已经退出了，或者不是自己的进程
        }
    }

    // ------------------------------------------------------------ 小工具

    private static JSONObject obj(Object... kv) {
        JSONObject o = new JSONObject();
        try {
            for (int i = 0; i + 1 < kv.length; i += 2) o.put(String.valueOf(kv[i]), kv[i + 1]);
        } catch (JSONException e) {
            throw new RuntimeException(e);
        }
        return o;
    }

    private static String need(JSONObject a, String key, String label) {
        String v = a.optString(key, "").trim();
        if (v.isEmpty()) throw new IllegalArgumentException("缺少参数：" + key + "（" + label + "）");
        return v;
    }

    /** 单引号包裹，供拼进 sh 命令行 */
    private static String quote(String s) {
        return "'" + s.replace("'", "'\\''") + "'";
    }

    private static long clamp(long v, long lo, long hi) {
        return Math.max(lo, Math.min(hi, v));
    }

    private static File canonical(File f) {
        try {
            return f.getCanonicalFile();
        } catch (IOException e) {
            return null;
        }
    }

    /** prefix 之内的相对路径才放行，挡住 .. 与绝对路径 */
    private static File safeChild(File base, String rel) {
        if (rel.isEmpty() || rel.startsWith("/") || rel.contains("\\") || rel.indexOf('\0') >= 0) return null;
        for (String part : rel.split("/")) {
            if (part.equals("..")) return null;
        }
        File baseCanon = canonical(base);
        File canon = canonical(new File(base, rel));
        if (baseCanon == null || canon == null) return null;
        if (!canon.getPath().equals(baseCanon.getPath()) && !canon.getPath().startsWith(baseCanon.getPath() + "/")) return null;
        return new File(base, rel);
    }

    private static boolean isSymlink(File f) {
        try {
            StructStat st = Os.lstat(f.getPath());
            return OsConstants.S_ISLNK(st.st_mode);
        } catch (ErrnoException e) {
            return false;
        }
    }

    /** 递归删除；符号链接只删链接本身，不跟进指向的位置 */
    private static boolean deleteTree(File f) {
        if (isSymlink(f)) return f.delete();
        File[] kids = f.listFiles();
        if (kids != null) {
            for (File k : kids) deleteTree(k);
        }
        return !f.exists() || f.delete();
    }

    private static void copy(File from, File to) throws IOException {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private static String readFile(File f, int maxBytes) {
        if (!f.isFile()) return "";
        try (FileInputStream in = new FileInputStream(f)) {
            return readUtf8(in, maxBytes);
        } catch (IOException e) {
            return "";
        }
    }

    private static String readUtf8(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while (out.size() < maxBytes && (n = in.read(buf)) > 0) out.write(buf, 0, n);
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }

    private static void writeUtf8(File f, String text) throws IOException {
        try (OutputStream out = new FileOutputStream(f)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void writeUtf8Quietly(File f, String text) {
        try {
            writeUtf8(f, text);
        } catch (IOException ignored) {
            // 写不下来就只能按「没有退出码」呈现
        }
    }

    private static int readPid(File f) {
        try {
            return Integer.parseInt(readFile(f, 32).trim());
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /** 从字节偏移量读一段文本；尾部被截断的多字节字符留到下次 */
    private static ReadText readTextFrom(File f, long offset, int maxBytes) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            long len = raf.length();
            if (offset >= len) return new ReadText("", offset);
            raf.seek(offset);
            byte[] data = new byte[(int) Math.min(maxBytes, len - offset)];
            raf.readFully(data);
            int complete = TermBuffer.completePrefix(data);
            return new ReadText(new String(data, 0, complete, StandardCharsets.UTF_8), offset + complete);
        }
    }

    /** 跑一条命令并收齐标准输出（标准错误合并进来），返回 {exit, out} */
    private static Capture runCapture(List<String> argv, Map<String, String> env, File cwd, long timeoutMs)
            throws IOException, InterruptedException {
        ProcessBuilder pb = new ProcessBuilder(argv);
        if (env != null) pb.environment().putAll(env);
        if (cwd != null && cwd.isDirectory()) pb.directory(cwd);
        pb.redirectErrorStream(true);
        Process p = pb.start();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        Thread reader = new Thread(() -> {
            byte[] buf = new byte[8192];
            try (InputStream in = p.getInputStream()) {
                int n;
                // 只用来取短输出：封顶 512 KB，超出的部分不读，免得把内存吃光
                while (out.size() < 512 * 1024 && (n = in.read(buf)) > 0) out.write(buf, 0, n);
            } catch (IOException ignored) {
                // 进程被收掉
            }
        }, "polaris-term-capture");
        reader.setDaemon(true);
        reader.start();
        boolean finished = p.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
        if (!finished) {
            p.destroyForcibly();
            reader.join(1000);
            return new Capture(-1, out.toString("UTF-8") + "\n（超时）");
        }
        reader.join(4000);
        return new Capture(p.exitValue(), out.toString("UTF-8"));
    }

    private static int indexOf(byte[] b, int from, int value) {
        for (int i = Math.max(0, from); i < b.length; i++) {
            if (b[i] == (byte) value) return i;
        }
        return -1;
    }

    private static String at(String[] parts, int idx) {
        return idx >= 0 && idx < parts.length ? parts[idx] : "";
    }

    private static int intOr(String[] parts, int idx, int def) {
        try {
            return Integer.parseInt(at(parts, idx).trim());
        } catch (NumberFormatException e) {
            return def;
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02x", b & 0xFF));
        return sb.toString();
    }
}
