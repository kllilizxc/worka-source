---
name: worka-reference
description: 本桌已登记的项目与业务知识；回答项目、术语、流程问题时先在这里检索。
---

Initialize only from local directories or files the user has added. Do not guess a knowledge base from a repository name, organization or default path, or scan other directories. Once the user enters and saves a path in Add resources, reuse that configuration to read the files and check connection permissions; do not ask for the path or prompt again. Built-in design guidance and memory are Worka's own material, not evidence that the user's project knowledge base is connected. If the user has not added a path, ask them to add one instead of choosing a substitute. Directories support index.md or README.md and do not require a particular repository structure.

Call the public `resources` query to discover registered entries. Use native file tools to search and read the relevant index and source passages inside each registered root; if a resource has no root, read only its entry file. Do not follow symlinks outside a registered root or scan unrelated paths, and do not copy the whole library. Cite the paths and line numbers used; when the files are in a Git repository, also cite its current commit. Use public web sources only when there is no local hit, and say so. The `document` query and `refreshDocument` action remain available for reading registered files through the note.

The `document` query uses the provider's authorized read-only local projection, so a cold open needs no preparation action. Call `refreshDocument` only to force a fresh disk read. The provider still checks paths against registered authorized roots. A resource without a root permits only its entry file. Body text is not copied into the shared store. Report missing files or out-of-range requests without widening the scan.
