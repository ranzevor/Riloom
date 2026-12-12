declare module "lcms-wasm" {
  export const cmsFLAGS_NOOPTIMIZE: number;
  export const INTENT_RELATIVE_COLORIMETRIC: number;
  export default function init(): Promise<{
    _malloc(bytes: number): number;
    _free(pointer: number): void;
    HEAPU8: Uint8Array;
    _cmsOpenProfileFromMem(pointer: number, length: number): number;
    cmsCloseProfile(handle: number): void;
    cmsCreateXYZProfile(): number;
    cmsFormatterForColorspaceOfProfile(
      handle: number,
      bytes: number,
      float: boolean,
    ): number;
    cmsCreateTransform(
      source: number,
      srcFormat: number,
      target: number,
      dstFormat: number,
      intent: number,
      flags: number,
    ): number;
    cmsDoTransform(
      handle: number,
      data: Uint8Array | Uint16Array,
      count: number,
    ): Float32Array;
    cmsDeleteTransform(handle: number): void;
  }>;
}
