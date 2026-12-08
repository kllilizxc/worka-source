# Official Feature Tracker

Worka 的官方外部版，源码在本仓库独立维护，界面位于 `templates/feature-progress`。后台以 `official-feature-tracker` 扩展注册，随官方桌面的功能进展便笺提供。

支持 GitHub Pull Requests、GitHub Actions 和 GitHub Deployments。复用用户自己的 `gh` 登录；不附带企业服务、取密脚本或企业配置。

每张便笺使用 Worka 数据目录下的 `plugins/official-feature-tracker/<noteId>`；首次为空，不导入用户全局台账。DSH 负责后台的启动、暂停及关闭。

Agent 指南见 `runtime/SKILL.md`，数据格式见 `runtime/references/data.md`，配置例子见 `runtime/references/projects.example.json`。当前界面沿用 dev/pre/main 三列；未配置的分支或部署环境明确显示待配置。

后续修复直接落在本目录。外部改进需按具体改动审查与测试，不整目录覆盖。分叉记录见 `RUNTIME-SOURCE.md`。
