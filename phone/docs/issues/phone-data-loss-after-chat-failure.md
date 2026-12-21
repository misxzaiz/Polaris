# Phone 对话失败后会话与桌宠消失（疑似 IndexedDB 数据丢失）

> 状态：**已复审并完成修复落地（2026-12-21）**
> 记录日期：2026-12-20（2026-12-21 复审补充与实施收口）
> 涉及子项目：`phone/`（Android 壳 + 内置 WebView 页面）
> 严重级别：高（会导致用户数据不可恢复丢失）

## 1. 现象

某次对话失败后，Phone 端出现：

- **消失**：对话记录（全部会话）、桌宠（角色/装扮/规则态）、大概率还包括画廊、应用架、插件静态文件。
- **仍在**：模型供应商与设置、记忆（看起来还在）。
- **重载后仍为空**：彻底关闭页面再重新打开，消失的数据没有回来。

## 2. 数据归属（决定“谁没、谁还在”）

| 数据 | 存储位置 | 有无副本 |
|---|---|---|
| 会话（对话记录） | IndexedDB `polaris-phone` v4 · `sessions` store | 无 |
| 桌宠（prefs / characters / rigs / parts / motions / rules） | 同上 · `plugin_kv` store（命名空间 `pet`） | 无 |
| 画廊 / 形象图 / 应用架 / 插件静态文件 / 账单等插件 KV | 同上 · `gallery_*`、`artifacts`、`plugin_files`、`plugin_kv` | 无 |
| 结构化记忆 | 同上 · `memories`、`memory_meta` | **有**：localStorage `polaris-phone.memory` 镜像（仅 `global` + `active` + 非 secret + 未过期条目的纯文本） |
| 模型供应商 / 设置 / 插件清单 / 草稿 | localStorage（`polaris-phone.settings.v1` 等） | 同一份 |

结论：现象精确对应 **“IndexedDB 这一层读空或丢了，localStorage 完好”**。
记忆“还在”是因为启动时用 localStorage 镜像重新灌回（`controller.ts:933-940`）。

证据位置：

- IndexedDB 实现：`src/core/sessions-idb.ts:8-16`（9 个 store）、`:24-56`（`open(name='polaris-phone', 4)`）
- 设置/供应商读写：`src/app/controller.ts:699-710`（`LOCAL_KV` → localStorage）、`:932`
- 记忆镜像读写：`src/app/controller.ts:5279-5287`、`:5519-5529`
- 记忆镜像内容过滤：`src/core/memory/store.ts:132-139` + `src/core/memory/retrieval.ts:143-148`

## 3. 已确认的代码事实

以下均为逐行核对过的事实（非推断）：

