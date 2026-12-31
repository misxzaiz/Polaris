import { attachmentsToContent, releaseAttach, type Attach } from './attachments.ts';
import type { UserContent } from '../core/types.ts';

const PREFIX = 'polaris-phone.draft.';

// 只持久化文字。WebView 禁用存储或配额不足时，内存中的同一份草稿依然可编辑。
function readText(id: string): string {
  try { return sessionStorage.getItem(PREFIX + id) ?? ''; } catch { return ''; }
}

function saveText(id: string, text: string): void {
  try {
    if (text) sessionStorage.setItem(PREFIX + id, text);
    else sessionStorage.removeItem(PREFIX + id);
  } catch { /* 以内存为准 */ }
}

interface DraftSnapshot {
  text: string;
  attaches: Attach[];
  pendingFiles: number;
}

/** 异步动作捕获这个对象而非当前组件或可变的前台 ID。建会话只迁移键，不换对象。 */
export class ComposerDraft {
  private id: string;
  private discarded = false;

  promote(id: string): void {
    saveText(this.id, '');
    this.id = id;
    saveText(id, this.snapshot.text);
  }

  dispose(): void {
    this.discarded = true;
    saveText(this.id, '');
    this.snapshot.attaches.forEach(releaseAttach);
    this.snapshot = { text: '', attaches: [], pendingFiles: 0 };
    this.subscribers.clear();
  }
  private snapshot: DraftSnapshot;
  private readonly subscribers = new Set<() => void>();

  constructor(id: string) {
    this.id = id;
    this.snapshot = { text: readText(id), attaches: [], pendingFiles: 0 };
  }

  readonly getSnapshot = (): DraftSnapshot => this.snapshot;
  readonly subscribe = (fn: () => void): (() => void) => {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  };

  private update(patch: Partial<DraftSnapshot>): void {
    if (this.discarded) { patch.attaches?.forEach(releaseAttach); return; }
    if (patch.text !== undefined && patch.text !== this.snapshot.text) saveText(this.id, patch.text);
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.subscribers) fn();
  }

  setText(text: string): void {
    this.update({ text });
  }

  add(attaches: Attach[], text = ''): void {
    const prev = this.snapshot;
    this.update({
      text: text && prev.text.trim() ? `${prev.text}\n${text}` : text || prev.text,
      attaches: [...prev.attaches, ...attaches],
    });
  }

  remove(attach: Attach): void {
    if (!this.snapshot.attaches.includes(attach)) return;
    this.update({ attaches: this.snapshot.attaches.filter((a) => a !== attach) });
    releaseAttach(attach);
  }

  async submit(send: (content: UserContent) => Promise<boolean> | void): Promise<void> {
    const { text, attaches, pendingFiles } = this.snapshot;
    if (pendingFiles || (!text.trim() && !attaches.length)) return;
    // 首次 await 前同步取走这一份。重复点击、回车和语音直发不能再次取走同一消息。
    this.update({ text: '', attaches: [] });
    let accepted = false;
    try {
      accepted = (await send(attachmentsToContent(text.trim(), attaches))) !== false;
    } finally {
      if (accepted) {
        attaches.forEach(releaseAttach);
      } else {
        // 失败期间可能已经在同一草稿继续写；按原顺序合并，不能覆盖新内容或依赖前台输入框。
        const next = this.snapshot;
        this.update({
          text: text && next.text ? `${text}\n${next.text}` : text || next.text,
          attaches: [...attaches, ...next.attaches],
        });
      }
    }
  }

  async collect(load: () => Promise<Attach[]>): Promise<void> {
    this.update({ pendingFiles: this.snapshot.pendingFiles + 1 });
    try {
      this.add(await load());
    } finally {
      this.update({ pendingFiles: this.snapshot.pendingFiles - 1 });
    }
  }
}

export class ComposerDrafts {
  private readonly drafts = new Map<string, ComposerDraft>();

  promote(from: string, to: string): void {
    const draft = this.drafts.get(from);
    if (!draft) return;
    draft.promote(to);
    this.drafts.delete(from);
    this.drafts.set(to, draft);
  }

  discard(id: string): void {
    this.drafts.get(id)?.dispose();
    this.drafts.delete(id);
    saveText(id, '');
  }

  clear(): void {
    for (const id of this.drafts.keys()) if (!id.startsWith('chatroom:')) this.discard(id);
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i);
        if (k?.startsWith(PREFIX) && !k.startsWith(PREFIX + 'chatroom:')) sessionStorage.removeItem(k);
      }
    } catch { /* 隐私模式仅清内存 */ }
  }

  get(id: string): ComposerDraft {
    let draft = this.drafts.get(id);
    if (!draft) {
      draft = new ComposerDraft(id);
      this.drafts.set(id, draft);
    }
    return draft;
  }
}

// 页面去设置再返回会卸载 Composer；附件和未决动作须跨挂载保留，但不写入任何存储。
export const composerDrafts = new ComposerDrafts();
