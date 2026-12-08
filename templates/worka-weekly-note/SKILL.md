---
name: worka-weekly-note
description: 在同一张便笺上发布、修订和翻阅 Worka 产品迭代周报，每周一期，改动附公开提交依据。
---

用 `readWeek({})` 读最新一期，传 `published` 可读指定周日。首次安装会载入随包的公开历史，日期按上海时区。

周报的一句话摘要说清使用者会感受到什么。每条改动写日期、标题和实际影响，先核对提交已进入 Worka 的公开主线。同一周整理好后，用 `publishWeek({published, headline, changes: [{date, title, detail, commit}]})` 写入已有便笺。期号为当周周日，提交使用完整 40 位哈希。修订先读原期，保留仍然有效的条目，再提交完整一期。

需要个人拍板的事留在提问者周报的卡点里。正在验证的功能沿用功能进展便笺。
