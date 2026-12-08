---
name: official-feature-tracker
description: Worka 官方功能进展便笺，按实际项目和 GitHub PR、Actions、Deployments 追踪交付。
---

# 官方功能进展

仅在有明确项目，且用户要求实施、已有实际改动或正在发布时登记 feature。纯问答、只读排查、方案讨论不新建记录。先查当前便笺的数据目录，按目标、项目、分支和 PR 复用原记录；一个功能可以跨仓库，不按会话重复创建。

## 运行与数据

需要 Bun 1.3.11+、Git 和已登录目标 GitHub 主机的 `gh`。DSH 管理服务生命周期。Worka 提供 official-feature-tracker 状态资源和归档命令；读取便笺 view 查询，显式重新验证用 note.query.revalidate，后台刷新由宿主管理；不要另起常驻服务。

本指南只适用于目标便笺使用 `official-feature-tracker` 的情况。执行台有 tracker 连线时，先读目标便笺的指南及实例信息；个人版 `feature-tracker` 与官方版是独立台账。不要用执行台 ID 推算目标目录，也不要因另一插件登记失败转到本插件写记录。

操作前使用目标便笺扩展 state 返回的 `home` 设置 `FEATURE_TRACKER_HOME`，所有 CLI 命令都沿用这个目录。不要使用其他实例或全局个人台账目录。使用同一 state 返回的 `context.cli` 绝对路径设置 `FEATURE_TRACKER_CLI`。发布版指向已编译的 CLI，开发检出指向源码入口，不自行猜测路径：

```sh
bun "$FEATURE_TRACKER_CLI" status
bun "$FEATURE_TRACKER_CLI" discover-repo --cwd <实际项目路径>
```

discover-repo 只检查指定工作区的 Git remote 和 GitHub workflow。多 remote 无法唯一识别时使用 `--repo <host/owner/repo>`；不猜仓库、不扫描其他项目、不覆盖人工映射。

自动登记确定的 push 工作流及其字面分支范围。PR-only、手动、标签或路径/动态条件工作流需要人工确认，不当作每个合并提交的必跑 CI。静态 GitHub environment 只有明确对应 dev/pre/main 分支时才创建部署映射。以返回的 registered、changed 和 unresolved 为准。

## 功能记录

`features/*.md` 保存意图、首次 createdAt、关键决定、next 和项目 PR 关联。`projects.json` 保存仓库及 CI/CD 映射。详细格式见 `references/data.md`，不要在 feature 中手写部署 targets。不要保存凭据，也不要把自动查询结果写成永久事实。

保留 createdAt 和其他会话的内容，编辑前重新读取。没有明确证据的来源或状态标记待确认。一般问答和零散操作不登记；无实际交付项目不创建空 links 占位。

登记已存在的 PR：

```sh
bun "$FEATURE_TRACKER_CLI" register-pr --feature <id> --url <完整 PR URL>
```

用户已授权创建 PR 时，使用同一入口创建并登记：

```sh
bun "$FEATURE_TRACKER_CLI" create-pr --feature <id> --repo <host/owner/repo> --base <dev|pre|main> --head <branch> --title <title> --body-file <file> --draft
```

成功须返回 registered:true；创建成功但登记失败时按返回的 register-pr 恢复命令补记，不重复创建。此命令不授权推送、合并或部署。当前 PR 登记和页面支持 dev/pre/main 目标分支。

## 解释结果

- PR CLOSED 不代表 MERGED；以 GitHub 返回为准。
- CI 只核对匹配的合并提交、目标分支和已配置工作流。缺记录、执行中、失败和成功分别呈现。
- CD 读取已配置 GitHub environment 的最新 deployment/status。成功状态是 GitHub 部署记录，不能证明服务当前健康。
- 通过仓库与提交比较核对部署包含关系；后代提交不保证功能没有被回退、关闭或发生业务故障。
- 查询失败保留旧快照并标记过期，不宣称当前已验证。未配置部署不等于无需部署；确定仅交付 PR 时才用 prOnly。
- 归档保存意图和最后证据；不要自动迁移另一版本的台账或配置。

官方版只提供通用 GitHub 能力。其他 CI/CD 集成应由独立插件提供。
