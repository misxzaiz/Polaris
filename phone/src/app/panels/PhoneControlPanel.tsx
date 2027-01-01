/**
 * 手机控制中枢可视化可交互面板（v3.0）：
 * 1. remote   — 电量环/网络、后台保活开关、手电筒+SOS、实时音量/亮度滑块、波形震动交互垫
 * 2. sensors  — Canvas 动态罗盘+气泡水平仪、光照/气压/步数、分贝仪+十二平均律调音器、二维码识别
 * 3. schedule — 快捷倒计时/闹钟/离线定时提醒列表、快启应用/分享、SAF 手机文件夹可视化编辑器
 * 4. auto     — 无障碍 Phone Use 可视化控件树与手势遥控、全局悬浮球开关、NFC 碰一碰自动化规则
 * 5. notifs   — 通知雷达实时流、验证码高亮一键复制、微信/支付宝账单自动识别与一键/自动入账
 */
import { useEffect, useRef, useState } from 'react';
import {
  VIBRATE_PRESETS,
  azimuthToCompass,
  freqToMusicalNote,
  parseNotificationIntel,
  type NfcRule,
  type RawNotificationItem,
} from '../../core/phone-control.ts';
import type { ActionMacro } from '../../core/macros.ts';
import { newId } from '../../core/sessions.ts';
import { app } from '../controller.ts';
import { useStore } from '../store.ts';
import { usePanelVisible } from '../usePanelVisible.ts';
import { Button, Toggle } from '../ui.tsx';

type TabId = 'remote' | 'sensors' | 'schedule' | 'auto' | 'notifs';

interface SensorSample {
  azimuth?: number;
  pitch?: number;
  roll?: number;
  lux?: number;
  hpa?: number;
  steps?: number;
}

interface AudioSample {
  db: number;
  peak: number;
  hz: number;
}

/** 60fps Canvas 动态罗盘 + 气泡水平仪 */
function CompassLevelCanvas({ azimuth = 0, pitch = 0, roll = 0 }: { azimuth?: number; pitch?: number; roll?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = 280, H = 156;
    cv.width = W * dpr;
    cv.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cs = getComputedStyle(document.documentElement);
    const border = cs.getPropertyValue('--border').trim() || '#ccc';
    const text = cs.getPropertyValue('--text').trim() || '#222';
    const muted = cs.getPropertyValue('--muted').trim() || '#777';
    const accent = cs.getPropertyValue('--accent').trim() || '#4f5bff';
    const ok = cs.getPropertyValue('--ok').trim() || '#1f9a62';
    const danger = cs.getPropertyValue('--danger').trim() || '#dc3d43';

    ctx.clearRect(0, 0, W, H);

    // 左半：罗盘
    const cx1 = 76, cy1 = 78, r1 = 56;
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx1, cy1, r1, 0, Math.PI * 2);
    ctx.stroke();

    ctx.save();
    ctx.translate(cx1, cy1);
    ctx.rotate((-azimuth * Math.PI) / 180);
    ctx.fillStyle = danger;
    ctx.beginPath();
    ctx.moveTo(0, -r1 + 10);
    ctx.lineTo(-6, 4);
    ctx.lineTo(6, 4);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = muted;
    ctx.beginPath();
    ctx.moveTo(0, r1 - 10);
    ctx.lineTo(-5, 4);
    ctx.lineTo(5, 4);
    ctx.closePath();
    ctx.fill();
    ctx.font = 'bold 10px system-ui';
    ctx.fillStyle = danger;
    ctx.textAlign = 'center';
    ctx.fillText('N', 0, -r1 + 9);
    ctx.restore();

    ctx.fillStyle = text;
    ctx.font = 'bold 11px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(azimuth)}° ${azimuthToCompass(azimuth)}`, cx1, H - 6);

    // 右半：气泡水平仪
    const cx2 = 206, cy2 = 78, r2 = 56;
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx2, cy2, r2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx2, cy2, 16, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx2 - r2, cy2);
    ctx.lineTo(cx2 + r2, cy2);
    ctx.moveTo(cx2, cy2 - r2);
    ctx.lineTo(cx2, cy2 + r2);
    ctx.stroke();

    const bx = cx2 + Math.max(-42, Math.min(42, (roll / 45) * 42));
    const by = cy2 + Math.max(-42, Math.min(42, (pitch / 45) * 42));
    const levelOk = Math.abs(pitch) < 3 && Math.abs(roll) < 3;
    ctx.fillStyle = levelOk ? ok : accent;
    ctx.beginPath();
    ctx.arc(bx, by, 10, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = text;
    ctx.fillText(`水平 ${pitch.toFixed(1)}° / ${roll.toFixed(1)}°`, cx2, H - 6);
  }, [azimuth, pitch, roll]);

  return <canvas ref={ref} className="pp-pc-canvas" />;
}

