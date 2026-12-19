import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';

/**
 * Windows 轻量常驻 GUI/截屏 Worker（Python ctypes + PIL/GDI32/User32）：
 * - 避免在临时 PowerShell 脚本中动态编译 C# P/Invoke 触发 Windows Defender AMSI 误报拦截；
 * - 零第三方 Python 包依赖（仅用标准库 ctypes + Win32 GDI32/GDIPlus/User32）；
 * - 启动后通过 stdin/stdout JSON 行长驻，连续截屏 <120ms；
 * - 若系统未安装 Python，截图自动回退到不含 P/Invoke 的纯 .NET System.Drawing PowerShell 截屏。
 */
const WIN_PY_WORKER = String.raw`
import sys, os, json, time, base64, ctypes
from ctypes import wintypes

sys.stdin.reconfigure(encoding='utf-8')
sys.stdout.reconfigure(encoding='utf-8')

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
gdiplus = ctypes.windll.gdiplus
kernel32 = ctypes.windll.kernel32
ole32 = ctypes.windll.ole32

try:
    user32.SetProcessDPIAware()
except Exception:
    pass

# ---- GDI+ init for JPEG encoding ----
class GdiplusStartupInput(ctypes.Structure):
    _fields_ = [
        ("GdiplusVersion", ctypes.c_uint32),
        ("DebugEventCallback", ctypes.c_void_p),
        ("SuppressBackgroundThread", ctypes.c_int),
        ("SuppressExternalCodecs", ctypes.c_int),
    ]

class GUID(ctypes.Structure):
    _fields_ = [
        ("Data1", ctypes.c_uint32),
        ("Data2", ctypes.c_uint16),
        ("Data3", ctypes.c_uint16),
        ("Data4", ctypes.c_ubyte * 8),
    ]

class EncoderParameter(ctypes.Structure):
    _fields_ = [
        ("Guid", GUID),
        ("NumberOfValues", ctypes.c_uint32),
        ("Type", ctypes.c_uint32),
        ("Value", ctypes.c_void_p),
    ]

class EncoderParameters(ctypes.Structure):
    _fields_ = [
        ("Count", ctypes.c_uint32),
        ("Parameter", EncoderParameter * 1),
    ]

class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_int32), ("biHeight", ctypes.c_int32),
        ("biPlanes", ctypes.c_uint16), ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
        ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_int32), ("biYPelsPerMeter", ctypes.c_int32),
        ("biClrUsed", ctypes.c_uint32), ("biClrImportant", ctypes.c_uint32),
    ]

gp_token = ctypes.c_void_p()
gp_in = GdiplusStartupInput(1, None, 0, 0)
gdiplus.GdiplusStartup(ctypes.byref(gp_token), ctypes.byref(gp_in), None)

# JPEG Encoder CLSID: {557CF401-1A04-11D3-9A73-0000F81EF32E}
CLSID_JPEG = GUID(0x557CF401, 0x1A04, 0x11D3, (ctypes.c_ubyte * 8)(0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E))
# Quality Parameter GUID: {1D5BE4B5-FA4A-452D-9CDD-5DB35105E7EB}
GUID_QUALITY = GUID(0x1D5BE4B5, 0xFA4A, 0x452D, (ctypes.c_ubyte * 8)(0x9C, 0xDD, 0x5D, 0xB3, 0x51, 0x05, 0xE7, 0xEB))

gdiplus.GdipCreateBitmapFromHBITMAP.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
gdiplus.GdipSaveImageToFile.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.POINTER(GUID), ctypes.POINTER(EncoderParameters)]
gdiplus.GdipDisposeImage.argtypes = [ctypes.c_void_p]

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
SRCCOPY = 0x00CC0020
HALFTONE = 4

def take_screenshot(req):
    sx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    sy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    sw = user32.GetSystemMetrics(SM_CXVIRTUALSCREEN)
    sh = user32.GetSystemMetrics(SM_CYVIRTUALSCREEN)
    reg = req.get("region")
    if isinstance(reg, dict):
        rw = int(reg.get("width") or 0)
        rh = int(reg.get("height") or 0)
        if rw > 16 and rh > 16:
            sx = int(reg.get("x") or 0)
            sy = int(reg.get("y") or 0)
            sw, sh = rw, rh
    max_w = int(req.get("width") or 1440)
    max_w = max(320, min(2560, max_w))
    iw, ih = sw, sh
    if iw > max_w:
        ih = max(1, int(round(sh * (max_w / float(sw)))))
        iw = max_w

    pt = POINT()
    user32.GetCursorPos(ctypes.byref(pt))

    hdc_scr = user32.GetDC(0)
    hdc_mem = gdi32.CreateCompatibleDC(hdc_scr)
    hbmp = gdi32.CreateCompatibleBitmap(hdc_scr, iw, ih)
    old_bmp = gdi32.SelectObject(hdc_mem, hbmp)
    if iw != sw or ih != sh:
        gdi32.SetStretchBltMode(hdc_mem, HALFTONE)
        gdi32.StretchBlt(hdc_mem, 0, 0, iw, ih, hdc_scr, sx, sy, sw, sh, SRCCOPY)
    else:
        gdi32.BitBlt(hdc_mem, 0, 0, iw, ih, hdc_scr, sx, sy, SRCCOPY)

    if req.get("showCursor"):
        cx = int(round((pt.x - sx) * (iw / float(max(1, sw)))))
        cy = int(round((pt.y - sy) * (ih / float(max(1, sh)))))
        if 0 <= cx < iw and 0 <= cy < ih:
            pen_w = gdi32.CreatePen(0, 4, 0x00FFFFFF)
            pen_r = gdi32.CreatePen(0, 2, 0x000000FF)
            for pen in (pen_w, pen_r):
                old_p = gdi32.SelectObject(hdc_mem, pen)
                gdi32.MoveToEx(hdc_mem, cx - 12, cy, None)
                gdi32.LineTo(hdc_mem, cx + 13, cy)
                gdi32.MoveToEx(hdc_mem, cx, cy - 12, None)
                gdi32.LineTo(hdc_mem, cx, cy + 13)
                gdi32.SelectObject(hdc_mem, old_p)
            gdi32.DeleteObject(pen_w)
            gdi32.DeleteObject(pen_r)

    gdi32.SelectObject(hdc_mem, old_bmp)
    gp_bmp = ctypes.c_void_p()
    status = gdiplus.GdipCreateBitmapFromHBITMAP(hbmp, None, ctypes.byref(gp_bmp))
    gdi32.DeleteObject(hbmp)
    gdi32.DeleteDC(hdc_mem)
    user32.ReleaseDC(0, hdc_scr)
    if status != 0 or not gp_bmp.value:
        raise RuntimeError(f"GDI+ 位图创建失败 ({status})")

    tmp_jpg = os.path.join(req.get("_tmpDir") or ".", f"shot_{os.getpid()}_{int(time.time()*1000)}.jpg")
    qual = ctypes.c_ulong(80)
    ep = EncoderParameters()
    ep.Count = 1
    ep.Parameter[0].Guid = GUID_QUALITY
    ep.Parameter[0].NumberOfValues = 1
    ep.Parameter[0].Type = 4 # EncoderParameterValueTypeLong
    ep.Parameter[0].Value = ctypes.addressof(qual)
    try:
        st2 = gdiplus.GdipSaveImageToFile(gp_bmp, tmp_jpg, ctypes.byref(CLSID_JPEG), ctypes.byref(ep))
        gdiplus.GdipDisposeImage(gp_bmp)
        if st2 != 0:
            raise RuntimeError(f"JPEG 编码失败 ({st2})")
        with open(tmp_jpg, "rb") as f:
            b64 = base64.b64encode(f.read()).decode("ascii")
    finally:
        try:
            os.remove(tmp_jpg)
        except Exception:
            pass

    return {
        "ok": True,
        "jpegBase64": b64,
        "screenLeft": sx,
        "screenTop": sy,
        "screenWidth": sw,
        "screenHeight": sh,
        "imageWidth": iw,
        "imageHeight": ih,
        "cursorX": pt.x,
        "cursorY": pt.y,
    }

# ---- Window enumeration & focus ----
psapi = ctypes.windll.psapi
EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

def get_proc_name(pid):
    h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(512)
        sz = ctypes.c_uint32(512)
        if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(sz)):
            return os.path.splitext(os.path.basename(buf.value))[0]
        return ""
    finally:
        kernel32.CloseHandle(h)

def list_windows():
    fg = user32.GetForegroundWindow()
    out = []
    def cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.strip()
        if not title:
            return True
        r = RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(r)):
            return True
        w, h = r.right - r.left, r.bottom - r.top
        if w < 40 or h < 40:
            return True
        pid = ctypes.c_uint32(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        out.append({
            "hwnd": int(hwnd),
            "title": title,
            "processName": get_proc_name(pid.value),
            "x": r.left, "y": r.top, "width": w, "height": h,
            "active": int(hwnd) == int(fg),
        })
        return True
    user32.EnumWindows(EnumWindowsProc(cb), 0)
    return out

def focus_hwnd(hwnd):
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)
    user32.SetForegroundWindow(hwnd)

# ---- Input (mouse, keyboard, unicode clipboard paste) ----
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_WHEEL = 0x0800
KEYEVENTF_KEYUP = 0x0002
CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

VK = {
    'ctrl':0x11, 'control':0x11, 'alt':0x12, 'shift':0x10, 'win':0x5B, 'meta':0x5B, 'cmd':0x5B,
    'enter':0x0D, 'return':0x0D, 'tab':0x09, 'esc':0x1B, 'escape':0x1B, 'space':0x20,
    'backspace':0x08, 'bs':0x08, 'delete':0x2E, 'del':0x2E, 'insert':0x2D,
    'home':0x24, 'end':0x23, 'pageup':0x21, 'pgup':0x21, 'pagedown':0x22, 'pgdn':0x22,
    'up':0x26, 'down':0x28, 'left':0x25, 'right':0x27,
    'f1':0x70, 'f2':0x71, 'f3':0x72, 'f4':0x73, 'f5':0x74, 'f6':0x75,
    'f7':0x76, 'f8':0x77, 'f9':0x78, 'f10':0x79, 'f11':0x7A, 'f12':0x7B,
}

def resolve_vk(k):
    low = k.strip().lower()
    if low in VK:
        return VK[low]
    if len(low) == 1:
        ch = ord(low.upper())
        if (48 <= ch <= 57) or (65 <= ch <= 90):
            return ch
    raise ValueError(f"不支持的按键：{k}")

def press_hotkey(combo):
    parts = [p.strip() for p in str(combo or "").split("+") if p.strip()]
    if not parts:
        raise ValueError("缺少按键组合")
    vks = [resolve_vk(p) for p in parts]
    for v in vks:
        user32.keybd_event(v, 0, 0, 0)
        time.sleep(0.015)
    for v in reversed(vks):
        user32.keybd_event(v, 0, KEYEVENTF_KEYUP, 0)
        time.sleep(0.015)

kernel32.GlobalAlloc.restype = ctypes.c_void_p
kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
user32.GetClipboardData.restype = ctypes.c_void_p

def set_clipboard_text(text):
    data = (text + "\0").encode("utf-16-le")
    if not user32.OpenClipboard(0):
        raise RuntimeError("无法打开系统剪贴板")
    try:
        user32.EmptyClipboard()
        h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
        ptr = kernel32.GlobalLock(h)
        ctypes.memmove(ptr, data, len(data))
        kernel32.GlobalUnlock(h)
        user32.SetClipboardData(CF_UNICODETEXT, h)
    finally:
        user32.CloseClipboard()

def get_clipboard_text():
    if not user32.IsClipboardFormatAvailable(CF_UNICODETEXT):
        return None
    if not user32.OpenClipboard(0):
        return None
    try:
        h = user32.GetClipboardData(CF_UNICODETEXT)
        if not h:
            return None
        ptr = kernel32.GlobalLock(h)
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(h)
    finally:
        user32.CloseClipboard()

def type_unicode(text):
    prev = get_clipboard_text()
    set_clipboard_text(text)
    time.sleep(0.03)
    press_hotkey("ctrl+v")
    time.sleep(0.05)
    if prev is not None:
        try:
            set_clipboard_text(prev)
        except Exception:
            pass

def exec_action(a):
    t = str(a.get("type") or "")
    if t == "move":
        user32.SetCursorPos(int(a["x"]), int(a["y"]))
    elif t == "click":
        user32.SetCursorPos(int(a["x"]), int(a["y"]))
        time.sleep(0.025)
        user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        time.sleep(0.02)
        user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    elif t == "double_click":
        user32.SetCursorPos(int(a["x"]), int(a["y"]))
        time.sleep(0.025)
        for _ in range(2):
            user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
            time.sleep(0.02)
            user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
            time.sleep(0.04)
    elif t == "right_click":
        user32.SetCursorPos(int(a["x"]), int(a["y"]))
        time.sleep(0.025)
        user32.mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, 0)
        time.sleep(0.02)
        user32.mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, 0)
    elif t == "drag":
        x1, y1 = int(a["x"]), int(a["y"])
        x2, y2 = int(a["toX"]), int(a["toY"])
        user32.SetCursorPos(x1, y1)
        time.sleep(0.03)
        user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
        for s in range(1, 11):
            nx = int(round(x1 + (x2 - x1) * (s / 10.0)))
            ny = int(round(y1 + (y2 - y1) * (s / 10.0)))
            user32.SetCursorPos(nx, ny)
            time.sleep(0.018)
        user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    elif t == "scroll":
        if "x" in a and "y" in a and a["x"] is not None and a["y"] is not None:
            user32.SetCursorPos(int(a["x"]), int(a["y"]))
            time.sleep(0.02)
        delta = int(a.get("delta") if a.get("delta") is not None else -360)
        user32.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, 0)
    elif t == "type":
        type_unicode(str(a.get("text") or ""))
    elif t == "hotkey":
        press_hotkey(str(a.get("keys") or ""))
    elif t == "focus_window":
        if a.get("hwnd"):
            focus_hwnd(int(a["hwnd"]))
        elif str(a.get("title") or "").strip():
            needle = str(a["title"]).strip().lower()
            wins = list_windows()
            hit = next((w for w in wins if needle in w["title"].lower() or needle in w["processName"].lower()), None)
            if not hit:
                raise ValueError(f"未找到包含 '{a['title']}' 的窗口")
            focus_hwnd(hit["hwnd"])
        else:
            raise ValueError("focus_window 需要提供 title 或 hwnd")
    elif t == "wait":
        ms = max(10, min(10000, int(a.get("ms") or 200)))
        time.sleep(ms / 1000.0)
    else:
        raise ValueError(f"不支持的 GUI 动作：{t}")

print('{"ready":true}', flush=True)

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req_id = ""
    try:
        req = json.loads(line)
        req_id = str(req.get("id") or "")
        op = str(req.get("op") or "")
        if op == "screenshot":
            r = take_screenshot(req)
            r["id"] = req_id
            print(json.dumps(r, ensure_ascii=False), flush=True)
        elif op == "windows":
            print(json.dumps({"id": req_id, "ok": True, "windows": list_windows()}, ensure_ascii=False), flush=True)
        elif op == "act":
            cnt = 0
            for act in (req.get("actions") or []):
                exec_action(act)
                cnt += 1
                time.sleep(0.025)
            out = {"id": req_id, "ok": True, "executed": cnt}
            if req.get("screenshotAfter"):
                out["screenshot"] = take_screenshot(req)
            print(json.dumps(out, ensure_ascii=False), flush=True)
        else:
            raise ValueError(f"未知操作：{op}")
    except Exception as e:
        print(json.dumps({"id": req_id, "ok": False, "error": str(e)}, ensure_ascii=False), flush=True)
`;

