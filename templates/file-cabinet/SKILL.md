---
name: file-cabinet
description: 保存、查找并下载 Worka 文件柜中的附件副本。
---

- 用公开查询 `list({})` 找文件。
- 用公开动作 `register({source:{id},requestId})` 从已获准读取的同桌托管附件复制文件。稳定重试须保留同一个动作 requestId 与输入 requestId。
- 新版宿主也支持 `register({source:{attachmentId},requestId})`。用当前会话 `session.get({sessionId,view:"raw"})` 的附件元数据读取真实 ID。需要保存另一会话的原生附件时，在原会话发起登记。
- 已有文件字节可以用 `note.files.put` 先上传到当前有权操作的便笺，再调用 `register`。上传是托管字节入口。本机路径、URL、猜测的 ID 都不构成附件来源。副本上传和来源引用各有自己的生命周期。
- 人工可在展开页拖入文件或用选择器添加。每个文件最多 20 MiB；移除会撤销柜内引用。底层二进制可能被原附件或其他柜内条目引用，使用宿主保留策略。
