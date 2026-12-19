/** map-engine.mjs 的类型声明（引擎本体是纯 JS，供 TS 组件引用） */
export declare function w2g(lng: number, lat: number): [number, number];
export declare function g2w(lng: number, lat: number): [number, number];
export declare const geo: { w2g: typeof w2g; g2w: typeof g2w };
export declare function lng2x(lng: number, z: number): number;
export declare function lat2y(lat: number, z: number): number;
export declare function x2lng(x: number, z: number): number;
export declare function y2lat(y: number, z: number): number;
export declare function mpp(lat: number, z: number): number;
export declare function haver(a1: number, o1: number, a2: number, o2: number): number;
export declare function freeTileUrl(x: number, y: number, z: number, layer: string): string;
export declare function parsePolyline(s: string): number[][][];

export declare function createMapEngine(opts?: {
  tileUrl?: (x: number, y: number, z: number, layer: string) => string;
  getTileUrl?: (x: number, y: number, z: number, layer: string) => string;
  marker?: { lngWgs: number; latWgs: number; acc?: number };
  zoom?: number;
  height?: number;
  onChange?: (state: { lngWgs: number; latWgs: number; z: number }) => void;
  extraMarkers?: { lng: number; lat: number; label?: string; gcj?: boolean }[];
  route?: { polyline: string; color?: string };
}): {
  attach(el: HTMLElement): void;
  detach(): void;
  schedule(): void;
  setLayer(l: 'std' | 'sat' | 'lbl'): void;
  readonly layer: string;
  setHome(lngWgs: number, latWgs: number, acc?: number): void;
  home(): void;
  setCenter(lngWgs: number, latWgs: number, z?: number): void;
  getCenter(): { lngWgs: number; latWgs: number; z: number };
  setMeasure(on: boolean): void;
  readonly measureOn: boolean;
  readonly measureCount: number;
  on(ev: string, fn: (payload?: unknown) => void): void;
  off(ev: string, fn: (payload?: unknown) => void): void;
};
