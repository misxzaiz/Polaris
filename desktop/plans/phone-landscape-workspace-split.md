# Phone Landscape Workspace Split

## Goal
Landscape phone uses a real left/right workspace: AI chat stays on the left, any dockable tool or settings section stays on the right. Portrait behavior remains a single full-screen column.

## Owners
- `phone/src/app/ChatScreen.tsx` owns the chat main pane and workspace container.
- `phone/src/app/FloatingWorkspaceHost.tsx` owns panel tabs and right-pane chrome.
- `phone/src/app/controller.ts` owns workspace mode, ratio, tabs, and settings navigation.

## Behavior
- Landscape detection: viewport width exceeds height.
- Landscape + `workspaceMode === right` + open panel: flex row; chat is `workspace.left`, panel is `workspace.right`.
- Portrait + right mode: no squeeze; panel remains a movable/floating surface and closing it returns to normal chat.
- Ratio remains 0.30–0.70 and the splitter resizes only the two panes.
- Panel tabs are keep-alive: close/collapse the host preserves tab instances.
- Tool actions (`workspace.open`) and floating action menu actions use the workspace in landscape instead of replacing the chat screen.

## Acceptance
- Landscape screenshot: no empty panel margins; chat and panel occupy the full width.
- Portrait screenshot: chat is unchanged and no right margin is applied.
- `pnpm test -- workspace-floating-panel.test.mjs`
- `pnpm typecheck`