1. **启动存在静默回退**：`src/main.tsx:9-18` 把 `IdbRepo.open()` 与 `app.init(repo)` 包在同一个 `try/catch`，任一步抛错都会 `await app.init(new MemoryRepo())`，之后不再设置 `initError`；`App.tsx:168-170` 只在 `!ready` 时展示失败页，因此回退后界面照常进入，仅有一条 4.2 秒自动消失的错误 toast（`controller.ts:6511-6518`）。
2. **`init` 中途任何读失败都会触发回退**：`repo.list()` 无 `catch`（`controller.ts:962-967`），`selectSession()` 无保护（`:979-980`），任一失败都会把已打开的数据库连接丢掉、改跑空内存仓储。此时 `sessions=[]`、桌宠从空 `plugin_kv` 读出并生成默认角色（`pet.ts:437-546`），而设置（localStorage）与记忆（镜像）看起来完好。
3. **`IdbRepo.open()` 对异常场景非常脆弱**：`onblocked` 立即 reject（`sessions-idb.ts:54`）、无重试、无错误分类；全仓检索不到任何 `db.onversionchange` / `db.onclose` / `ondelete` 处理（grep 为 0）。
4. **回退后继续写入 = 二次真实丢失**：回退到 `MemoryRepo` 后所有新会话/消息/桌宠改动只落内存，页面重载或进程被杀即丢，且界面无持续告警。
5. **读取错误被静默吞掉**：`repo.listArtifacts()/listGalleryItems()/listGalleryPersonas()` 均 `.catch(() => [])`（`controller.ts:964-966`）；`void this.loadPetState()` 等 fire-and-forget 无 `catch`（`:970-972`）。
6. **全仓没有任何主动清库代码**：无 `deleteDatabase`、无 `localStorage.clear`；`clearAllSessions()`（`controller.ts:6043-6051`）只执行对 `sessions` 一个 store 的 `clear()`（`sessions-idb.ts:93-95`），有二次确认，碰不到 `plugin_kv`，因此**不可能**让会话与桌宠一起消失。
7. **原生侧不删数据**：`MainActivity.java:585-601` 仅在覆盖安装后调用 `web.clearCache(true)`（只清 HTTP 缓存）；`onRenderProcessGone` → `rebuild()`（`MainActivity.java:636-648`）只重建 WebView；`allowBackup="false"`（`AndroidManifest.xml:51`），系统无备份副本。
8. **端口与 origin**：页面由本地服务 `http://127.0.0.1:<port>/` 提供（`LocalServer.java:137-171`），存储按 origin 隔离。固定端口被占用时会静默改用随机临时端口（`:147-161`），此时会打开新 origin 的空库。
9. **记忆镜像并不安全**：`memoryStore.init()` 末尾无条件 `emit()`（`memory/store.ts:184`），订阅回调会立刻把当前 `getLegacyStrings()`（空库时为 `[]`）写回 `MEMORY_KEY`（`controller.ts:5282`），**先擦镜像**，再由 `migrateLegacyStrings(legacyMemory)` 恢复（`controller.ts:938-940`）。两步之间被杀、刷新，或迁移写库抛错被 `.catch(() => 0)` 吞掉，镜像即永久为空。且镜像只保 `global` + `active` + 非 secret + 未过期，作用域/secret/归档/置顶/时间/ID 全丢。

## 4. 根因分析

### 4.1 主嫌（最贴合全部现象）：IndexedDB 被静默重建为空库

链路假设：

```
大回复/长工具输出/图片流式 → 对话失败（渲染进程 OOM 或应用被系统杀）
  → 下次启动：indexedDB.open('polaris-phone', 4) 成功，但库已被 Chromium 删除并重建为空
  → repo.list() 返回 []，init 正常走完，ready=true，零报错、零提示
  → 会话/桌宠/画廊/应用架全空；localStorage 的供应商与记忆镜像不受影响
  → 重载后仍为空（库确实为空）
```

之所以它比“回退空内存仓储”更可疑：

- 回退路径会弹出 4.2 秒红色 toast「本地存储不可用…」，且若数据库本身正常，重载后应恢复；而现象是重载仍空、且用户未提及存储报错。
- 空库重建是 `open` 成功但数据为空，不触发任何 catch。

Chromium 在 IndexedDB leveldb 损坏/无法恢复时会删除并重建库目录，这与“会话 + 桌宠 + 画廊同时消失、记忆靠镜像幸存”完全吻合。

### 4.2 第二重放大（确定存在的缺陷）：`main.tsx` 静默回退空内存仓储

即使触发源是 transient 的读失败，回退逻辑也会把它放大成“看起来正常、实则空库”的界面，并让之后所有写入落入内存、真丢。它是必须修复的放大器与二次丢失源，但不必然是本次的触发源。

### 4.3 已排除的解释

- **手动清空会话**：只清 `sessions`，不会带走 `plugin_kv`。
- **代码删除数据库**：全仓无 `deleteDatabase`。
- **HTTP 缓存清理**：只影响静态资源。
- **端口漂移（本次）**：会连 localStorage 里的供应商一起丢，与“供应商还在”矛盾。（但它仍是另一个独立的“数据消失”隐患，见修复 P1。）

