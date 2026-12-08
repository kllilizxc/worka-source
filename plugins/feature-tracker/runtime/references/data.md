# Official tracker data

每张便笺的数据目录由 Worka 显式传入 FEATURE_TRACKER_HOME。独立 CLI 的默认目录为 `~/.local/share/worka-official-feature-tracker`，与其他实例隔离。

- `config.json`：port、intervalSeconds、deployingIntervalSeconds，可选 projectMap 指向项目映射文件。
- `projects.json`：repos、targets。示例见同目录 projects.example.json。便携导入与 `discover-repo` 共用项目映射锁。遇到 `projects.json.lock` 的 `EEXIST` 错误，可在当前写入结束后重试。
- `features/*.md`：带 YAML frontmatter 的功能文档。便携导入与本地保存同时新建同名文件时，先落盘的记录保留，另一方收到 `EEXIST`。导入可重试以补齐其余记录，编辑时可重新读取当前修订。
- `snapshot.json`：可重建的 PR、CI、部署与提交包含关系缓存。
- `service.json`：当前后台地址和进程信息。

项目仓库使用 host/owner/name。`ci` 的 provider 为 github-actions，workflows 为工作流路径数组；可选 branches 按工作流路径列出适用分支。没有该路径的 branches 限制表示人工确认适用于所有跟踪分支。自动发现只记录可静态确定的 push 工作流，条件不明时返回 unresolved，不猜测。

部署 target 的 provider 为 github，repo 引用项目 ID，githubEnvironment 为实际 GitHub environment。environment 是页面阶段 dev、pre-prod、prod，分别对应 dev、pre、main 列。当前 UI 不自动推断其他分支映射。仅 PR 项目可设 prOnly:true；无配置不能当作无需部署。

```yaml
---
createdAt: "2026-09-13T00:00:00Z"
id: example-feature
title: 增加项目搜索
summary: 根据名称查找项目
next: 验证搜索结果
archived: false
links:
  - repo: my-app
    prs: [42]
    branches: [feature/search]
    prBranches: {"42": main}
---
记录目标、关键决定与验证证据。
```

feature 不保存 targets，由项目配置解析。首次创建时间不随刷新变化。查询失败不会覆盖最后成功数据；页面同时显示错误与旧数据时间。

GitHub 查询复用 gh 自身认证，不读取其他认证服务。只读取 PR、workflow runs、deployments、deployment statuses 和 commit compare。工作流结果按合并 SHA、分支、路径匹配，重跑选择最新 run/attempt。部署结果只表示 GitHub 最新记录，不能推断在线健康。

默认每 300 秒同步，存在进行中的部署记录时 30 秒。每轮按 feature 从新到旧完成查询，内部最多 4 个请求并行；手动归档停止该 feature 的后台查询。刷新不重入，单个查询超时为 60 秒。

配置只支持 GitHub 提供方。CI 缓存可通过下一次刷新重建。

再次 discover-repo 会为既有已登记工作流补齐可静态确定但缺失的分支限制；保留原工作流列表与明确的人工范围。PR-only 路径会得到空分支范围，不再作为合并后必跑 CI。条件不明的配置仍返回待确认。
