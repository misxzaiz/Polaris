declare module '*/tts-orchestrator.mjs' {
  export const TTS_HARD_LIMIT: number;
  export const SPEECH_STYLES: { key: string; label: string; style: string }[];
  export const VOICES: { id: string; label: string }[];
  export function cleanSpeechText(raw: unknown): string;
  export function chunkText(text: string, maxLen?: number): string[];
  export function sectionToQueueItems(
    lessonId: string,
    sectionIndex: number,
    section: { h: string; blocks: any[] },
    opts?: { readTitle?: boolean },
  ): { lessonId: string; sectionIndex: number; chunkIndex: number; chunkTotal: number; text: string }[];
  export function buildQueue(
    lessons: any[],
    currentLessonId: string,
    mode?: 'lesson' | 'cat' | 'all',
    opts?: { readTitle?: boolean },
  ): { lessonId: string; sectionIndex: number; chunkIndex: number; chunkTotal: number; text: string }[];
  export function queueIndexof(queue: any[], item: { lessonId: string; sectionIndex: number; chunkIndex: number } | null): number;
  export const TTS_PREF_KEY: string;
  export function loadTtsPref(storage?: Storage | null): { voice: string; styleKey: string; mode: 'lesson' | 'cat' | 'all'; readTitle: boolean; autoNext: boolean };
  export function saveTtsPref(pref: TtsPrefLike, storage?: Storage | null): void;
  export const TTS_POS_KEY: string;
  export function loadTtsPos(storage?: Storage | null): { lessonId: string; sectionIndex: number } | null;
  export function saveTtsPos(pos: { lessonId: string; sectionIndex: number } | null, storage?: Storage | null): void;
  export function recommendVoice(lesson: { cat?: string; title?: string } | null | undefined): { voice: string; styleKey: string; reason: string };
  interface TtsPrefLike { voice: string; styleKey: string; mode: 'lesson' | 'cat' | 'all'; readTitle: boolean; autoNext: boolean; [k: string]: unknown }
}