### 4.4 尚未定案（需运行时证据）

- 到底是 `open` 报错持续失败而回退，还是 `open` 成功但返回空库；
- 触发“对话失败”的具体事件（渲染进程崩溃 / 应用被杀 / 配额写满 / 其他）；
- 库文件当前在磁盘上是否还存在、体积是否正常。

## 5. 复审补充记录

- 原判断把“静默回退”当作核心根因；复审后将主嫌改判为“空库静默重建”，因为后者能解释“无报错 + 重载仍空”，而回退路径与这两个观察不符。
- 由此暴露原方案漏洞：只做“禁止回退 + 阻塞错误页”覆盖不到“空库成功打开”这条链，必须把「曾有数据哨兵 + 原生目录自动快照」提到 P0。
- 原 P1 “禁止临时端口”收敛为：固定端口优先重绑 → 仍失败才临时端口，并把提示升级为需确认的阻断提示。`events.emit(NOTICE)` 在 `controller.ts:5669` 写入 `store.warning`，属于常驻提示条（不是一次性 toast）；但文案「这次的聊天记录不会被保存」不准确（实际写进了临时 origin 的空库，回主端口后不可见）。
- 首次端口用 `prefs.edit().putInt("port", ...).apply()`（`LocalServer.java:160`）异步落盘，首启即被杀可能丢端口 → 下次换新 origin；应改 `commit()`。
- **2026-12-21 复审新定位与落地项**：
  - 查明「对话过程中消息发出去没有反应」的直接原因：`Composer.tsx` 调用 `void app.send(...)` 无 `.catch()` 且立即清空输入框，而 `controller.ts:send()` 在 UI 更新前先执行无 `try/catch` 的 `repo.get` / `repo.put`；`runTurn()` 的 `aborts.set` / `setSessionTurn` 位于 `try/finally` 之外。已修复为 `send()` 返回 `Promise<boolean>` + 错误提示 + 失败恢复输入、`runTurn()` 全链路 `try/catch/finally` 清理。
  - 查明 `IdbRepo.run()` 在 `r.onsuccess` 提前 resolve、不等 `t.oncomplete`，且无 `db.onclose`/`onversionchange` 重连；已改造为 `readwrite` 必等 `oncomplete`、保留原始 `DOMException.name`、自动单飞重连与 `onblocked` 等待/退避重试。
  - 查明独立桌宠丢图漏洞：桌宠立绘/动作帧此前存在 `temp-files`（受 160 条 LRU 与清空临时文件波及）；已迁出至独立持久命名空间 `pet-assets`（前缀 `pet-asset:`），启动自动无损迁移老 `temp:` 引用，并增量镜像到原生 `filesDir/backups/pet-assets/`；`savePetBundle` 改为脏 key 局部保存，`drives` 改 3s 防抖单 key 落盘。
  - 已落地原生 `filesDir/backups/` 原子滚动快照（`backup.save/list/read/delete/asset_*`）、空库哨兵检测与阻塞式恢复页、禁用 `main.tsx` 静默回退 `MemoryRepo`、记忆镜像静默加载防先擦空、per-session 串行写锁、`LocalServer` 固定端口 3 次短重试 + `commit()` 以及设置页存储健康与自动快照管理。

## 6. 修复方案（待实施，按优先级）

### P0-1 防假成功（阻止新的真实丢失）

- `src/main.tsx` 拆成两阶段捕获：`IdbRepo.open()` 与 `app.init(repo)` 分别处理。
- 删除 `catch → new MemoryRepo()` 回退路径。
- 任一阶段失败：写 `initError`（阶段、`error.name`、origin、DB 版本）→ 渲染阻塞式失败页，提供「重试」（`location.reload()`）与诊断信息；**绝不带空仓储进入可写界面**。

### P0-2 可检测（区分“首次使用”与“数据异常”）