export function mapCoord(x, y, mode, lastMeta) {
  const m = mode || 'image';
  const left = lastMeta?.screenLeft ?? 0;
  const top = lastMeta?.screenTop ?? 0;
  const sw = lastMeta?.screenWidth ?? 1920;
  const sh = lastMeta?.screenHeight ?? 1080;
  const iw = lastMeta?.imageWidth ?? sw;
  const ih = lastMeta?.imageHeight ?? sh;

  if (m === 'screen') return { x: Math.round(x), y: Math.round(y) };
  if (m === 'normalized') {
    return {
      x: Math.round(left + (Math.max(0, Math.min(1000, x)) / 1000) * sw),
      y: Math.round(top + (Math.max(0, Math.min(1000, y)) / 1000) * sh),
    };
  }
  return {
    x: Math.round(left + (x / Math.max(1, iw)) * sw),
    y: Math.round(top + (y / Math.max(1, ih)) * sh),
  };
}

/** 兜底纯 .NET 截屏（无任何 P/Invoke，不触发 Defender AMSI；当系统无 Python 时自动回退） */
async function screenshotWindowsFallbackPs(width = 1440) {
  const dir = path.join(tmpdir(), 'polaris-phone-shot');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `shot-${process.pid}-${randomBytes(4).toString('hex')}.ps1`);
  const script = `param([int]$Width = ${width})
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$sw = $b.Width; $sh = $b.Height
$iw = $sw; $ih = $sh
if ($iw -gt $Width) { $ih = [int]($sh * $Width / $sw); $iw = $Width }
$src = New-Object System.Drawing.Bitmap $sw, $sh
$g = [System.Drawing.Graphics]::FromImage($src)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $src.Size)
$g.Dispose()
$bmp = $src
if ($iw -ne $sw -or $ih -ne $sh) {
  $bmp = New-Object System.Drawing.Bitmap $iw, $ih
  $g2 = [System.Drawing.Graphics]::FromImage($bmp)
  $g2.DrawImage($src, 0, 0, $iw, $ih)
  $g2.Dispose(); $src.Dispose()
}
$ms = New-Object System.IO.MemoryStream
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality, [long]80)
$bmp.Save($ms, $codec, $ep)
$bmp.Dispose()
$bytes = $ms.ToArray()
$s = [Console]::OpenStandardOutput()
$s.Write($bytes, 0, $bytes.Length)
`;
  await writeFile(file, '\ufeff' + script, 'utf8');
  try {
    const buf = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks = [];
      const errs = [];
      child.stdout.on('data', (c) => chunks.push(c));
      child.stderr.on('data', (c) => errs.push(c));
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error('截屏超时'));
      }, 20_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const out = Buffer.concat(chunks);
        if (code !== 0 || out.length < 100) return reject(new Error(`截屏失败（退出码 ${code}）`));
        resolve(out);
      });
    });
    return {
      buf,
      meta: { screenLeft: 0, screenTop: 0, screenWidth: width, screenHeight: 0, imageWidth: width, imageHeight: 0, cursorX: 0, cursorY: 0 },
    };
  } finally {
    await unlink(file).catch(() => {});
  }
}

