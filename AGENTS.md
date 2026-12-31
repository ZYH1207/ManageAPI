# AGENTS.md

## 沟通
- 用简体中文回复。

## 提交与存档
- 提交前先扫一遍改动：不得包含真实 Key、master.key、db.json、账号/用量数据、临时文件（.tmp-*、临时截图目录等）；发现敏感内容就停下来只报告，不要提交。

## 临时文件
- 不要在仓库里建临时脚本、截图这类一次性文件：`D:\AgentWorkPlace` 下的路径回收站 helper 不处理，建了就删不掉，只能让用户手动清理。

## 分支与发版流程
- `main` 为稳定发布分支，禁止直接推送；变更必须走 PR 并至少 1 人批准。
- 当前版本的开发集成分支以远程最新的 `release/x.y.z` 分支为准（不要写死版本号）；有则从该分支开发，没有则从 `main` 创建下一个版本的 `release/x.y.z` 并先向负责人确认版本号。
- 功能分支 `feat/xxx`、修复分支 `fix/xxx` 从当前 `release/x.y.z` 分支创建，PR 目标为该 release 分支。
- 紧急修复分支 `hotfix/xxx` 从 `main` 创建，合回 `main`；同时同步回当前 release 分支。
- 发版由指定负责人确认后执行：在 `release/x.y.z` 上更新版本号（`package.json` 与官网中英文页面）→ 通过 PR 合入 `main` → 在 `main` 上打 `vX.Y.Z` 标签 → 创建 GitHub Release 并上传源码 zip。
- 不要移动已发布的 tag；不要 force-push 公共分支。
- 合并后及时删除已合并的功能/修复分支；版本分支发版完成后删除。
