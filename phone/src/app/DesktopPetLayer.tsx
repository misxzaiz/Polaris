/**
 * 应用内 60fps 2D 可动桌宠交互浮层（DesktopPetLayer）：
 * - 纯 2D WebGL2 12×14 网格 + 多姿态动作帧（motionFrames）+ Canvas2D 白模/饰品/粒子双层渲染；
 * - 任意物理操控：拎起拖拽、抛掷重力弹跳、摸头冒爱心、单击互动、双指捏合缩放；
 * - 长按或双击弹出手机原生手感的「底部单手动作抽屉（Bottom Sheet）」：大触控目标、横向切角色、防误触工具栏，绝不挤占角色或遮挡顶栏；
 * - 严格遵守界面纪律：z-index=46（不压双悬浮球/Toast/Lightbox），坐标与气泡严格夹取在 TOP_SAFE(58px) 下方绝不挡 .pp-topbar。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CLICK_SLOP, EDGE_PAD, TOP_SAFE } from '../core/floating-orbs.ts';
import { RuleBrain, applyDriveDelta, currentTimePeriod } from '../core/pet-behaviors.ts';
import {
  clampPetPosition,
  computeBoneWorldTransforms,
  createPetActorRuntime,
  defaultPetBounds,
  renderPetActor,
  setPetCanvasTempResolver,
  spawnActorParticles,
  startActorMotion,
  stepPetActor,
  triggerActorSquash,
  type PetActorRuntime,
} from '../core/pet-engine.ts';
import { PetWebGLRenderer } from '../core/pet-renderer-webgl.ts';
import { resolvePetLayout } from '../core/pet-proportion.ts';
import { isStoredAssetUrl } from '../core/backup.ts';
import { equipPartOnCharacter, getAllMotions, getAllParts, getAllRigs, unequipPartOnCharacter } from '../core/pet.ts';
import type { PetIntent, WorldEvent, WorldPercept } from '../core/pet-types.ts';
import { app } from './controller.ts';
import { useStore } from './store.ts';

const LONG_PRESS_MS = 460;

export function DesktopPetLayer(): React.JSX.Element | null {
  const bundle = useStore(app.store, (s) => s.petBundle);
  const page = useStore(app.store, (s) => s.page);
  const drawerOpen = useStore(app.store, (s) => s.drawerOpen);
  const panelHubOpen = useStore(app.store, (s) => s.panelHubOpen);
  const studyActive = useStore(app.store, (s) => s.studyActive);
  const reduceMotion = useStore(app.store, (s) => s.settings.ui.chrome.reduceMotion);

  const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const glRendererRef = useRef<PetWebGLRenderer | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hitboxRef = useRef<HTMLDivElement | null>(null);
  const actorRef = useRef<PetActorRuntime | null>(null);
  const bundleRef = useRef(bundle);
  bundleRef.current = bundle;

  const [menuOpen, setMenuOpen] = useState(false);
  const [resolvedAvatarUrl, setResolvedAvatarUrl] = useState('');
  const [hud, setHud] = useState<{ x: number; y: number; w: number; h: number; bubble: string }>({
    x: 280,
    y: 620,
    w: 112,
    h: 132,
    bubble: '',
  });

  const brainRef = useRef<RuleBrain | null>(null);
  if (!brainRef.current) {
    brainRef.current = new RuleBrain(() => bundleRef.current?.rules ?? []);
  }

  const recentEventsRef = useRef<WorldEvent[]>([]);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStartRef = useRef<{ dist: number; scale: number } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    sx: number;
    sy: number;
    ox: number;
    oy: number;
    lastX: number;
    lastY: number;
    lastT: number;
    moved: boolean;
    longPressed: boolean;
    localRatioY: number;
    longPressTimer?: number;
  } | null>(null);
  const lastTapRef = useRef(0);
  const menuOpenedAtRef = useRef(0);

  const activeChar = useMemo(() => {
    if (!bundle) return null;
    return bundle.characters.find((c) => c.id === bundle.prefs.activeCharacterId) ?? bundle.characters[0] ?? null;
  }, [bundle]);

  const rawAvatarSrc = activeChar?.atlas?.avatarUrl || activeChar?.spriteBase?.idleUrl || '';

  useEffect(() => {
    setPetCanvasTempResolver(async (tempPath) => {
      const res = await app.readTempFileItem(tempPath);
      if (!res?.content?.data) return null;
      return `data:${res.meta.mime || 'image/png'};base64,${res.content.data}`;
    });
  }, []);

  useEffect(() => {
    if (!rawAvatarSrc) {
      setResolvedAvatarUrl('');
      return;
    }
    if (!isStoredAssetUrl(rawAvatarSrc)) {
      setResolvedAvatarUrl(rawAvatarSrc);
      return;
    }
    let alive = true;
    void app.resolvePetImageDataUrl(rawAvatarSrc).then((u) => {
      if (alive) setResolvedAvatarUrl(u || '');
    });
    return () => {
      alive = false;
    };
  }, [rawAvatarSrc]);

  const rigsMap = useMemo(() => new Map((bundle ? getAllRigs(bundle) : []).map((r) => [r.id, r])), [bundle]);
  const partsMap = useMemo(() => new Map((bundle ? getAllParts(bundle) : []).map((p) => [p.id, p])), [bundle]);
  const motionsMap = useMemo(() => new Map((bundle ? getAllMotions(bundle) : []).map((m) => [m.id, m])), [bundle]);

  const rigsRef = useRef(rigsMap);
  rigsRef.current = rigsMap;
  const partsRef = useRef(partsMap);
  partsRef.current = partsMap;
  const motionsRef = useRef(motionsMap);
  motionsRef.current = motionsMap;

  const visible = Boolean(
    bundle?.prefs.enabled &&
      activeChar &&
      !(bundle.prefs.autoHideOnPanels && (page === 'settings' || drawerOpen || panelHubOpen || studyActive)),
  );

  // 执行标准 PetIntent 队列（RuleBrain / 手势 / AI react / 未来自主意识共用）
  const executeIntents = useCallback((intents: PetIntent[], actor: PetActorRuntime) => {
    const b = bundleRef.current;
    if (!b) return;
    const ch = b.characters.find((c) => c.id === actor.characterId) ?? b.characters[0];
    const rig = ch ? rigsRef.current.get(ch.rigId) : undefined;
    const bounds = defaultPetBounds(window.innerWidth, window.innerHeight);

    for (const intent of intents) {
      if (intent.type === 'play_motion') {
        const clip = motionsRef.current.get(intent.motionId);
        startActorMotion(actor, intent.motionId, clip, intent.loop);
      } else if (intent.type === 'set_face') {
        actor.faceOverride = intent.face;
        actor.faceUntilMs = Date.now() + (intent.durationMs ?? 3200);
      } else if (intent.type === 'say') {
        if (b.prefs.bubblesEnabled) {
          actor.bubbleText = intent.text;
          actor.bubbleUntilMs = Date.now() + (intent.durationMs ?? 3400);
        }
      } else if (intent.type === 'spawn_particles') {
        spawnActorParticles(actor, intent.kind, intent.count ?? 4);
      } else if (intent.type === 'move_to' && rig) {
        const halfW = rig.width * actor.scale * 0.45;
        let tx = actor.x;
        let ty = actor.y;
        if (intent.target === 'left_edge') tx = EDGE_PAD + halfW;
        else if (intent.target === 'right_edge') tx = bounds.width - EDGE_PAD - halfW;
        else if (intent.target === 'center') tx = bounds.width / 2;
        else if (intent.target === 'random') {
          tx = EDGE_PAD + halfW + Math.random() * Math.max(40, bounds.width - (EDGE_PAD + halfW) * 2);
          ty = bounds.height - bounds.bottomSafe;
        } else {
          tx = intent.target.x;
          ty = intent.target.y;
        }
        const c = clampPetPosition(tx, ty, rig, actor.scale, bounds);
        actor.moveTarget = { x: c.x, y: c.y };
        startActorMotion(actor, 'walk', motionsRef.current.get('walk'), true);
      } else if (intent.type === 'vibrate') {
        void app.vibrateLight(intent.ms ?? 20);
      } else if (intent.type === 'speak') {
        void app.speak(intent.text).catch(() => {});
      } else if (intent.type === 'open_panel') {
        app.openPanelHub(intent.panelId);
      } else if (intent.type === 'ask_ai') {
        window.dispatchEvent(new CustomEvent('polaris:ask', { detail: intent.prompt }));
      } else if (intent.type === 'equip_part' && ch && rig) {
        const updated = equipPartOnCharacter(ch, rig, intent.slot, intent.part, 'add');
        void app.savePetBundle({ ...b, characters: b.characters.map((x) => (x.id === ch.id ? updated : x)) }).catch(() => {});
      } else if (intent.type === 'unequip_slot' && ch) {
        const updated = unequipPartOnCharacter(ch, intent.slot, intent.partId);
        void app.savePetBundle({ ...b, characters: b.characters.map((x) => (x.id === ch.id ? updated : x)) }).catch(() => {});
      } else if (intent.type === 'switch_outfit' && ch) {
        const hit = ch.outfits.find((o) => o.id === intent.outfitId || o.name === intent.outfitId);
        if (hit) {
          const updated = {
            ...ch,
            palette: hit.palette ? { ...ch.palette, ...hit.palette } : ch.palette,
            equipped: structuredClone(hit.equipped),
            activeOutfitId: hit.id,
            updatedAt: Date.now(),
          };
          void app.savePetBundle({ ...b, characters: b.characters.map((x) => (x.id === ch.id ? updated : x)) }).catch(() => {});
        }
      }
    }
  }, []);

  const fireWorldEvent = useCallback(
    (ev: WorldEvent) => {
      const b = bundleRef.current;
      const actor = actorRef.current;
      if (!b || !actor) return;
      const ch = b.characters.find((c) => c.id === actor.characterId) ?? b.characters[0];
      if (!ch) return;

      recentEventsRef.current = [...recentEventsRef.current.slice(-9), ev];
      const percept: WorldPercept = {
        worldId: 'overlay',
        now: ev.at || Date.now(),
        timePeriod: currentTimePeriod(ev.at),
        bounds: defaultPetBounds(window.innerWidth, window.innerHeight),
        objects: [],
        otherActors: [],
        recentEvents: recentEventsRef.current,
      };
      const intents = brainRef.current!.onEvent(ch, ev, percept);
      if (intents.length) {
        executeIntents(intents, actor);
        const matchedRule = b.rules.find((r) => r.enabled && r.trigger === ev.kind && r.driveDelta);
        if (matchedRule?.driveDelta) {
          const nextDrives = applyDriveDelta(ch.drives, matchedRule.driveDelta);
          const nextChars = b.characters.map((x) => (x.id === ch.id ? { ...x, drives: nextDrives } : x));
          app.savePetDrivesDebounced(nextChars);
        }
      }
      if (ev.kind === 'pet.tap' || ev.kind === 'pet.pat_head' || ev.kind === 'pet.drag_start') {
        app.notePetInteraction(ev.kind === 'pet.pat_head' ? '摸了摸头' : ev.kind === 'pet.drag_start' ? '拎起来晃了晃' : '轻点了桌宠');
      }
    },
    [executeIntents],
  );

  // 初始化或切换角色时保持物理坐标平滑延续
  useEffect(() => {
    if (!bundle || !activeChar) return;
    const rig = rigsMap.get(activeChar.rigId) ?? rigsMap.values().next().value;
    if (!rig) return;
    const bounds = defaultPetBounds(window.innerWidth, window.innerHeight);
    const prev = actorRef.current;
    if (!prev) {
      actorRef.current = createPetActorRuntime(activeChar.id, rig, bounds, {
        x: bundle.prefs.pos?.x,
        y: bundle.prefs.pos?.y,
        scale: bundle.prefs.scale,
      });
    } else {
      prev.characterId = activeChar.id;
      prev.scale = bundle.prefs.scale;
      const c = clampPetPosition(prev.x, prev.y, rig, prev.scale, bounds);
      prev.x = c.x;
      prev.y = c.y;
    }
  }, [bundle?.prefs.activeCharacterId, bundle?.prefs.scale, activeChar?.rigId, rigsMap]);

  // 订阅宿主的桌宠事件与 AI 直接下发的意图
  useEffect(() => {
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent<WorldEvent>).detail;
      if (detail) fireWorldEvent(detail);
    };
    const onIntents = (e: Event) => {
      const detail = (e as CustomEvent<{ intents: PetIntent[]; characterId?: string }>).detail;
      if (detail?.intents?.length && actorRef.current) {
        executeIntents(detail.intents, actorRef.current);
      }
    };
    const onPointerLook = (e: PointerEvent) => {
      const a = actorRef.current;
      if (!a || a.dragging) return;
      const b = bundleRef.current;
      const ch = b?.characters.find((c) => c.id === a.characterId) ?? b?.characters[0];
      const layout = resolvePetLayout(ch);
      const eyeOffsetY = (ch?.atlas?.height ?? layout.atlasHeight) * layout.eyeHeightFrac;
      const dx = e.clientX - a.x;
      const dy = e.clientY - (a.y - eyeOffsetY * a.scale);
      const dist = Math.max(40, Math.hypot(dx, dy));
      a.targetGazeX = Math.max(-1, Math.min(1, dx / dist));
      a.targetGazeY = Math.max(-1, Math.min(1, dy / dist));
    };
    window.addEventListener('polaris:pet-event', onEvent);
    window.addEventListener('polaris:pet-intents', onIntents);
    window.addEventListener('pointerdown', onPointerLook, { passive: true });
    return () => {
      window.removeEventListener('polaris:pet-event', onEvent);
      window.removeEventListener('polaris:pet-intents', onIntents);
      window.removeEventListener('pointerdown', onPointerLook);
    };
  }, [fireWorldEvent, executeIntents]);

  // 60fps 2D 主循环（WebGL2 漫级多姿态网格 + Canvas2D 素体白模/饰品/粒子双层合成；切后台自动停帧）
  useEffect(() => {
    if (!visible) {
      glRendererRef.current?.dispose();
      glRendererRef.current = null;
      return;
    }
    if (glCanvasRef.current && !glRendererRef.current) {
      glRendererRef.current = new PetWebGLRenderer(glCanvasRef.current, async (tempPath) => {
        const res = await app.readTempFileItem(tempPath);
        if (!res?.content?.data) return null;
        return `data:${res.meta.mime || 'image/png'};base64,${res.content.data}`;
      });
    }
    let rafId = 0;
    let lastTs = performance.now();
    let lastHudSync = 0;
    let idleSent = false;

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      if (document.hidden) {
        lastTs = now;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      const b = bundleRef.current;
      const actor = actorRef.current;
      const canvas = canvasRef.current;
      if (!b || !actor || !canvas) return;
      const ch = b.characters.find((c) => c.id === actor.characterId) ?? b.characters[0];
      if (!ch) return;
      const rig = rigsRef.current.get(ch.rigId) ?? rigsRef.current.values().next().value;
      if (!rig) return;

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const dpr = Math.min(1.75, window.devicePixelRatio || 1);
      const cw = Math.round(vw * dpr);
      const chPx = Math.round(vh * dpr);
      if (canvas.width !== cw || canvas.height !== chPx) {
        canvas.width = cw;
        canvas.height = chPx;
      }

      const bounds = defaultPetBounds(vw, vh);
      const stepRes = stepPetActor(actor, rig, motionsRef.current, bounds, dt, {
        physicsEnabled: b.prefs.physicsEnabled,
        reduceMotion,
        edgePeek: b.prefs.edgePeek,
        nowMs: Date.now(),
      });

      if (stepRes.landed) {
        fireWorldEvent({ kind: 'pet.throw_land', at: Date.now() });
      }
      if (actor.idleSec > 45 && !idleSent && actor.motionId === 'idle') {
        idleSent = true;
        fireWorldEvent({ kind: 'pet.idle_timeout', at: Date.now() });
      } else if (actor.idleSec < 5) {
        idleSent = false;
      }

      const peekShift = actor.peekingSide === 'left' ? -18 * actor.scale : actor.peekingSide === 'right' ? 18 * actor.scale : 0;
      let atlasDrawnByWebGL = false;
      const glr = glRendererRef.current;
      if (glr && glr.available) {
        glr.clear(vw, vh, dpr);
        if (ch.atlas?.layers.length) {
          const { transforms, face } = computeBoneWorldTransforms(actor, rig, motionsRef.current, reduceMotion);
          atlasDrawnByWebGL = glr.drawAtlas(ch.atlas, actor, transforms, face, {
            cssW: vw,
            cssH: vh,
            originX: actor.x + peekShift,
            originY: actor.y,
            reduceMotion,
            layout: resolvePetLayout(ch),
          });
        }
      }

      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, vw, vh);
        renderPetActor(ctx, actor, {
          character: ch,
          rig,
          partsMap: partsRef.current,
          motions: motionsRef.current,
          reduceMotion,
          atlasDrawnByWebGL,
          showSkeletonOverlay: b.prefs.showSkeletonOverlay !== false,
        });
      }

      const w = Math.round(rig.width * actor.scale * 0.88);
      const h = Math.round(rig.height * actor.scale);
      const hb = hitboxRef.current;
      if (hb) {
        hb.style.width = `${w}px`;
        hb.style.height = `${h}px`;
        hb.style.transform = `translate3d(${Math.round(actor.x + peekShift - w / 2)}px, ${Math.round(actor.y - h)}px, 0)`;
      }

      if (now - lastHudSync > 80) {
        lastHudSync = now;
        setHud((prev) => {
          const bx = Math.round(actor.x);
          const by = Math.round(actor.y);
          if (prev.x === bx && prev.y === by && prev.w === w && prev.h === h && prev.bubble === actor.bubbleText) {
            return prev;
          }
          return { x: bx, y: by, w, h, bubble: actor.bubbleText };
        });
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      glRendererRef.current?.dispose();
      glRendererRef.current = null;
    };
  }, [visible, reduceMotion, fireWorldEvent]);

  if (!visible || !bundle || !activeChar) return null;

  const openQuickSheet = () => {
    menuOpenedAtRef.current = Date.now();
    setMenuOpen(true);
    void app.vibrateLight(22);
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const actor = actorRef.current;
    if (!actor) return;

    if (pointersRef.current.size === 2) {
      if (dragRef.current?.longPressTimer) window.clearTimeout(dragRef.current.longPressTimer);
      dragRef.current = null;
      actor.dragging = false;
      const pts = [...pointersRef.current.values()];
      const dist = Math.max(20, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      pinchStartRef.current = { dist, scale: actor.scale };
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const localRatioY = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    const lpTimer = window.setTimeout(() => {
      if (dragRef.current && !dragRef.current.moved) {
        dragRef.current.longPressed = true;
        openQuickSheet();
      }
    }, LONG_PRESS_MS);

    dragRef.current = {
      pointerId: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      ox: actor.x,
      oy: actor.y,
      lastX: e.clientX,
      lastY: e.clientY,
      lastT: performance.now(),
      moved: false,
      longPressed: false,
      localRatioY,
      longPressTimer: lpTimer,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const actor = actorRef.current;
    if (!actor) return;

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = [...pointersRef.current.values()];
      const dist = Math.max(20, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
      const nextScale = Math.max(0.5, Math.min(2.2, pinchStartRef.current.scale * (dist / pinchStartRef.current.dist)));
      actor.scale = Math.round(nextScale * 100) / 100;
      return;
    }

    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (d.longPressed) return;
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) > CLICK_SLOP) {
      d.moved = true;
      if (d.longPressTimer) window.clearTimeout(d.longPressTimer);
      setMenuOpen(false);
      actor.dragging = true;
      actor.moveTarget = null;
      fireWorldEvent({ kind: 'pet.drag_start', at: Date.now() });
    }
    if (d.moved) {
      const now = performance.now();
      const dt = Math.max(0.008, (now - d.lastT) / 1000);
      actor.vx = Math.max(-1400, Math.min(1400, (e.clientX - d.lastX) / dt));
      actor.vy = Math.max(-1400, Math.min(1400, (e.clientY - d.lastY) / dt));
      d.lastX = e.clientX;
      d.lastY = e.clientY;
      d.lastT = now;

      const rig = rigsMap.get(activeChar.rigId) ?? rigsMap.values().next().value;
      if (rig) {
        const bounds = defaultPetBounds(window.innerWidth, window.innerHeight);
        const c = clampPetPosition(d.ox + dx, d.oy + dy, rig, actor.scale, bounds);
        actor.x = c.x;
        actor.y = c.y;
      }
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(e.pointerId);
    const actor = actorRef.current;
    if (!actor) return;

    if (pinchStartRef.current && pointersRef.current.size < 2) {
      pinchStartRef.current = null;
      void app.updatePetPrefs({ scale: actor.scale });
      return;
    }

    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (d.longPressTimer) window.clearTimeout(d.longPressTimer);
    dragRef.current = null;

    if (d.longPressed) return;

    if (d.moved) {
      actor.dragging = false;
      if (actor.motionId === 'drag_dangle') {
        startActorMotion(actor, 'idle', motionsMap.get('idle'), true);
      }
      void app.updatePetPrefs({ pos: { x: Math.round(actor.x), y: Math.round(actor.y) } });
      return;
    }

    const now = Date.now();
    if (now - lastTapRef.current < 300) {
      lastTapRef.current = 0;
      if (menuOpen) setMenuOpen(false);
      else openQuickSheet();
      triggerActorSquash(actor, 1.15, 0.88);
      fireWorldEvent({ kind: 'pet.double_tap', at: now });
      return;
    }
    lastTapRef.current = now;
    setMenuOpen(false);
    triggerActorSquash(actor, 1.14, 0.88);
    if (d.localRatioY <= 0.44) {
      fireWorldEvent({ kind: 'pet.pat_head', at: now });
    } else {
      fireWorldEvent({ kind: 'pet.tap', at: now });
    }
  };

  const bubbleLeft = Math.max(10, Math.min(window.innerWidth - 220, hud.x - 105));
  const bubbleTop = Math.max(TOP_SAFE + 4, hud.y - hud.h - 56);
  const avatarSrc = resolvedAvatarUrl;

  const runQuickAction = (fn: () => void) => {
    setMenuOpen(false);
    fn();
  };

  return (
    <div className="pp-pet-root" data-testid="desktop-pet-layer">
      <canvas ref={glCanvasRef} className="pp-pet-canvas" aria-hidden="true" />
      <canvas ref={canvasRef} className="pp-pet-canvas" aria-hidden="true" />
      <div
        ref={hitboxRef}
        className="pp-pet-hitbox"
        role="button"
        tabIndex={0}
        aria-label={`桌宠 ${activeChar.name}（可拖拽、摸头或长按呼出动作抽屉）`}
        data-testid="desktop-pet-hitbox"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      />

      {hud.bubble && (
        <div
          className="pp-pet-bubble"
          data-testid="desktop-pet-bubble"
          style={{ left: bubbleLeft, top: bubbleTop }}
          onClick={() => {
            if (actorRef.current) actorRef.current.bubbleText = '';
            setHud((h) => ({ ...h, bubble: '' }));
          }}
        >
          {hud.bubble}
        </div>
      )}

      {/* 手机单手友好的底部快捷动作抽屉（替代原本挤在角色身旁的小浮框） */}
      {menuOpen && (
        <>
          <div
            className="pp-pet-sheet-scrim"
            data-testid="desktop-pet-menu-scrim"
            onPointerDown={(e) => {
              e.stopPropagation();
              if (Date.now() - menuOpenedAtRef.current < 350) return;
              setMenuOpen(false);
            }}
          />
          <div
            className="pp-pet-sheet"
            role="dialog"
            aria-label="桌宠快捷动作"
            data-testid="desktop-pet-menu"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="pp-pet-sheet-handle" aria-hidden="true" />

            <div className="pp-pet-sheet-head">
              {avatarSrc ? (
                <img className="pp-pet-sheet-avatar" src={avatarSrc} alt="" />
              ) : (
                <span className="pp-pet-sheet-avatar is-fallback">✦</span>
              )}
              <div className="pp-grow" style={{ minWidth: 0 }}>
                <div className="pp-pet-sheet-title">{activeChar.name}</div>
                <div className="pp-pet-sheet-meta">
                  心情 {activeChar.drives.mood} · 亲密 {activeChar.drives.affection} · 缩放 {Math.round(bundle.prefs.scale * 100)}%
                </div>
              </div>
              <button
                type="button"
                className="pp-pet-sheet-close"
                aria-label="关闭桌宠动作面板"
                onClick={() => setMenuOpen(false)}
              >
                ✕
              </button>
            </div>

            <div className="pp-pet-sheet-actions">
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() =>
                  runQuickAction(() => {
                    if (actorRef.current) executeIntents([{ type: 'play_motion', motionId: 'wave_hi', loop: false }], actorRef.current);
                  })
                }
              >
                <span className="pp-pet-act-ic">👋</span>
                <span>挥挥手</span>
              </button>
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() =>
                  runQuickAction(() => {
                    if (actorRef.current) {
                      const b = defaultPetBounds(window.innerWidth, window.innerHeight);
                      actorRef.current.y = b.height - b.bottomSafe + 8;
                      actorRef.current.vx = 0;
                      actorRef.current.vy = 0;
                      executeIntents([{ type: 'play_motion', motionId: 'sit_edge', loop: true }], actorRef.current);
                    }
                  })
                }
              >
                <span className="pp-pet-act-ic">🪑</span>
                <span>坐底栏</span>
              </button>
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() =>
                  runQuickAction(() => {
                    if (actorRef.current) executeIntents([{ type: 'move_to', target: 'random' }], actorRef.current);
                  })
                }
              >
                <span className="pp-pet-act-ic">🚶</span>
                <span>去溜达</span>
              </button>
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() =>
                  runQuickAction(() => {
                    if (actorRef.current) executeIntents([{ type: 'play_motion', motionId: 'dance_bounce', loop: false }], actorRef.current);
                  })
                }
              >
                <span className="pp-pet-act-ic">🎵</span>
                <span>跳支舞</span>
              </button>
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() => runQuickAction(() => fireWorldEvent({ kind: 'pet.pat_head', at: Date.now() }))}
              >
                <span className="pp-pet-act-ic">✨</span>
                <span>摸摸头</span>
              </button>
              <button
                type="button"
                className="pp-pet-act-btn"
                onClick={() =>
                  runQuickAction(() => {
                    if (actorRef.current) executeIntents([{ type: 'play_motion', motionId: 'sleep_zzz', loop: true }], actorRef.current);
                  })
                }
              >
                <span className="pp-pet-act-ic">💤</span>
                <span>打个盹</span>
              </button>
            </div>

            {bundle.characters.length > 1 && (
              <div className="pp-pet-sheet-chars" aria-label="快速切换角色">
                {bundle.characters.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`pp-pet-char-chip${c.id === activeChar.id ? ' is-on' : ''}`}
                    onClick={() => {
                      void app.updatePetPrefs({ activeCharacterId: c.id });
                    }}
                  >
                    {c.name}
                  </button>
                ))}
              </div>
            )}

            <div className="pp-pet-sheet-foot">
              <button
                type="button"
                className="pp-pet-foot-primary"
                onClick={() =>
                  runQuickAction(() => {
                    app.openPanelHub('pet');
                  })
                }
              >
                打开桌宠工坊
              </button>
              <button
                type="button"
                className="pp-pet-foot-ghost"
                onClick={() =>
                  runQuickAction(() => {
                    void app.updatePetPrefs({ enabled: false });
                    app.toast('桌宠已休息，可随时在 /pet 唤醒', 'info');
                  })
                }
              >
                先休息
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