export function PhoneControlPanel({ initialData, visible = true }: { initialData?: Record<string, unknown>; visible?: boolean } = {}): React.JSX.Element {
  // P4 可见性契约：隐藏（收起/切后台/非活跃页签）时 1.1s 传感器轮询停摆，恢复继续
  const panelVisible = usePanelVisible(visible);
  const panelProps = useStore(app.store, (s) => s.panelProps);
  const effectiveProps = initialData ?? panelProps;
  const device = useStore(app.store, (s) => s.device);
  const phonePrefs = useStore(app.store, (s) => s.phonePrefs);
  const liveNotifs = useStore(app.store, (s) => s.recentNotifications);
  const lastNfc = useStore(app.store, (s) => s.lastNfcTag);
  const crossAppTask = useStore(app.store, (s) => s.crossAppTask);

  const initTab = (effectiveProps?.tab as TabId | undefined) ?? 'remote';
  const [tab, setTab] = useState<TabId>(initTab);

  // Remote state
  const [torchOn, setTorchOn] = useState(false);
  const [battery, setBattery] = useState<{ percent: number; charging?: boolean; tempC?: number; plugged?: string } | null>(null);
  const [net, setNet] = useState<{ online: boolean; type: string } | null>(null);
  const [vol, setVol] = useState<{ music: number; ring: number; alarm: number; ringerMode?: string }>({ music: 50, ring: 50, alarm: 70 });
  const [bright, setBright] = useState<{ percent: number; auto: boolean }>({ percent: 60, auto: true });
  const [bgRunning, setBgRunning] = useState(false);
  const [batteryOptIgnoring, setBatteryOptIgnoring] = useState<boolean | null>(null);
  const [vibPulse, setVibPulse] = useState('');

  // Sensors & Audio state
  const [sensor, setSensor] = useState<SensorSample>({});
  const [sensorLive, setSensorLive] = useState(false);
  const [audio, setAudio] = useState<AudioSample | null>(null);
  const [audioBusy, setAudioBusy] = useState(false);
  const [qrResult, setQrResult] = useState('');
  const qrInputRef = useRef<HTMLInputElement>(null);

  // Schedule & Files state
  const [remTitle, setRemTitle] = useState('');
  const [remMins, setRemMins] = useState('15');
  const [reminders, setReminders] = useState<Array<{ id: number; title: string; text: string; at: number }>>([]);
  const [launchQuery, setLaunchQuery] = useState('');
  const [shareText, setShareText] = useState('');
  const [safFiles, setSafFiles] = useState<Array<{ docId: string; name: string; size: number; dir: boolean }>>([]);
  const [safUri, setSafUri] = useState('');
  const [editFile, setEditFile] = useState<{ name: string; text: string } | null>(null);
  const [newFileName, setNewFileName] = useState('');

  // Automate & NFC state
  const [a11y, setA11y] = useState<{ enabled: boolean; package: string }>({ enabled: false, package: '' });
  const [overlay, setOverlay] = useState<{ permission: boolean; running: boolean }>({ permission: false, running: false });
  const [nfcStatus, setNfcStatus] = useState<{ supported: boolean; enabled: boolean }>({ supported: false, enabled: false });
  const [vdStatus, setVdStatus] = useState<{
    androidSupported: boolean;
    localAdbReady?: boolean;
    localAdbPaired?: boolean;
    shizukuInstalled: boolean;
    shizukuRunning?: boolean;
    shizukuAuthorized?: boolean;
    privilegedReady?: boolean;
    backend?: string;
    active?: boolean;
    displayId?: number;
    width?: number;
    height?: number;
    currentPackage?: string;
    mode: string;
    hint: string;
  } | null>(null);
  const [localAdb, setLocalAdb] = useState<{
    supported: boolean;
    paired: boolean;
    daemonAlive: boolean;
    daemonUid?: number;
    pairingPort?: number;
    connectPort?: number;
    state: string;
    hint: string;
    romTip?: string;
    lastError?: string;
  } | null>(null);
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [pairPortInput, setPairPortInput] = useState('');
  const [connectPortInput, setConnectPortInput] = useState('');
  const [showManualAdb, setShowManualAdb] = useState(false);
  const [adbBusy, setAdbBusy] = useState(false);
  const [adbDiag, setAdbDiag] = useState<Array<{ name: string; ok: boolean; detail: string }>>([]);
  const [adbLastMsg, setAdbLastMsg] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [vdLaunchQuery, setVdLaunchQuery] = useState('');
  const [vdShot, setVdShot] = useState('');
  const [macros, setMacros] = useState<ActionMacro[]>([]);
  const [macroName, setMacroName] = useState('');
  const [macroRunningId, setMacroRunningId] = useState('');
  const [uiNodes, setUiNodes] = useState<Array<{ ref?: number; text?: string; desc?: string; cls?: string; cx: number; cy: number; clickable?: boolean; editable?: boolean }>>([]);
  const [a11yShot, setA11yShot] = useState<string>('');
  const [a11yInputTxt, setA11yInputTxt] = useState('');
  const [nfcRules, setNfcRules] = useState<NfcRule[]>([]);
  const [ruleLabel, setRuleLabel] = useState('');
  const [rulePrompt, setRulePrompt] = useState('');

  // Notifs state
  const [notifEnabled, setNotifEnabled] = useState(false);
  const [notifs, setNotifs] = useState<RawNotificationItem[]>([]);

  useEffect(() => {
    if (effectiveProps?.tab) setTab(effectiveProps.tab as TabId);
  }, [effectiveProps]);

  const safeCall = async <T,>(action: string, args?: Record<string, unknown>, silent = false): Promise<T | null> => {
    try {
      return await app.phoneNative<T>(action, args);
    } catch (e) {
      if (!silent) app.toast(e instanceof Error ? e.message : String(e), 'error');
      return null;
    }
  };

  // 加载当前 Tab 数据
  const refreshRemote = async (): Promise<void> => {
    const [b, n, v, br, bg, bo] = await Promise.all([
      safeCall<{ percent: number; charging?: boolean; tempC?: number; plugged?: string }>('battery.info', {}, true),
      safeCall<{ online: boolean; type: string }>('network.info', {}, true),
      safeCall<{ music: number; ring: number; alarm: number; ringerMode?: string }>('volume.get', {}, true),
      safeCall<{ percent: number; auto: boolean }>('brightness.get', {}, true),
      safeCall<{ running: boolean }>('bg.keepalive', {}, true),
      safeCall<{ ignoring: boolean }>('bg.battery_opt_status', {}, true),
    ]);
    if (b) setBattery(b);
    if (n) setNet(n);
    if (v) setVol(v);
    if (br) setBright(br);
    if (bg) setBgRunning(bg.running);
    if (bo) setBatteryOptIgnoring(bo.ignoring);
  };

  const refreshSchedule = async (): Promise<void> => {
    const r = await safeCall<{ items: Array<{ id: number; title: string; text: string; at: number }> }>('reminder.list', {}, true);
    if (r?.items) setReminders(r.items);
    const f = await safeCall<{ uri: string; files: Array<{ docId: string; name: string; size: number; dir: boolean }> }>('saf.list', {}, true);
    if (f) {
      setSafUri(f.uri);
      setSafFiles(f.files || []);
    }
  };

  const refreshAuto = async (): Promise<void> => {
    const [a, o, n, bo, vd, ladb] = await Promise.all([
      safeCall<{ enabled: boolean; package: string }>('a11y.status', {}, true),
      safeCall<{ permission: boolean; running: boolean }>('overlay.status', {}, true),
      safeCall<{ supported: boolean; enabled: boolean }>('nfc.status', {}, true),
      safeCall<{ ignoring: boolean }>('bg.battery_opt_status', {}, true),
      safeCall<NonNullable<typeof vdStatus>>('vd.status', {}, true),
      safeCall<NonNullable<typeof localAdb>>('local_adb.status', {}, true),
    ]);
    if (a) setA11y(a);
    if (o) setOverlay(o);
    if (n) setNfcStatus(n);
    if (bo) setBatteryOptIgnoring(bo.ignoring);
    if (vd) setVdStatus(vd);
    if (ladb) setLocalAdb(ladb);
    if (adbDiag.length > 0) {
      const dg = await safeCall<{ checks?: Array<{ name: string; ok: boolean; detail: string }> }>('local_adb.diagnose', {}, true);
      if (dg?.checks) setAdbDiag(dg.checks);
    }
    setNfcRules(await app.getNfcRules());
    setMacros(await app.listActionMacros());
  };

  const refreshNotifs = async (): Promise<void> => {
    const r = await safeCall<{ enabled: boolean; items: RawNotificationItem[] }>('notif.list', { limit: 40 }, true);
    if (r) {
      setNotifEnabled(r.enabled);
      setNotifs(r.items || []);
    }
  };

  useEffect(() => {
    if (tab === 'remote') void refreshRemote();
    else if (tab === 'schedule') void refreshSchedule();
    else if (tab === 'auto') void refreshAuto();
    else if (tab === 'notifs') void refreshNotifs();
  }, [tab]);

  useEffect(() => {
    const onMacrosChanged = (): void => {
      void app.listActionMacros().then(setMacros);
    };
    window.addEventListener('polaris:macros-changed', onMacrosChanged);
    return () => window.removeEventListener('polaris:macros-changed', onMacrosChanged);
  }, []);

  // 合并原生实时推送的通知
  const mergedNotifs = (() => {
    const seen = new Set<string>();
    const out: RawNotificationItem[] = [];
    for (const it of [...liveNotifs, ...notifs]) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        out.push(it);
      }
    }
    return out;
  })();

  // 实时传感器轮询（Android 原生优先，浏览器自动监听 DeviceOrientationEvent 回落）
  useEffect(() => {
    // P4：面板不可见（收起/切后台/非活跃页签）不轮询，恢复后立即读一次追平
    if (tab !== 'sensors' || !sensorLive || !panelVisible) return;
    let alive = true;
    const onOrient = (e: DeviceOrientationEvent): void => {
      if (!alive) return;
      setSensor((prev) => ({
        ...prev,
        azimuth: typeof e.alpha === 'number' ? Math.round((360 - e.alpha) % 360) : prev.azimuth,
        pitch: typeof e.beta === 'number' ? Number(e.beta.toFixed(1)) : prev.pitch,
        roll: typeof e.gamma === 'number' ? Number(e.gamma.toFixed(1)) : prev.roll,
      }));
    };
    window.addEventListener('deviceorientation', onOrient);
    const poll = async (): Promise<void> => {
      const r = await safeCall<SensorSample>('sensors.read', {}, true);
      if (alive && r) setSensor(r);
    };
    void poll();
    const iv = window.setInterval(() => void poll(), 1100);
    return () => {
      alive = false;
      window.removeEventListener('deviceorientation', onOrient);
      window.clearInterval(iv);
    };
  }, [tab, sensorLive, panelVisible]);

  const sampleAudioNow = async (): Promise<void> => {
    setAudioBusy(true);
    try {
      const native = await safeCall<AudioSample>('audio.level', {}, true);
      if (native) {
        setAudio(native);
        return;
      }
      // 浏览器 Web Audio 回落采样 350ms
      if (!navigator.mediaDevices?.getUserMedia) {
        app.toast('当前环境不支持麦克风采样', 'error');
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      try {
        const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        const ctx = new AC();
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 2048;
        src.connect(analyser);
        await new Promise((r) => setTimeout(r, 320));
        const buf = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(buf);
        let sumSq = 0;
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          sumSq += buf[i] * buf[i];
          if (Math.abs(buf[i]) > peak) peak = Math.abs(buf[i]);
        }
        const rms = Math.sqrt(sumSq / buf.length);
        const db = rms > 1e-5 ? Math.max(0, Math.min(120, 20 * Math.log10(rms) + 96)) : 0;
        let hz = 0;
        if (rms > 0.01) {
          const minLag = Math.floor(ctx.sampleRate / 1050);
          const maxLag = Math.floor(ctx.sampleRate / 65);
          let bestCorr = 0;
          let bestLag = 0;
          for (let lag = minLag; lag <= maxLag; lag++) {
            let corr = 0;
            for (let i = 0; i < 512; i++) corr += buf[i] * buf[i + lag];
            if (corr > bestCorr) {
              bestCorr = corr;
              bestLag = lag;
            }
          }
          if (bestLag > 0 && bestCorr > sumSq * 0.1) hz = ctx.sampleRate / bestLag;
        }
        setAudio({ db: Number(db.toFixed(1)), peak: Math.round(peak * 100), hz: Number(hz.toFixed(1)) });
        await ctx.close();
      } finally {
        stream.getTracks().forEach((t) => t.stop());
      }
    } catch (e) {
      app.toast(`采样失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setAudioBusy(false);
    }
  };

  const handleQrFile = async (file: File): Promise<void> => {
    const BD = (window as unknown as { BarcodeDetector?: new (opts?: { formats?: string[] }) => { detect(img: ImageBitmap): Promise<Array<{ rawValue: string }>> } }).BarcodeDetector;
    if (!BD) {
      app.toast('当前浏览器内核不支持原生 BarcodeDetector，可直接拍照发给 AI 识别', 'info');
      return;
    }
    try {
      const bmp = await createImageBitmap(file);
      const det = new BD({ formats: ['qr_code', 'ean_13', 'code_128', 'code_39'] });
      const hits = await det.detect(bmp);
      if (!hits.length) {
        app.toast('未在图片中识别到二维码或条形码', 'info');
        return;
      }
      setQrResult(hits[0].rawValue);
      app.toast('已识别二维码内容', 'info');
    } catch (e) {
      app.toast(`扫码失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const note = audio?.hz ? freqToMusicalNote(audio.hz) : null;
  const isAndroid = device?.platform === 'android';

  return (
    <div className="pp-stack" data-testid="phone-control-panel">
      {/* 5 子视图分段 */}
      <div className="pp-pc-tabs" role="tablist">
        {([
          ['remote', '遥控'],
          ['sensors', '传感·声学'],
          ['schedule', '定时·文件'],
          ['auto', '跨App·NFC'],
          ['notifs', `通知${mergedNotifs.length ? `(${mergedNotifs.length})` : ''}`],
        ] as Array<[TabId, string]>).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`pp-pc-tab${tab === id ? ' is-on' : ''}`}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {!isAndroid && (
        <div className="pp-note pp-small">
          当前在网页预览模式：震动/电量/网络/分贝调音/扫码可直接使用浏览器能力，手电筒/无障碍/通知雷达/后台保活请在 Android APK 中体验。
        </div>
      )}

      {/* ==================== 1. 遥控台 ==================== */}
      {tab === 'remote' && (
        <div className="pp-stack">
          {/* 电量环 + 网络仪表 */}
          <div className="pp-pc-grid2">
            <div className="pp-card pp-pc-gauge">
              <div className="pp-pc-ring" style={{ '--p': `${Math.max(0, battery?.percent ?? 0)}%` } as React.CSSProperties}>
                <span>{battery ? `${battery.percent}%` : '--'}</span>
              </div>
              <div className="pp-pc-gmeta">
                <strong>{battery?.charging ? `充电中 (${battery.plugged || ''})` : '电池电量'}</strong>
                <span className="pp-muted pp-small">{battery?.tempC ? `${battery.tempC}℃` : '点击下方刷新'}</span>
              </div>
            </div>
            <div className="pp-card pp-pc-gauge">
              <div className={`pp-pc-netdot${net?.online ? ' is-ok' : ''}`}>{net?.type === 'wifi' ? 'Wi-Fi' : net?.type === 'cellular' ? '5G' : '网络'}</div>
              <div className="pp-pc-gmeta">
                <strong>{net ? (net.online ? '网络在线' : '离线') : '状态'}</strong>
                <button type="button" className="pp-mini-btn" onClick={() => void refreshRemote()}>
                  刷新状态
                </button>
              </div>
            </div>
          </div>

          {/* 后台继续运行 */}
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">后台继续运行（前台保活）</div>
                <div className="pp-muted pp-small">{bgRunning ? '保活服务运行中 · 切后台不断流' : '切去其他 App 或锁屏时 AI 流式与任务继续执行'}</div>
              </div>
              <Toggle
                on={phonePrefs.bgKeepAlive}
                onChange={(v) => {
                  void app.updatePhonePrefs({ bgKeepAlive: v }).then(() => void refreshRemote());
                }}
              />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small">后台任务完成时弹通知并震动</div>
              </div>
              <Toggle on={phonePrefs.bgDoneNotify} onChange={(v) => void app.updatePhonePrefs({ bgDoneNotify: v })} />
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small">普通对话切后台自动显示悬浮球</div>
                <div className="pp-muted pp-small">默认关：仅在跨 App 操作手机或手动点悬浮球发消息时显示小圆球，不打扰正常对话</div>
              </div>
              <Toggle on={phonePrefs.bgAutoOverlay} onChange={(v) => void app.updatePhonePrefs({ bgAutoOverlay: v })} />
            </div>
            {isAndroid && (
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-small">电池优化白名单（防系统冻结后台循环）</div>
                  <div className="pp-muted pp-small">
                    {batteryOptIgnoring === true ? '已放行 · 后台跨应用不断流' : '建议开启「无限制」，避免切去其他 App 时被省电策略挂起'}
                  </div>
                </div>
                <Button
                  small
                  variant={batteryOptIgnoring ? 'soft' : 'primary'}
                  onClick={() => void safeCall('bg.battery_opt_open').then(() => setTimeout(() => void refreshRemote(), 800))}
                >
                  {batteryOptIgnoring ? '已放行' : '去放行'}
                </Button>
              </div>
            )}
          </div>

          {/* 手电筒 + SOS */}
          <div className="pp-card pp-row pp-wrap-row">
            <button
              type="button"
              className={`pp-pc-torch${torchOn ? ' is-on' : ''}`}
              onClick={async () => {
                const r = await safeCall<{ on: boolean }>('torch', { on: !torchOn });
                if (r) setTorchOn(r.on);
              }}
            >
              {torchOn ? '手电筒 · 已开启' : '打开手电筒'}
            </button>
            <button type="button" className="pp-mini-btn" onClick={() => void safeCall('torch', { mode: 'blink' })}>
              快闪 3 次
            </button>
            <button type="button" className="pp-mini-btn danger" onClick={() => void safeCall('torch', { mode: 'sos' })}>
              SOS 闪烁
            </button>
          </div>

          {/* 实时音量 & 亮度滑块 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">实时音量与屏幕亮度</div>
            {([
              ['music', '媒体音量', vol.music],
              ['ring', '铃声音量', vol.ring],
              ['alarm', '闹钟音量', vol.alarm],
            ] as Array<['music' | 'ring' | 'alarm', string, number]>).map(([k, lbl, val]) => (
              <label key={k} className="pp-pc-slider">
                <span className="pp-row">
                  <span className="pp-small pp-grow">{lbl}</span>
                  <strong className="pp-small pp-mono">{val}%</strong>
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={val}
                  onChange={(e) => {
                    const p = Number(e.target.value);
                    setVol((cur) => ({ ...cur, [k]: p }));
                  }}
                  onPointerUp={(e) => void safeCall('volume.set', { stream: k, percent: Number((e.target as HTMLInputElement).value) })}
                />
              </label>
            ))}
            <label className="pp-pc-slider">
              <span className="pp-row">
                <span className="pp-small pp-grow">当前页亮度{bright.auto ? '（自动）' : ''}</span>
                <strong className="pp-small pp-mono">{bright.percent}%</strong>
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={async () => {
                    const r = await safeCall<{ percent: number; auto: boolean }>('brightness.set', { auto: true });
                    if (r) setBright(r);
                  }}
                >
                  自动
                </button>
              </span>
              <input
                type="range"
                min={5}
                max={100}
                value={bright.percent}
                onChange={(e) => {
                  const p = Number(e.target.value);
                  setBright({ percent: p, auto: false });
                  void safeCall('brightness.set', { percent: p }, true);
                }}
              />
            </label>
          </div>

          {/* 波形震动交互垫 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">波形震动交互垫（已修复 Android 13+ 静音吞震）</div>
            <div className="pp-pc-vib-grid">
              {VIBRATE_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className={`pp-pc-vib-btn${vibPulse === p.id ? ' is-pulse' : ''}`}
                  onClick={async () => {
                    setVibPulse(p.id);
                    window.setTimeout(() => setVibPulse(''), 480);
                    await safeCall('vibrate', { pattern: p.pattern });
                  }}
                >
                  <strong>{p.label}</strong>
                  <span>{p.desc}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==================== 2. 传感与声学 ==================== */}
      {tab === 'sensors' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-card-title pp-grow">动态指南针 & 气泡水平仪</div>
              <button
                type="button"
                className={`pp-mini-btn${sensorLive ? ' on' : ''}`}
                onClick={() => setSensorLive((v) => !v)}
              >
                {sensorLive ? '停止实时' : '开启实时'}
              </button>
              <button
                type="button"
                className="pp-mini-btn"
                onClick={async () => {
                  const r = await safeCall<SensorSample>('sensors.read');
                  if (r) setSensor(r);
                }}
              >
                采一次
              </button>
            </div>
            <CompassLevelCanvas azimuth={sensor.azimuth ?? 0} pitch={sensor.pitch ?? 0} roll={sensor.roll ?? 0} />
            <div className="pp-stat-grid">
              <div className="pp-stat-box">
                <span className="pp-stat-lbl">环境光照</span>
                <span className="pp-stat-val">{sensor.lux !== undefined ? `${sensor.lux} lx` : '--'}</span>
              </div>
              <div className="pp-stat-box">
                <span className="pp-stat-lbl">大气压</span>
                <span className="pp-stat-val">{sensor.hpa !== undefined ? `${sensor.hpa}` : '--'}</span>
              </div>
              <div className="pp-stat-box">
                <span className="pp-stat-lbl">步数</span>
                <span className="pp-stat-val">{sensor.steps !== undefined ? sensor.steps : '--'}</span>
              </div>
            </div>
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-card-title pp-grow">分贝仪 & 音高调音器</div>
              <Button small variant="primary" disabled={audioBusy} onClick={() => void sampleAudioNow()}>
                {audioBusy ? '采样中…' : '测一下声音'}
              </Button>
            </div>
            <div className="pp-pc-db-row">
              <div className="pp-pc-db-val">{audio ? `${audio.db} dB` : '-- dB'}</div>
              <div className="pp-bar-track pp-grow">
                <div
                  className={`pp-bar-fill${(audio?.db ?? 0) > 80 ? ' is-over' : (audio?.db ?? 0) > 60 ? ' is-warn' : ''}`}
                  style={{ width: `${Math.min(100, ((audio?.db ?? 0) / 110) * 100)}%` }}
                />
              </div>
            </div>
            {note ? (
              <div className="pp-pc-tuner">
                <strong>{note.fullName}</strong>
                <span>{audio?.hz} Hz · {note.cents >= 0 ? `+${note.cents}` : note.cents} 音分</span>
              </div>
            ) : (
              <div className="pp-muted pp-small">对着麦克风哼唱或演奏单音，可实时识别音名与音准偏差</div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-card-title pp-grow">二维码 / 条形码识别</div>
              <Button small variant="soft" onClick={() => qrInputRef.current?.click()}>
                拍照 / 选图扫码
              </Button>
              <input
                ref={qrInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void handleQrFile(f);
                }}
              />
            </div>
            {qrResult && (
              <div className="pp-pc-qr-box">
                <div className="pp-mono pp-small">{qrResult}</div>
                <div className="pp-row" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="pp-mini-btn"
                    onClick={() => void navigator.clipboard?.writeText(qrResult).then(() => app.toast('已复制', 'info'))}
                  >
                    复制
                  </button>
                  <button
                    type="button"
                    className="pp-mini-btn on"
                    onClick={() => {
                      app.closePanelHub();
                      void app.send(`我刚扫到一个二维码内容：${qrResult}，帮我看看这是什么`);
                    }}
                  >
                    发给 AI 分析
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== 3. 定时 · 分享 · 文件 ==================== */}
      {tab === 'schedule' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-card-title">快捷系统倒计时 & 离线定时提醒</div>
            <div className="pp-row pp-wrap-row">
              {[
                ['5 分钟', 300],
                ['15 分钟', 900],
                ['25 分钟番茄', 1500],
              ].map(([lbl, sec]) => (
                <button
                  key={lbl as string}
                  type="button"
                  className="pp-mini-btn on"
                  onClick={() => void safeCall('timer.set', { seconds: sec, label: lbl })}
                >
                  {lbl as string}
                </button>
              ))}
            </div>
            <div className="pp-row">
              <input className="pp-input pp-grow" value={remTitle} onChange={(e) => setRemTitle(e.target.value)} placeholder="提醒内容（如 喝水 / 关火）" />
              <input className="pp-input" style={{ width: 64 }} type="number" value={remMins} onChange={(e) => setRemMins(e.target.value)} />
              <span className="pp-small pp-muted">分后</span>
              <Button
                small
                variant="primary"
                onClick={async () => {
                  const mins = Math.max(1, Number(remMins) || 10);
                  const r = await safeCall('reminder.add', { title: remTitle.trim() || '定时提醒', delaySeconds: mins * 60 });
                  if (r) {
                    setRemTitle('');
                    app.toast(`已设 ${mins} 分钟后离线提醒`, 'info');
                    void refreshSchedule();
                  }
                }}
              >
                设提醒
              </Button>
            </div>
            {reminders.length > 0 && (
              <div className="pp-stack">
                {reminders.map((r) => (
                  <div key={r.id} className="pp-row pp-pc-rowitem">
                    <div className="pp-grow">
                      <div className="pp-small"><strong>{r.title}</strong></div>
                      <div className="pp-muted pp-small">{new Date(r.at).toLocaleString('zh-CN')}</div>
                    </div>
                    <button
                      type="button"
                      className="pp-mini-btn danger"
                      onClick={async () => {
                        await safeCall('reminder.cancel', { id: r.id });
                        void refreshSchedule();
                      }}
                    >
                      取消
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">快启应用 & 系统分享</div>
            <div className="pp-row">
              <input className="pp-input pp-grow" value={launchQuery} onChange={(e) => setLaunchQuery(e.target.value)} placeholder="输入应用名（如 微信 / 高德 / 设置）" />
              <Button small variant="soft" disabled={!launchQuery.trim()} onClick={() => void safeCall('app.launch', { query: launchQuery.trim() })}>
                打开
              </Button>
            </div>
            <div className="pp-row pp-wrap-row">
              {['微信', '支付宝', '高德', '设置'].map((name) => (
                <button key={name} type="button" className="pp-mini-btn" onClick={() => void safeCall('app.launch', { query: name })}>
                  {name}
                </button>
              ))}
            </div>
            <div className="pp-row">
              <input className="pp-input pp-grow" value={shareText} onChange={(e) => setShareText(e.target.value)} placeholder="输入要调用系统分享的文本…" />
              <Button small variant="soft" disabled={!shareText.trim()} onClick={() => void safeCall('share.content', { text: shareText.trim() })}>
                分享
              </Button>
            </div>
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-card-title pp-grow">手机本机文件夹（SAF）</div>
              <Button
                small
                variant="primary"
                onClick={async () => {
                  const r = await safeCall<{ uri: string }>('saf.pick');
                  if (r) {
                    app.toast('文件夹授权成功', 'info');
                    void refreshSchedule();
                  }
                }}
              >
                {safUri ? '换目录' : '授权文件夹'}
              </Button>
            </div>
            {safUri && (
              <>
                <div className="pp-row">
                  <input className="pp-input pp-grow" value={newFileName} onChange={(e) => setNewFileName(e.target.value)} placeholder="新建文本文件名（如 note.txt）" />
                  <Button
                    small
                    variant="soft"
                    disabled={!newFileName.trim()}
                    onClick={() => {
                      setEditFile({ name: newFileName.trim(), text: '' });
                      setNewFileName('');
                    }}
                  >
                    新建
                  </Button>
                </div>
                {editFile && (
                  <div className="pp-stack">
                    <div className="pp-row">
                      <strong className="pp-small pp-grow">编辑：{editFile.name}</strong>
                      <Button
                        small
                        variant="primary"
                        onClick={async () => {
                          const r = await safeCall('saf.write', editFile);
                          if (r) {
                            app.toast('已保存到手机文件', 'info');
                            setEditFile(null);
                            void refreshSchedule();
                          }
                        }}
                      >
                        保存
                      </Button>
                      <Button small variant="soft" onClick={() => setEditFile(null)}>取消</Button>
                    </div>
                    <textarea
                      className="pp-input pp-input-block pp-mono"
                      rows={6}
                      value={editFile.text}
                      onChange={(e) => setEditFile({ ...editFile, text: e.target.value })}
                    />
                  </div>
                )}
                <div className="pp-stack">
                  {safFiles.map((f) => (
                    <div key={f.docId} className="pp-row pp-pc-rowitem">
                      <span className="pp-small pp-grow pp-ellipsis">
                        {f.dir ? '📁 ' : '📄 '}{f.name}
                      </span>
                      {!f.dir && (
                        <>
                          <button
                            type="button"
                            className="pp-mini-btn"
                            onClick={async () => {
                              const r = await safeCall<{ name: string; text: string }>('saf.read', { name: f.name });
                              if (r) setEditFile(r);
                            }}
                          >
                            读/改
                          </button>
                          <button
                            type="button"
                            className="pp-mini-btn danger"
                            onClick={async () => {
                              await safeCall('saf.delete', { name: f.name });
                              void refreshSchedule();
                            }}
                          >
                            删
                          </button>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ==================== 4. 跨 App 操控 (Phone Use) & NFC ==================== */}
      {tab === 'auto' && (
        <div className="pp-stack">
          {crossAppTask && crossAppTask.mode !== 'done' && crossAppTask.mode !== 'error' && (
            <div className="pp-card pp-stack">
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">
                    跨应用任务：{crossAppTask.mode === 'paused' || crossAppTask.mode === 'handoff' ? '等待接手' : crossAppTask.mode === 'approval' ? '待确认' : crossAppTask.mode === 'interactive' ? '等待作答' : `第 ${crossAppTask.step} 步执行中`}
                  </div>
                  <div className="pp-muted pp-small">
                    {crossAppTask.appName ? `${crossAppTask.appName} · ` : ''}{crossAppTask.detail || crossAppTask.title}
                  </div>
                </div>
                {crossAppTask.mode === 'paused' || crossAppTask.mode === 'handoff' ? (
                  <Button small variant="primary" onClick={() => app.resumeCrossApp()}>交回 AI</Button>
                ) : (
                  <Button small variant="soft" onClick={() => app.pauseCrossApp()}>接手</Button>
                )}
                <Button small variant="danger" onClick={() => app.stop(crossAppTask.sessionId)}>停止</Button>
              </div>
              {crossAppTask.thinking && (
                <div className="pp-note pp-small" style={{ maxHeight: 84, overflowY: 'auto' }}>
                  <strong>实时思考：</strong>{crossAppTask.thinking}
                </div>
              )}
              {crossAppTask.logs.length > 0 && (
                <div className="pp-muted pp-small">
                  {crossAppTask.logs.map((l, i) => (
                    <div key={i}>{l}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Polaris 内置免 Shizuku 本地提权引擎（Android 11+ 无线调试自激活） */}
          {isAndroid && localAdb && (
            <div className="pp-card pp-stack">
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">
                    Polaris 内置提权引擎（免 Shizuku · {localAdb.daemonAlive ? `运行中 UID ${localAdb.daemonUid ?? 2000}` : localAdb.paired ? '已配对待重连' : '未配对'}）
                  </div>
                  <div className="pp-muted pp-small">{localAdb.hint}</div>
                </div>
                <button type="button" className="pp-mini-btn" onClick={() => void refreshAuto()}>刷新</button>
              </div>
              {localAdb.romTip && (
                <div className="pp-note pp-small">{localAdb.romTip}</div>
              )}
              <div className="pp-row pp-wrap-row">
                {!localAdb.daemonAlive && localAdb.supported && (
                  <>
                    <Button
                      small
                      variant="primary"
                      disabled={adbBusy}
                      onClick={async () => {
                        setAdbLastMsg(null);
                        const r = await safeCall<{ message?: string }>('local_adb.guide');
                        if (r?.message) {
                          setAdbLastMsg({ kind: 'info', text: r.message });
                          app.toast(r.message, 'info');
                        }
                      }}
                    >
                      {localAdb.paired ? '重新无线配对' : '① 发配对通知并跳无线调试'}
                    </Button>
                    <Button
                      small
                      variant={localAdb.paired ? 'primary' : 'soft'}
                      disabled={adbBusy}
                      onClick={async () => {
                        setAdbBusy(true);
                        setAdbLastMsg(null);
                        try {
                          const port = connectPortInput.trim() ? Number(connectPortInput.trim()) : -1;
                          const r = await app.phoneNative<NonNullable<typeof localAdb>>('local_adb.connect', port > 0 ? { port } : {});
                          setLocalAdb(r);
                          const msg = r.daemonAlive ? '内置提权守护已秒连激活！现在可直接开启虚拟副屏。' : r.hint;
                          setAdbLastMsg({ kind: r.daemonAlive ? 'info' : 'error', text: msg });
                          app.toast(msg, r.daemonAlive ? 'info' : 'error');
                          void refreshAuto();
                        } catch (e) {
                          const msg = e instanceof Error ? e.message : String(e);
                          setAdbLastMsg({ kind: 'error', text: msg });
                          app.toast(msg, 'error');
                        } finally {
                          setAdbBusy(false);
                        }
                      }}
                    >
                      {adbBusy ? '连接中…' : '一键重连激活'}
                    </Button>
                    <button type="button" className="pp-mini-btn" onClick={() => setShowManualAdb((v) => !v)}>
                      {showManualAdb ? '收起手动填码' : '手动填码/端口'}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="pp-mini-btn"
                  onClick={async () => {
                    const r = await safeCall<{ checks?: Array<{ name: string; ok: boolean; detail: string }> }>('local_adb.diagnose');
                    if (r?.checks) setAdbDiag(r.checks);
                  }}
                >
                  一键自检
                </button>
                {localAdb.daemonAlive && (
                  <>
                    <Button
                      small
                      variant="soft"
                      onClick={async () => {
                        const r = await safeCall<{ ok?: boolean; message?: string }>('local_adb.grant_a11y');
                        if (r?.message) app.toast(r.message, r.ok ? 'info' : 'error');
                        setTimeout(() => void refreshAuto(), 600);
                      }}
                    >
                      一键自开无障碍
                    </Button>
                    <Button
                      small
                      variant="danger"
                      onClick={async () => {
                        await safeCall('local_adb.stop');
                        app.toast('已停止内置提权守护进程', 'info');
                        void refreshAuto();
                      }}
                    >
                      停止守护
                    </Button>
                  </>
                )}
              </div>
              {showManualAdb && !localAdb.daemonAlive && (
                <div className="pp-stack" style={{ paddingTop: 4 }}>
                  <div className="pp-row">
                    <input
                      className="pp-input"
                      style={{ width: 96 }}
                      value={pairPortInput}
                      onChange={(e) => setPairPortInput(e.target.value)}
                      placeholder={localAdb.pairingPort && localAdb.pairingPort > 0 ? `端口 ${localAdb.pairingPort}` : '配对端口(选填)'}
                    />
                    <input
                      className="pp-input pp-grow"
                      value={pairCodeInput}
                      onChange={(e) => setPairCodeInput(e.target.value)}
                      placeholder="6 位配对码"
                    />
                    <Button
                      small
                      variant="primary"
                      disabled={adbBusy || !pairCodeInput.trim()}
                      onClick={async () => {
                        setAdbBusy(true);
                        setAdbLastMsg(null);
                        try {
                          const port = pairPortInput.trim() ? Number(pairPortInput.trim()) : -1;
                          const r = await app.phoneNative<NonNullable<typeof localAdb> & { warning?: string }>('local_adb.pair', {
                            code: pairCodeInput.trim(),
                            ...(port > 0 ? { port } : {}),
                          });
                          setLocalAdb(r);
                          setPairCodeInput('');
                          const msg = r.warning || (r.daemonAlive ? '配对并激活成功！' : '配对成功');
                          setAdbLastMsg({ kind: r.warning ? 'error' : 'info', text: msg });
                          app.toast(msg, 'info');
                          void refreshAuto();
                        } catch (e) {
                          const msg = e instanceof Error ? e.message : String(e);
                          setAdbLastMsg({ kind: 'error', text: msg });
                          app.toast(msg, 'error');
                        } finally {
                          setAdbBusy(false);
                        }
                      }}
                    >
                      配对
                    </Button>
                  </div>
                  <div className="pp-row">
                    <input
                      className="pp-input pp-grow"
                      value={connectPortInput}
                      onChange={(e) => setConnectPortInput(e.target.value)}
                      placeholder={localAdb.connectPort && localAdb.connectPort > 0 ? `已发现连接端口 ${localAdb.connectPort}` : '无线调试连接端口（可选，自动发现）'}
                    />
                  </div>
                </div>
              )}
              {(adbLastMsg || localAdb.lastError) && (
                <div
                  className="pp-note pp-small"
                  style={
                    (adbLastMsg?.kind === 'error' || (!adbLastMsg && localAdb.lastError))
                      ? { borderColor: 'var(--danger, #e5484d)', color: 'var(--danger, #e5484d)' }
                      : undefined
                  }
                >
                  {adbLastMsg ? adbLastMsg.text : `上次提示：${localAdb.lastError}`}
                </div>
              )}
              {adbDiag.length > 0 && (
                <div className="pp-stack" style={{ gap: 4 }}>
                  {adbDiag.map((c, idx) => (
                    <div key={idx} className="pp-small">
                      <strong>{c.ok ? '✓' : '✕'} {c.name}：</strong>
                      <span className="pp-muted">{c.detail}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {isAndroid && vdStatus && (
            <div className="pp-card pp-stack">
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-card-title">
                    虚拟副屏真后台并行（{vdStatus.backend === 'local-adb' ? '内置免Shizuku' : vdStatus.backend === 'shizuku' ? 'Shizuku 兼容' : '待激活'}）
                  </div>
                  <div className="pp-muted pp-small">{vdStatus.hint}</div>
                </div>
                <Toggle
                  on={phonePrefs.virtualDisplayBg}
                  onChange={(v) => void app.updatePhonePrefs({ virtualDisplayBg: v })}
                />
              </div>
              <div className="pp-row pp-wrap-row">
                {!vdStatus.privilegedReady && vdStatus.shizukuInstalled && (
                  <Button
                    small
                    variant="soft"
                    onClick={async () => {
                      const r = await safeCall<{ ok?: boolean; message?: string; error?: string }>('vd.request_permission');
                      if (r?.message) app.toast(r.message, 'info');
                      else if (r?.error) app.toast(r.error, 'error');
                      setTimeout(() => void refreshAuto(), 800);
                    }}
                  >
                    {vdStatus.shizukuRunning ? '授权 Shizuku (兼容)' : '启动 Shizuku (兼容)'}
                  </Button>
                )}
                {!vdStatus.active ? (
                  <Button
                    small
                    variant="soft"
                    onClick={async () => {
                      const r = await safeCall<NonNullable<typeof vdStatus>>('vd.create');
                      if (r) {
                        setVdStatus(r);
                        app.toast(`虚拟副屏 #${r.displayId ?? ''} 已启动`, 'info');
                      }
                    }}
                  >
                    创建虚拟副屏
                  </Button>
                ) : (
                  <>
                    <Button
                      small
                      variant="primary"
                      onClick={async () => {
                        const r = await safeCall<{ dataUrl?: string; secureBlackFrame?: boolean }>('vd.screenshot', { maxEdge: 640 });
                        if (r?.dataUrl) {
                          setVdShot(r.dataUrl);
                          if (r.secureBlackFrame) app.toast('检测到安全防截屏页面（全黑），建议切回主屏人工接手', 'error');
                        }
                      }}
                    >
                      查看副屏画面
                    </Button>
                    <Button
                      small
                      variant="danger"
                      onClick={async () => {
                        await safeCall('vd.destroy');
                        setVdShot('');
                        void refreshAuto();
                      }}
                    >
                      释放副屏
                    </Button>
                  </>
                )}
                <button type="button" className="pp-mini-btn" onClick={() => void refreshAuto()}>刷新状态</button>
              </div>
              {vdStatus.privilegedReady && (
                <div className="pp-row">
                  <input
                    className="pp-input pp-grow"
                    value={vdLaunchQuery}
                    onChange={(e) => setVdLaunchQuery(e.target.value)}
                    placeholder="在后台副屏启动应用（如 设置 / 高德）…"
                  />
                  <Button
                    small
                    variant="soft"
                    disabled={!vdLaunchQuery.trim()}
                    onClick={async () => {
                      const r = await safeCall<{ name?: string; displayId?: number }>('vd.launch', { query: vdLaunchQuery.trim() });
                      if (r) {
                        app.toast(`已在副屏 #${r.displayId} 后台启动 ${r.name || vdLaunchQuery}`, 'info');
                        void refreshAuto();
                      }
                    }}
                  >
                    副屏启动
                  </Button>
                </div>
              )}
              {vdShot && (
                <div className="pp-stack">
                  <img
                    src={vdShot}
                    alt="虚拟副屏画面预览"
                    style={{ width: '100%', maxHeight: 220, objectFit: 'contain', borderRadius: 10, border: '1px solid var(--border)' }}
                  />
                  <button type="button" className="pp-mini-btn" onClick={() => setVdShot('')}>收起副屏预览</button>
                </div>
              )}
            </div>
          )}

          {/* 高频技能宏：一键录制与秒级确定性回放 */}
          <div className="pp-card pp-stack">
            <div className="pp-card-title">高频技能宏（免大模型秒级回放）</div>
            <div className="pp-muted pp-small">把刚跑通的浏览器或手机操作一键存为宏，重复任务跳过逐帧思考直接回放。</div>
            <div className="pp-row">
              <input
                className="pp-input pp-grow"
                value={macroName}
                onChange={(e) => setMacroName(e.target.value)}
                placeholder="给当前会话最近流程起个宏名称…"
              />
              <Button
                small
                variant="primary"
                disabled={!macroName.trim()}
                onClick={async () => {
                  try {
                    const saved = await app.recordMacroFromRecent(macroName.trim());
                    setMacroName('');
                    setMacros(await app.listActionMacros());
                    app.toast(`已录制技能宏「${saved.name}」（${saved.steps.length} 步）`, 'info');
                  } catch (e) {
                    app.toast(e instanceof Error ? e.message : String(e), 'error');
                  }
                }}
              >
                录制最近流程
              </Button>
            </div>
            {macros.length === 0 ? (
              <div className="pp-muted pp-small">暂无已保存技能宏。也可直接对 AI 说「把刚才的操作存成技能宏」。</div>
            ) : (
              <div className="pp-stack">
                {macros.map((m) => (
                  <div key={m.id} className="pp-row pp-pc-rowitem" style={{ gap: 10 }}>
                    <Button
                      small
                      variant="primary"
                      disabled={macroRunningId === m.id}
                      onClick={async () => {
                        setMacroRunningId(m.id);
                        try {
                          const r = await app.runActionMacroById(m.id);
                          setMacros(await app.listActionMacros());
                          app.toast(
                            r.ok
                              ? `宏「${m.name}」回放完成（${r.executed}/${r.total} 步 · ${(r.durationMs / 1000).toFixed(1)}s）`
                              : `宏「${m.name}」第 ${r.failedStep} 步中断：${r.error || '未知原因'}`,
                            r.ok ? 'info' : 'error',
                          );
                        } catch (e) {
                          app.toast(e instanceof Error ? e.message : String(e), 'error');
                        } finally {
                          setMacroRunningId('');
                        }
                      }}
                    >
                      {macroRunningId === m.id ? '回放中…' : '▶ 回放'}
                    </Button>
                    <div className="pp-grow" style={{ minWidth: 0 }}>
                      <div className="pp-small pp-ellipsis"><strong>{m.name}</strong></div>
                      <div className="pp-muted pp-small">{m.target} · {m.steps.length} 步 · 已跑 {m.runCount} 次</div>
                    </div>
                    <button
                      type="button"
                      className="pp-mini-btn danger"
                      onClick={async () => {
                        await app.deleteActionMacro(m.id);
                        setMacros(await app.listActionMacros());
                      }}
                    >
                      删
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">无障碍跨 App 操控（Phone Use）</div>
                <div className="pp-muted pp-small">{a11y.enabled ? `已连接 · 前台：${a11y.package || '未知'}` : '未开启 · 开启后 AI 可看懂屏幕并帮你点击滑动'}</div>
              </div>
              <Button small variant={a11y.enabled ? 'soft' : 'primary'} onClick={() => void safeCall('a11y.open_settings')}>
                {a11y.enabled ? '系统设置' : '去开启'}
              </Button>
            </div>
            <div className="pp-row pp-wrap-row">
              <Button
                small
                variant="primary"
                onClick={async () => {
                  const r = await safeCall<{ nodes: typeof uiNodes }>('a11y.tree');
                  if (r) setUiNodes(r.nodes || []);
                }}
              >
                抓取当前屏幕控件
              </Button>
              <Button
                small
                variant="soft"
                onClick={async () => {
                  const r = await safeCall<{ dataUrl: string }>('a11y.screenshot', { maxEdge: 640 });
                  if (r?.dataUrl) {
                    setA11yShot(r.dataUrl);
                    app.toast('已获取无障碍视觉截屏', 'info');
                  }
                }}
              >
                截屏测试
              </Button>
              {(['back', 'home', 'recents', 'notifications'] as const).map((k) => (
                <button key={k} type="button" className="pp-mini-btn" onClick={() => void safeCall('a11y.global', { key: k })}>
                  {k === 'back' ? '返回' : k === 'home' ? '桌面' : k === 'recents' ? '多任务' : '通知栏'}
                </button>
              ))}
              <button type="button" className="pp-mini-btn" onClick={() => void safeCall('a11y.swipe', { x1: 500, y1: 1300, x2: 500, y2: 450 })}>
                上滑
              </button>
            </div>
            {a11yShot && (
              <div className="pp-stack">
                <img src={a11yShot} alt="无障碍截屏预览" style={{ width: '100%', maxHeight: 220, objectFit: 'contain', borderRadius: 10, border: '1px solid var(--border)' }} />
                <button type="button" className="pp-mini-btn" onClick={() => setA11yShot('')}>收起截屏预览</button>
              </div>
            )}
            <div className="pp-row">
              <input className="pp-input pp-grow" value={a11yInputTxt} onChange={(e) => setA11yInputTxt(e.target.value)} placeholder="向当前焦点输入框注入文字…" />
              <Button small variant="soft" disabled={!a11yInputTxt} onClick={() => void safeCall('a11y.input', { text: a11yInputTxt })}>
                填入
              </Button>
            </div>
            {uiNodes.length > 0 && (
              <div className="pp-pc-nodes">
                {uiNodes.slice(0, 36).map((n, i) => (
                  <button
                    key={i}
                    type="button"
                    className="pp-pc-node"
                    onClick={() => void safeCall('a11y.tap', { x: n.cx, y: n.cy })}
                  >
                    <strong>{n.text || n.desc || n.cls}</strong>
                    <span>({n.cx},{n.cy})</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">跨应用灵动任务浮窗</div>
                <div className="pp-muted pp-small">
                  {overlay.running
                    ? '运行中 · 跨应用时自动展示步骤/接手/急停/浮窗审批'
                    : overlay.permission
                      ? '已授权 · 跨应用任务自动弹出，也可手动常驻悬浮球'
                      : '强烈建议授权：在其他 App 上层实时看进度、随时接手/急停/直接审批'}
                </div>
              </div>
              {!overlay.permission ? (
                <Button small variant="primary" onClick={() => void safeCall('overlay.open_settings')}>去授权</Button>
              ) : (
                <Toggle
                  on={overlay.running}
                  onChange={async (v) => {
                    const r = await safeCall<{ permission: boolean; running: boolean }>('overlay.toggle', { on: v });
                    if (r) setOverlay(r);
                  }}
                />
              )}
            </div>
            {isAndroid && (
              <div className="pp-row">
                <div className="pp-grow">
                  <div className="pp-small">后台防冻结（电池优化白名单）</div>
                  <div className="pp-muted pp-small">{batteryOptIgnoring ? '已放行' : '未放行 · 切去目标 App 时可能被系统挂起'}</div>
                </div>
                <Button
                  small
                  variant={batteryOptIgnoring ? 'soft' : 'primary'}
                  onClick={() => void safeCall('bg.battery_opt_open').then(() => setTimeout(() => void refreshAuto(), 800))}
                >
                  {batteryOptIgnoring ? '已放行' : '去放行'}
                </Button>
              </div>
            )}
          </div>

          <div className="pp-card pp-stack">
            <div className="pp-card-title">NFC 碰一碰触发器</div>
            <div className="pp-muted pp-small">
              {nfcStatus.enabled ? 'NFC 已开启：将手机背面轻贴标签即可感应并绑定快捷动作' : nfcStatus.supported ? '请在手机系统开启 NFC' : '当前设备不支持 NFC'}
            </div>
            {lastNfc && (
              <div className="pp-pc-rowitem pp-stack">
                <div className="pp-small pp-mono"><strong>最近感应 UID：{lastNfc.uid}</strong>{lastNfc.text ? ` · ${lastNfc.text}` : ''}</div>
                <div className="pp-row">
                  <input className="pp-input pp-grow" value={ruleLabel} onChange={(e) => setRuleLabel(e.target.value)} placeholder="规则名（如 书桌贴纸）" />
                  <input className="pp-input pp-grow" value={rulePrompt} onChange={(e) => setRulePrompt(e.target.value)} placeholder="触发后发给 AI 的指令…" />
                  <Button
                    small
                    variant="primary"
                    disabled={!rulePrompt.trim()}
                    onClick={async () => {
                      const next: NfcRule[] = [
                        { id: newId('nfc'), uid: lastNfc.uid, label: ruleLabel.trim() || lastNfc.uid, action: 'ask', payload: rulePrompt.trim() },
                        ...nfcRules.filter((r) => r.uid !== lastNfc.uid),
                      ];
                      await app.saveNfcRulesList(next);
                      setNfcRules(next);
                      setRuleLabel('');
                      setRulePrompt('');
                      app.toast('NFC 自动化规则已保存', 'info');
                    }}
                  >
                    绑定
                  </Button>
                </div>
              </div>
            )}
            {nfcRules.map((r) => (
              <div key={r.id} className="pp-row pp-pc-rowitem">
                <div className="pp-grow">
                  <div className="pp-small"><strong>{r.label}</strong> <span className="pp-muted pp-mono">({r.uid})</span></div>
                  <div className="pp-muted pp-small">{r.payload}</div>
                </div>
                <button
                  type="button"
                  className="pp-mini-btn danger"
                  onClick={async () => {
                    const next = nfcRules.filter((x) => x.id !== r.id);
                    await app.saveNfcRulesList(next);
                    setNfcRules(next);
                  }}
                >
                  删
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ==================== 5. 通知雷达 & 自动记账 ==================== */}
      {tab === 'notifs' && (
        <div className="pp-stack">
          <div className="pp-card pp-stack">
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-card-title">通知栏雷达</div>
                <div className="pp-muted pp-small">{notifEnabled ? '监听中 · 自动识别验证码与收付款' : '未授权 · 开启后自动提取验证码与微信/支付宝消费'}</div>
              </div>
              <Button small variant={notifEnabled ? 'soft' : 'primary'} onClick={() => void safeCall('notif.open_settings')}>
                {notifEnabled ? '权限设置' : '去授权'}
              </Button>
            </div>
            <div className="pp-row">
              <div className="pp-grow">
                <div className="pp-small">识别到微信/支付宝付款自动记账</div>
              </div>
              <Toggle on={phonePrefs.autoLedgerFromNotif} onChange={(v) => void app.updatePhonePrefs({ autoLedgerFromNotif: v })} />
            </div>
            <div className="pp-row">
              <button type="button" className="pp-mini-btn" onClick={() => void refreshNotifs()}>刷新</button>
              <button
                type="button"
                className="pp-mini-btn danger"
                onClick={async () => {
                  await safeCall('notif.clear');
                  setNotifs([]);
                }}
              >
                清空缓存
              </button>
            </div>
          </div>

          {mergedNotifs.length === 0 ? (
            <div className="pp-card pp-muted pp-small">暂未捕获到新通知。</div>
          ) : (
            mergedNotifs.map((it) => {
              const intel = parseNotificationIntel(it);
              return (
                <div key={it.id} className="pp-card pp-stack">
                  <div className="pp-row">
                    <strong className="pp-small pp-grow">{it.title || it.pkg}</strong>
                    <span className="pp-muted pp-small">{new Date(it.at).toLocaleTimeString('zh-CN')}</span>
                  </div>
                  <div className="pp-small">{it.text}</div>
                  {(intel.otp || intel.payment) && (
                    <div className="pp-row pp-wrap-row">
                      {intel.otp && (
                        <button
                          type="button"
                          className="pp-mini-btn on"
                          onClick={() => void navigator.clipboard?.writeText(intel.otp!).then(() => app.toast(`已复制验证码 ${intel.otp}`, 'info'))}
                        >
                          验证码 {intel.otp} · 点此复制
                        </button>
                      )}
                      {intel.payment && (
                        <button
                          type="button"
                          className="pp-mini-btn on"
                          onClick={() => void app.recordNotifPaymentToLedger(it)}
                        >
                          {intel.payment.type === 'income' ? '+' : '-'}¥{intel.payment.amount} · 一键入账
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
