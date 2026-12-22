export declare function outCN(lng: number, lat: number): boolean;
export declare function w2g(lng: number, lat: number): [number, number];
export declare function g2w(lng: number, lat: number): [number, number];
export declare function lng2x(lng: number, z: number): number;
export declare function lat2y(lat: number, z: number): number;
export declare function x2lng(x: number, z: number): number;
export declare function y2lat(y: number, z: number): number;
export declare function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number;
export declare const haver: typeof haversineMeters;
