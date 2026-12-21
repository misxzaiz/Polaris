/**
 * 零依赖 WebGL2 2D 分层网格桌宠渲染器（Live2D 同原理）：
 * - 100% 兼容 Android WebView LocalServer.java 严格 CSP（零 WASM、零 eval、零外部 CDN）；
 * - Premultiplied Alpha 透明混合，完全消除绿边/白边/黑边杂色，与亮暗双主题自然融合；
 * - 异步纹理加载与缓存（支持 ./pet/* 静态打包资源、data: URL、https:// 与 temp: IndexedDB 异步水合）；
 * - 若设备不支持 WebGL2 或发生 webglcontextlost，自动优雅回退到 Canvas2D，绝不白屏黑屏。
 */
import { createGridMesh, deformPetMesh, resolveMotionSpriteFrame, type PetMeshGeometry } from './pet-mesh.ts';
import type { BoneWorldTransform, PetActorRuntime } from './pet-engine.ts';
import type { PetProportionLayout } from './pet-proportion.ts';
import type { PetFaceKind, PetLayeredAtlas } from './pet-types.ts';

const VERT_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;
uniform vec2 u_resolution;
uniform vec2 u_origin;
uniform vec2 u_scale;
out vec2 v_uv;
void main() {
  vec2 world = u_origin + a_pos * u_scale;
  vec2 clip = (world / u_resolution) * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = a_uv;
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform sampler2D u_tex2;
uniform float u_mix;
uniform float u_alpha;
out vec4 outColor;
void main() {
  vec4 c1 = texture(u_tex, v_uv);
  vec4 c2 = texture(u_tex2, v_uv);
  vec4 c = mix(c1, c2, u_mix);
  outColor = vec4(c.rgb * u_alpha, c.a * u_alpha);
}
`;

interface TexEntry {
  tex: WebGLTexture | null;
  ready: boolean;
  failed: boolean;
}

export type TempUrlResolver = (tempPath: string) => Promise<string | null>;

export class PetWebGLRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private posBuf: WebGLBuffer | null = null;
  private uvBuf: WebGLBuffer | null = null;
  private idxBuf: WebGLBuffer | null = null;
  private uRes: WebGLUniformLocation | null = null;
  private uOrigin: WebGLUniformLocation | null = null;
  private uScale: WebGLUniformLocation | null = null;
  private uAlpha: WebGLUniformLocation | null = null;
  private uTex0: WebGLUniformLocation | null = null;
  private uTex1: WebGLUniformLocation | null = null;
  private uMix: WebGLUniformLocation | null = null;

  private textures = new Map<string, TexEntry>();
  private meshes = new Map<string, PetMeshGeometry>();
  private exprMix = new Map<string, number>();
  /** 姿态帧入场/退场 120ms 淡入淡出状态（避免 base ↔ motionFrames 瞬间硬切） */
  private poseFade = new Map<
    string,
    { active: boolean; lastPoseUrl: string | null; enterStartSec: number; exitStartSec: number; exitFromUrl: string | null }
  >();
  private resolveTempUrl?: TempUrlResolver;
  private lost = false;

  constructor(canvas: HTMLCanvasElement, resolveTempUrl?: TempUrlResolver) {
    this.canvas = canvas;
    this.resolveTempUrl = resolveTempUrl;
    this.init();
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.lost = false;
      this.textures.clear();
      this.init();
    });
  }

  get available(): boolean {
    return Boolean(this.gl && this.program && !this.lost);
  }

  private init(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'default',
    });
    if (!gl) return;

    const compile = (type: number, src: string): WebGLShader | null => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return;

    const prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return;
    }

    this.gl = gl;
    this.program = prog;
    this.vao = gl.createVertexArray();
    this.posBuf = gl.createBuffer();
    this.uvBuf = gl.createBuffer();
    this.idxBuf = gl.createBuffer();
    this.uRes = gl.getUniformLocation(prog, 'u_resolution');
    this.uOrigin = gl.getUniformLocation(prog, 'u_origin');
    this.uScale = gl.getUniformLocation(prog, 'u_scale');
    this.uAlpha = gl.getUniformLocation(prog, 'u_alpha');
    this.uTex0 = gl.getUniformLocation(prog, 'u_tex');
    this.uTex1 = gl.getUniformLocation(prog, 'u_tex2');
    this.uMix = gl.getUniformLocation(prog, 'u_mix');
  }

  private getTexture(rawUrl: string): WebGLTexture | null {
    const gl = this.gl;
    if (!gl || !rawUrl) return null;
    const hit = this.textures.get(rawUrl);
    // 失败条目允许在下次访问时重试（避免瞬时加载失败导致永久黑/漏帧）
    if (hit && !hit.failed) return hit.ready ? hit.tex : null;

    const entry: TexEntry = { tex: null, ready: false, failed: false };
    this.textures.set(rawUrl, entry);

    const uploadImg = (src: string) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (!this.gl || this.lost) return;
        const tex = this.gl.createTexture();
        if (!tex) return;
        this.gl.bindTexture(this.gl.TEXTURE_2D, tex);
        this.gl.pixelStorei(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
        this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
        this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, img);
        entry.tex = tex;
        entry.ready = true;
      };
      img.onerror = () => {
        entry.failed = true;
      };
      img.src = src;
    };

    if ((rawUrl.startsWith('temp:') || rawUrl.startsWith('pet-asset:')) && this.resolveTempUrl) {
      void this.resolveTempUrl(rawUrl)
        .then((resolved) => {
          if (resolved) uploadImg(resolved);
          else entry.failed = true;
        })
        .catch(() => {
          entry.failed = true;
        });
    } else {
      uploadImg(rawUrl);
    }
    return null;
  }

  /** 主动预热一组图片 URL（如刚上传的 temp: 动作姿态帧），等首帧可用再播非循环动作 */
  async preloadUrls(urls: string[]): Promise<void> {
    if (!this.gl || this.lost) return;
    const tasks = urls.filter(Boolean).map(async (u) => {
      this.getTexture(u);
      const deadline = Date.now() + 1800;
      while (Date.now() < deadline) {
        const entry = this.textures.get(u);
        if (entry?.ready || entry?.failed) return;
        await new Promise((r) => setTimeout(r, 30));
      }
    });
    await Promise.all(tasks);
  }

  clear(cssW: number, cssH: number, dpr: number): void {
    const gl = this.gl;
    if (!gl || this.lost) return;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  drawAtlas(
    atlas: PetLayeredAtlas,
    actor: PetActorRuntime,
    transforms: Map<string, BoneWorldTransform>,
    face: PetFaceKind,
    opts: { cssW: number; cssH: number; originX: number; originY: number; reduceMotion?: boolean; layout?: PetProportionLayout },
  ): boolean {
    const gl = this.gl;
    if (!gl || !this.program || !this.vao || !this.posBuf || !this.uvBuf || !this.idxBuf || this.lost) return false;

    const layers = [...atlas.layers].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
    gl.useProgram(this.program);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform2f(this.uRes, opts.cssW, opts.cssH);
    gl.uniform2f(this.uOrigin, opts.originX, opts.originY);
    gl.uniform2f(this.uScale, actor.facing * actor.scale, actor.scale);
    gl.uniform1f(this.uAlpha, 1);

    let drewAny = false;
    for (const layer of layers) {
      // 仅预热立绘与表情变体；动作姿态帧改为按当前激活的动作按需预热，避免导入 50+ 帧动作包时首帧打满手机显存
      if (layer.variants) {
        for (const vUrl of Object.values(layer.variants)) {
          if (vUrl) this.getTexture(vUrl);
        }
      }
      const activeMotionSpec = layer.motionFrames?.[actor.motionId];
      if (activeMotionSpec?.frames?.length) {
        for (const fUrl of activeMotionSpec.frames) {
          if (fUrl) this.getTexture(fUrl);
        }
      }

      const fallbackBaseTex = this.getTexture(layer.url);
      const poseFrame = resolveMotionSpriteFrame(layer, actor.motionId, actor.motionTimeMs);

      const fadeKey = `${actor.characterId}:${layer.id}`;
      let fadeState = this.poseFade.get(fadeKey);
      if (!fadeState) {
        fadeState = { active: false, lastPoseUrl: null, enterStartSec: -1, exitStartSec: -1, exitFromUrl: null };
        this.poseFade.set(fadeKey, fadeState);
      }

      let tex0: WebGLTexture | null = fallbackBaseTex;
      let tex1: WebGLTexture | null = null;
      let finalMix = 0;
      let poseOffsetY = 0;
      let usingPoseFrame = false;
      const FADE_SEC = 0.12;

      if (poseFrame) {
        poseOffsetY = poseFrame.offsetY;
        const curPoseTex = this.getTexture(poseFrame.url);
        const prevPoseTex = this.getTexture(poseFrame.prevUrl);
        if (curPoseTex) {
          usingPoseFrame = true;
          if (!fadeState.active) {
            fadeState.active = true;
            fadeState.enterStartSec = actor.timeSec;
          }
          fadeState.lastPoseUrl = poseFrame.url;
          const enterElapsed = actor.timeSec - fadeState.enterStartSec;
          if (fallbackBaseTex && enterElapsed >= 0 && enterElapsed < FADE_SEC) {
            // 从立绘淡入首帧姿态（smoothstep 120ms）
            const s = enterElapsed / FADE_SEC;
            tex0 = fallbackBaseTex;
            tex1 = curPoseTex;
            finalMix = s * s * (3 - 2 * s);
          } else {
            tex0 = prevPoseTex ?? curPoseTex;
            tex1 = curPoseTex;
            finalMix = prevPoseTex && prevPoseTex !== curPoseTex ? poseFrame.mix : 1;
          }
        }
      } else if (fadeState.active) {
        fadeState.active = false;
        fadeState.exitStartSec = actor.timeSec;
        fadeState.exitFromUrl = fadeState.lastPoseUrl;
        fadeState.lastPoseUrl = null;
      }

      if (!usingPoseFrame) {
        // 未绑定独立动作帧（或刚退出动作帧回落站立图）
        if (!fallbackBaseTex) continue;
        const exitElapsed = actor.timeSec - fadeState.exitStartSec;
        const exitTex =
          fadeState.exitFromUrl && exitElapsed >= 0 && exitElapsed < FADE_SEC ? this.getTexture(fadeState.exitFromUrl) : null;
        if (exitTex) {
          const s = exitElapsed / FADE_SEC;
          tex0 = exitTex;
          tex1 = fallbackBaseTex;
          finalMix = s * s * (3 - 2 * s);
        } else {
          fadeState.exitFromUrl = null;
          tex0 = fallbackBaseTex;
          let targetOverlayUrl: string | null = null;
          let targetMix = 0;
          if (layer.variants) {
            if (face === 'happy' || face === 'shy' || face === 'wink') {
              targetOverlayUrl = layer.variants.happy || layer.variants.blink || null;
              targetMix = 1;
            } else if (face === 'sleepy') {
              targetOverlayUrl = layer.variants.blink || null;
              targetMix = 1;
            } else if (layer.variants[face]) {
              targetOverlayUrl = layer.variants[face]!;
              targetMix = 1;
            } else if (actor.blinkValue > 0.04 && layer.variants.blink) {
              targetOverlayUrl = layer.variants.blink;
              const bv = Math.max(0, Math.min(1, (actor.blinkValue - 0.1) / 0.72));
              targetMix = bv * bv * (3 - 2 * bv);
            }
          }

          const mixKey = `${actor.characterId}:${layer.id}`;
          const prevMix = this.exprMix.get(mixKey) ?? 0;
          const curMix =
            actor.blinkValue > 0.04 && face === 'normal'
              ? targetMix
              : prevMix + (targetMix - prevMix) * 0.22;
          this.exprMix.set(mixKey, curMix);

          tex1 = targetOverlayUrl ? this.getTexture(targetOverlayUrl) : null;
          finalMix = tex1 ? Math.max(0, Math.min(1, curMix)) : 0;
        }
      }

      if (!tex0) continue;

      const meshKey = `${layer.id}:${layer.cols ?? 12}x${layer.rows ?? 14}`;
      let mesh = this.meshes.get(meshKey);
      if (!mesh) {
        mesh = createGridMesh(layer.cols ?? 12, layer.rows ?? 14);
        this.meshes.set(meshKey, mesh);
      }

      deformPetMesh(mesh, layer, {
        width: atlas.width,
        height: atlas.height,
        actor,
        transforms,
        reduceMotion: opts.reduceMotion,
        layout: opts.layout,
        hasPoseFrame: usingPoseFrame,
      });

      gl.uniform2f(this.uOrigin, opts.originX, opts.originY + poseOffsetY * actor.scale);

      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.uvs, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex0);
      gl.uniform1i(this.uTex0, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, tex1 ?? tex0);
      gl.uniform1i(this.uTex1, 1);
      gl.uniform1f(this.uMix, finalMix);

      gl.drawElements(gl.TRIANGLES, mesh.indices.length, gl.UNSIGNED_SHORT, 0);
      drewAny = true;
    }

    gl.bindVertexArray(null);
    return drewAny;
  }

  dispose(): void {
    const gl = this.gl;
    if (!gl) return;
    for (const t of this.textures.values()) {
      if (t.tex) gl.deleteTexture(t.tex);
    }
    this.textures.clear();
    if (this.posBuf) gl.deleteBuffer(this.posBuf);
    if (this.uvBuf) gl.deleteBuffer(this.uvBuf);
    if (this.idxBuf) gl.deleteBuffer(this.idxBuf);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.program) gl.deleteProgram(this.program);
    this.gl = null;
  }
}
