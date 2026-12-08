---
name: pinned-card
description: 将图片或重要消息固定到 Worka 桌面展示。
---

- 用公开查询 `get({})` 读取固定在桌面上的图片或消息内容。
- 用公开变更 `setCard({kind,text?,caption?,images?,source?})` 写入或替换内容。图片需先通过 `note.files.put` 上传托管副本并传入返回的文件元数据。