async function screenshotMac(width = 1440) {
  const tag = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const file = path.join(tmpdir(), `polaris-phone-shot-${tag}.jpg`);
  await new Promise((resolve, reject) => {
    const child = spawn('screencapture', ['-x', '-t', 'jpg', file], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`screencapture 退出码 ${code}`))));
  });
  try {
    if (width && width < 2560) {
      await new Promise((resolve) => {
        const rs = spawn('sips', ['--resampleWidth', String(width), file], { stdio: 'ignore' });
        rs.on('error', resolve);
        rs.on('close', resolve);
      });
    }
    const buf = await readFile(file);
    return {
      buf,
      meta: { screenLeft: 0, screenTop: 0, screenWidth: width, screenHeight: 0, imageWidth: width, imageHeight: 0, cursorX: 0, cursorY: 0 },
    };
  } finally {
    await unlink(file).catch(() => {});
  }
}

function findPythonExe() {
  const candidates = [
    process.env.POLARIS_PYTHON,
    'python',
    'python3',
    'C:\\Program Files\\PyManager\\python.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.includes('\\') || c.includes('/')) {
      if (existsSync(c)) return c;
    } else {
      return c;
    }
  }
  return 'python';
}

export function createGuiController({ killTree }) {
  let worker = null;
  let workerFile = null;
  let workerDir = null;
  let workerReady = null;
  let pending = new Map();
  let lineBuf = '';
  let lastMeta = {
    screenLeft: 0,
    screenTop: 0,
    screenWidth: 1920,
    screenHeight: 1080,
    imageWidth: 1440,
    imageHeight: 810,
    cursorX: 0,
    cursorY: 0,
  };

  async function ensureWinWorker() {
    if (worker && !worker.killed && worker.exitCode === null && workerReady) {
      await workerReady;
      return worker;
    }
    workerDir = path.join(tmpdir(), 'polaris-phone-gui');
    await mkdir(workerDir, { recursive: true });
    workerFile = path.join(workerDir, `gui-worker-${process.pid}-${randomBytes(4).toString('hex')}.py`);
    await writeFile(workerFile, WIN_PY_WORKER, 'utf8');

    const py = findPythonExe();
    const child = spawn(py, ['-u', workerFile], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    worker = child;
    lineBuf = '';
    const errChunks = [];

    let readyResolve;
    let readyReject;
    let settledReady = false;
    workerReady = new Promise((res, rej) => {
      readyResolve = (v) => {
        if (!settledReady) {
          settledReady = true;
          res(v);
        }
      };
      readyReject = (e) => {
        if (!settledReady) {
          settledReady = true;
          rej(e);
        }
      };
    });
    const readyTimer = setTimeout(() => {
      readyReject(new Error('GUI 工作进程启动超时'));
    }, 15_000);

    child.stderr.on('data', (c) => {
      if (errChunks.length < 16) errChunks.push(c);
    });
    child.stdout.on('data', (chunk) => {
      lineBuf += chunk.toString('utf8');
      for (;;) {
        const nl = lineBuf.indexOf('\n');
        if (nl < 0) break;
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.ready) {
          clearTimeout(readyTimer);
          readyResolve();
          continue;
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(msg.error || 'GUI 操作失败'));
        }
      }
    });
    const cleanup = (reason) => {
      clearTimeout(readyTimer);
      readyReject(new Error(reason));
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      pending.clear();
      if (worker === child) {
        worker = null;
        workerReady = null;
      }
      if (workerFile) {
        const f = workerFile;
        workerFile = null;
        unlink(f).catch(() => {});
      }
    };
    child.on('error', (e) => cleanup(`无法启动 GUI 工作进程（需 Python 3）：${e.message}`));
    child.on('close', (code) => {
      const stderr = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 240);
      cleanup(`GUI 工作进程已退出（退出码 ${code}）${stderr ? `：${stderr}` : ''}`);
    });

    await workerReady;
    return child;
  }

  async function callWin(payload, timeoutMs = 25_000) {
    const child = await ensureWinWorker();
    const id = randomBytes(6).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('GUI 操作超时'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ ...payload, id, _tmpDir: workerDir }) + '\n');
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  }

  async function screenshot({ width = 1440, region = null, showCursor = false } = {}) {
    if (WIN) {
      try {
        const r = await callWin({ op: 'screenshot', width, region, showCursor }, 20_000);
        const buf = Buffer.from(r.jpegBase64, 'base64');
        const meta = {
          screenLeft: Number(r.screenLeft ?? 0),
          screenTop: Number(r.screenTop ?? 0),
          screenWidth: Number(r.screenWidth ?? 0),
          screenHeight: Number(r.screenHeight ?? 0),
          imageWidth: Number(r.imageWidth ?? 0),
          imageHeight: Number(r.imageHeight ?? 0),
          cursorX: Number(r.cursorX ?? 0),
          cursorY: Number(r.cursorY ?? 0),
        };
        if (!region) lastMeta = meta;
        return { buf, meta };
      } catch {
        // 系统未安装 Python 时自动回退到纯 .NET PowerShell 截屏
        return screenshotWindowsFallbackPs(width);
      }
    }
    if (MAC) {
      return screenshotMac(width);
    }
    throw new Error('当前操作系统暂不支持桌面截屏');
  }

  async function listWindows() {
    if (WIN) {
      const r = await callWin({ op: 'windows' }, 10_000);
      return Array.isArray(r.windows) ? r.windows : [];
    }
    throw new Error('当前操作系统暂不支持窗口枚举');
  }

  async function act({ actions, coordMode = 'image', screenshotAfter = false, width = 1440, showCursor = true }) {
    if (!WIN) throw new Error('当前操作系统暂不支持桌面 GUI 操控');
    if (!Array.isArray(actions) || !actions.length) throw new Error('缺少 actions');
    if (actions.length > 30) throw new Error('单次 batch 最多执行 30 个动作');
    const mapped = actions.map((a) => {
      const out = { ...a };
      const mode = a.coordMode || coordMode;
      if (typeof a.x === 'number' && typeof a.y === 'number') {
        const pt = mapCoord(a.x, a.y, mode, lastMeta);
        out.x = pt.x;
        out.y = pt.y;
      }
      if (typeof a.toX === 'number' && typeof a.toY === 'number') {
        const pt2 = mapCoord(a.toX, a.toY, mode, lastMeta);
        out.toX = pt2.x;
        out.toY = pt2.y;
      }
      return out;
    });
    const r = await callWin({ op: 'act', actions: mapped, screenshotAfter, width, showCursor }, 35_000);
    let shot = null;
    if (r.screenshot?.jpegBase64) {
      const meta = {
        screenLeft: Number(r.screenshot.screenLeft ?? 0),
        screenTop: Number(r.screenshot.screenTop ?? 0),
        screenWidth: Number(r.screenshot.screenWidth ?? 0),
        screenHeight: Number(r.screenshot.screenHeight ?? 0),
        imageWidth: Number(r.screenshot.imageWidth ?? 0),
        imageHeight: Number(r.screenshot.imageHeight ?? 0),
        cursorX: Number(r.screenshot.cursorX ?? 0),
        cursorY: Number(r.screenshot.cursorY ?? 0),
      };
      lastMeta = meta;
      shot = { jpegBase64: r.screenshot.jpegBase64, meta };
    }
    return { ok: true, executed: r.executed ?? mapped.length, screenshot: shot };
  }

  function dispose() {
    if (worker) {
      try {
        worker.stdin?.end();
        killTree(worker);
      } catch {
        // ignore
      }
      worker = null;
      workerReady = null;
    }
    if (workerFile) {
      const f = workerFile;
      workerFile = null;
      unlink(f).catch(() => {});
    }
  }

  return { screenshot, listWindows, act, dispose };
}