- localStorage 哨兵：成功写入会话/桌宠/记忆后记录标记与最近加载时间。
- 启动后关键数据全空但哨兵存在 → 进入“本地数据未找到”恢复页，而非空白首页。
- 修复记忆镜像“先写空再恢复”的窗口：`init()` 在迁移完成前不向镜像写入空快照（或先读快照再决定是否 emit）。

### P0-3 可恢复（唯一能兜住“库被重建”的一层）

- 经原生文件接口（复用 `plugin.save` / 新增原生动作）把快照定期写入 `filesDir/backups/`，保留最近 N 份；内容复用 `exportData()` 结构，至少含 `sessions` + `pet` 命名空间 `plugin_kv` + `memories`（`controller.ts:5905-5973` / `5982-6041`）。
- 启动时检测到空库/打不开，提供“从最近快照恢复”。

### P1 存储健壮性与 origin 稳定

- `IdbRepo.open()`：`onblocked` 改为等待旧连接释放 + 超时；`onsuccess` 后挂 `db.onversionchange = () => db.close()` 与 `db.onclose` 失效标记；按错误类型（`QuotaExceededError` / `UnknownError` / `VersionError` / `InvalidStateError` / `BlockedError`）做 2~3 次退避重试并记录 `error.name`。
- 读失败不再静默：去掉 `catch(() => [])`，`loadPetState` 等 `void` 调用补 `catch` 并置常驻告警。
- `LocalServer.java:160` `apply()` → `commit()`；固定端口被占时先短重试绑定，仍失败才临时端口，把提示升级为需确认的阻断提示并修正文案。

### P2 可观测与持久化

- 检查 `navigator.storage.persisted()` 结果并在设置页展示“非持久存储”告警（现在只调用了 `persist()` 未看结果，`controller.ts:975`）。
- 启动/失败路径统一日志（含 `error.name`、origin、DB 版本），便于 `logcat -s PolarisWeb PolarisServer` 定位。

## 7. 验收标准

1. 模拟 `indexedDB.open` 失败或被阻塞 → 只出现错误页，不出现空会话界面，已有数据不动；重试可恢复。
2. 模拟 `open` 成功但 `repo.list()` 抛错 → 同样不出空聊天页。
3. 模拟空库但哨兵存在 → 出现恢复页（可一键从快照恢复），不直接进入新用户首页。
4. 占用固定端口启动 → 不产生“看起来正常的新空库”误导；提示准确且不可忽略；释放端口后旧会话/桌宠/记忆都在。
5. 正常路径回归：会话、桌宠、供应商、记忆全在；`phone/` 下 `npm run typecheck`、`npm test` 通过。
6. 新增单测覆盖启动决策与哨兵判断（现有 `tests/*.test.mjs` 55 个文件未覆盖 `IdbRepo` 与启动回退）。

## 8. 待确认（定案所需的运行时证据）

1. 是否见过红色 toast「本地存储不可用，本次的会话不会被保存」？见过 → 回退路径；只见过「这条回复没能保存」→ 写失败；都没见过 → 静默空库重建基本可定案。
2. 画廊 / 应用架 / 自装插件是否也一起消失？一起没 → 整个 `polaris-phone` 库被重建。
3. 记忆条目的 `source` 是否变成 `legacy`、置顶/分作用域条目是否丢失？是 → 印证“库空后由镜像重新写入”。
4. 文件系统核对（`adb shell` / root）：
   - `ls -la /data/data/phone.polaris.app/app_webview/Default/IndexedDB/`（或 `/data/user/0/...`）：目录是否只剩一个且体积很小；是否有多个 `http_127.0.0.1_<端口>` 目录。
   - `cat /data/data/phone.polaris.app/shared_prefs/local-server.xml` 的 `port` 与目录名端口是否一致。
   - `adb logcat -s PolarisWeb PolarisServer` 查看 `onblocked` / `UnknownError` / 临时端口日志。
