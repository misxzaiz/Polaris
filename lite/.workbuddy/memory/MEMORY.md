# polaris-lite 项目长期约定

## 工作模式
- 用户说"仅分析 / 仅梳理" → 只读分析，不改文件、不提交、不发版；发现 bug 也只报告。
- 用户说"改 / 修复 / 提交 / 发版" → 自主工作，全工具链。
- "提供方案 / 原型 / 怎么改"属于梳理，不等于授权实施。
- 判断不清时默认仅梳理。

## 诊断纪律（2026-12-06 定）
- 强结论（确定/一定/元凶/根因就是）前必须过三问门禁：`npm run guard:conclusion`。
- auth/connectivity/state-machine 类 bug：先补观测，后改逻辑。
- 新测试必须在改动前的代码上失败：`npm run guard:regression -- tests/<file>.test.mjs`；修复已提交时用 `PLITE_BASE_REF=<修复前commit>` 指定基线。
- 不手工写 `.polaris-lite-pm2/` 运行时数据造验证条件。
- 用户现场陈述优先于日志缺失推断。
- 发版只走 `npm run release`；9826 唯一发布，9825 永不发布。
