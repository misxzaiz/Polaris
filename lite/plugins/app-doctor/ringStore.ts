/** 环形缓冲脏标与查询辅助（collector 与面板之间解耦用） */
let dirty = 0;

export function markDirty(): void {
  dirty++;
}

export function dirtyCount(): number {
  return dirty;
}

/** 最近 N 条（从 buffer 复制；collector 未装时返回空） */
export function pushRecent(): void {
  /* 占位：实际缓冲在 collector 模块内，避免循环依赖 */
}
