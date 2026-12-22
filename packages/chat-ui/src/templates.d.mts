export type BuiltinTemplateId = 'table' | 'checklist' | 'dashboard' | 'timeline' | 'calc';

export declare const BUILTIN_TEMPLATE_IDS: readonly BuiltinTemplateId[];
export declare function renderPanelTemplateHtml(templateId: string, data?: Record<string, unknown>): string;
export declare function panelTemplateToDesktopDsl(templateId: string, data?: Record<string, unknown>): Record<string, unknown>;
