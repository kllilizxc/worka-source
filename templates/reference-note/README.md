# Work material and local knowledge

This is an ordinary reference note; original files are the sole source of body content. `model.ts` declares configuration `{resources: [...]}` and update checks, with types inferred from the schema. Example configuration for one note:

```json
{
  "config": { "resources": [{
    "title": "Knowledge base entry",
    "path": "/path/to/kb/.knowledgebase/index.md",
    "root": "/path/to/kb",
    "linkBase": "/path/to/kb/.knowledgebase"
  }] }
}
```

The host uses the same `resources` mechanism for global, note, connection and platform memory. Each entry reads `core.md` in its own memory directory and follows topic links. Managed entries update when an object's name or archive status changes, preserving project resource configuration. Pausing automatic work does not prevent reading; Capture/Daydream and native conversations continue to maintain memory text.

The user enters a local directory or file in Add resources. Once checked and added, AI initialization reuses the saved configuration without asking again. Paths come from the actual workspace configuration, not hardcoded repository names or local directories. A directory uses `index.md`, then `README.md`, as its entry; if neither exists, add a specific document. Built-in design guidance and memory do not mean the user has added a project knowledge base. `root` is the browsable directory; without it, only the entry file is readable. `linkBase` adapts index links relative to the library root; if not found there, resolution falls back to the current document's directory. The `document` and `refreshDocument` provider resolves sibling and parent links and JSON repository mappings within the directory, and rejects paths or symlinks outside the registered boundary. It supports Markdown, JSON and txt. Native file tools have their own permissions and can access other files; agents must follow the registered scope and avoid outside symlinks when using them for knowledge retrieval.

After a successful add, the reader opens the new resource automatically when the user stays on the same document and page throughout the save. Navigating or loading more lines during the save keeps the chosen document and page. **View the added reference** opens the saved resource.

- Compact view shows resource entries. Expanded view reads and renders Markdown on demand, without preloading the entire knowledge base.
- `resources({})` lists registered `{resourcePath,title,entry,root}` without file bodies. Use native file tools to search and read relevant index and source passages inside a registered root; if no root is registered, read only the entry file. Do not follow symlinks outside the root or copy the whole library. Cite the paths and line numbers used, and the current Git commit when the files are in a repository. Search local knowledge before using public web sources; say when no local hit was found.
- `note.query({noteId,name:"document",input:{resourcePath,path?,from?,startLine?,maxLines?}})` returns the current file's body, path, full-content SHA-256 and line range. Compare hashes across subsequent range reads and reread if the version changes.
- The document query uses the provider's read-only local projection and can read a registered file on a cold open. The refreshDocument action forces a new disk read. The reader shows its pending state and failures only for the requested document and line range. Neither path writes note data or crosses the registered file boundary.
- Body text is not written to persistent state. Previews live only in the current view's memory, with at most 16 read entries. A revisit first shows the existing preview while reading the latest local content. Verification and failures are shown explicitly; a failure removes that cache entry. No automatic Git pull occurs.

Use the knowledge note as a reference node in a Skill connection. Explain that material includes a root index, business domains and details, which the recipient selects according to its goal. In a connection coordination turn, use the public `resources` query and native file tools within the registered scope. The `document` query and `refreshDocument` action also remain available for registered files. `connection.get` returns only the current relationship; it does not replace reading the original text. Record the paths, line numbers and Git commit when available in the delegation's evidence.

A note conversation's cwd can be the knowledge repository. A native agent writes knowledge changes back to files and indexes under the repository's contribution rules. No copied repository, automatic sync schedule or inference trigger is added; existing personal guidance can coexist with the knowledge entry.

Markdown mermaid fences render diagrams; the engine and drawing load near the viewport. Source can be expanded. Invalid or incompletely read diagrams retain their source and an error indication. Ordinary code blocks are unaffected.

Example diagram source:

~~~~markdown
```mermaid
flowchart LR
  A[Inspect] --> B[Diagnose and repair] --> C[User approval]
```
~~~~

See the [Mermaid rendering API](https://mermaid.js.org/config/usage). The note build uses ESM splitting so dynamic imports remain on-demand assets.

Expanded view has a fixed height (720px by default for knowledge), with independently scrolling columns so left navigation remains visible. Set expandedHeight when creating other reference notes as well.

The view uses `useNote<typeof import('./actions')>()` for configuration and actions, and `useQuery('document', input)` to subscribe to content. Before writing configuration, `addResource` validates the actual file and entry point, then calls the `registerResource` mutation to check the latest configuration, deduplicate and append with `config.update(partial)`. File reads are not rerun on a version conflict.
