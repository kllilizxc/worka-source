# Typed extension contracts

A note can keep an extension method or resource's route, input schema and output
schema in one ordinary module. Both its backend and frontend can import this pure
contract module without importing a provider implementation.

```ts
// contract.ts
import { extensionMethod, extensionResource, z } from '@realiz3r/worka/extension-contracts';

export const rename = extensionMethod({
  extension: 'example',
  method: 'rename',
  input: z.strictObject({ id: z.string(), title: z.string().min(1) }),
  output: z.strictObject({ id: z.string(), title: z.string() }),
});

export const item = extensionResource({
  name: 'extension.example.item',
  input: z.strictObject({ id: z.string() }),
  output: z.strictObject({ id: z.string(), title: z.string() }),
});
```

Use the existing bound host and resource capabilities:

```ts
import { requestExtension, readExtension } from '@realiz3r/worka/extension-contracts';
import { rename, item } from './contract';

// Inside a note action:
const renamed = await requestExtension(ctx.host.extensions, rename, {
  id: 'one', title: 'New title',
});
// renamed is inferred from rename.output.

// Inside a note action or query:
const snapshot = await readExtension(ctx.resources, item, { id: 'one' });
// snapshot.data is the parsed output or undefined; all resource metadata remains.
```

The public `@realiz3r/worka/extension-contracts` entry exports only these helpers,
`z`, and their public types (including `JsonValue`). Providers import it from
their existing Worka peer dependency. Notes need no additional dependency, alias,
or build command: the normal managed build installs that package name as a
subpath-only facade that re-exports the same compiled runtime SDK. Package
exports resolve it consistently for TypeScript, the editor, Bun, and publication
source discovery. The contract
module can be copied byte-for-byte between the provider and its notes. The
facade has no root or host exports. Explicit Worka business dependencies cannot
be silently replaced by it; incompatible Worka peers are rejected.

The helpers remain available from the runtime's public and internal entries.
`ExtensionMethod` and `ExtensionResource` are optional schema-derived definition
types. Callers do not supply independent result interfaces or result type
arguments. The factories copy and freeze their route/schema properties; they do
not register anything, discover capabilities, negotiate compatibility, or confer
access. The installed provider remains responsible for its actual routes,
authorization, ownership and lifecycle.

`requestExtension` parses input before calling the existing
`extensions.request` once, then parses the provider result. Both boundaries await
asynchronous schema refinements and transforms. Method input schemas
must produce an object, matching that host boundary. A provider may already have
performed effects when output validation fails: inspect the effects before
retrying. The helper never retries and does not turn that failure into a
pre-execution rejection. Provider and transport errors retain their identity.

`readExtension` parses input before calling the existing `resources.read` once.
Resource names use the `extension.` namespace. After schema parsing, input is
validated as JSON before dispatch; non-JSON values are rejected without cleaning. Present data, including `null` and other falsy values, is parsed through the
output schema. Absent data remains absent even when that schema has defaults;
stale flags, cursors and host errors remain available. Invalid present data
rejects the read rather than becoming a successful typed result.

Keep contract modules free of backend imports and host initialization. A shared
schema should describe only the public wire data needed by consumers. These
helpers do not replace the host's validation or create a second transport,
registry, permission boundary, or resource subscription lifecycle.
