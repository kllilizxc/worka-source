# Worka Mobile protocol v1

This directory holds transport-independent contracts shared with the separate
`worka-mobile` DSH extension. It does not register a connector in Worka core.
The current slice implements canonical payload hashing and the action reducer;
it is not an authenticated transport or an executable reminder client.

## Canonical payload

Hash UTF-8 bytes of compact JSON using SHA-256 and lowercase hex. Emit exactly
these keys, in this order:

- `instanceId`, `deviceId`, `noteId`, `capability`, `scopeRevision`, `params`
- Within `params`: `title`, `dueAt`, `timeZone`, `listRef`

Use JSON.stringify string escaping: quote/backslash escaped; backspace, tab,
newline, form-feed and carriage return use short escapes; remaining U+0000–001F
use lowercase `\u00xx`; slash and other Unicode scalars remain literal.
No Unicode normalization. Reject unpaired UTF-16 surrogates at the wire boundary.
Scope revision is a positive safe integer (1…9007199254740991), never a float.
Dates use UTC whole seconds (`YYYY-MM-DDTHH:mm:ssZ`). Normalize dates before
creating a proposal, never while checking an existing signed payload.

The canonical functions accept already validated payloads. They do not validate
wire input, user intent, authorization, current scope or expiry. Envelope schema
is in `reminder.schema.json`; runtime semantic validation remains to be added.
No nullable/optional parameter is permitted in v1. Request ID and authorization
reference are excluded from the hash; the server must bind both to this hash.

## State transitions

`transition` only checks the state graph. `accept` requires recorded human consent;
`start` requires an atomic server authorization/scope/expiry check. A model tool
cannot grant its own consent by selecting an event. `definitelyNotSaved` requires
evidence that no side effect occurred; absence in a lookup is insufficient.

After `executing`, neither cancellation nor a second start is permitted. A timeout
is `uncertain`, never a fresh pending action. A late success can resolve unknown.
Repeated terminal events are idempotent only after the caller verifies matching
request ID, payload hash, attempt ID and receipt evidence. The reducer is not a
replacement for the durable ledger, CAS or receipt deduplication.

## Focused checks

From the repository root:

```sh
bun test apps/ios/Protocol/protocol.test.ts
swift test --package-path apps/ios
```

Both suites consume `fixtures.json`. It contains synthetic data only, including
Chinese, combining Unicode, emoji, JSON escapes and all 72 state/event pairs.
The escaping cases test canonical encoding, not valid user-facing titles.

`envelope-fixtures.json` is a shared wire corpus (valid and invalid messages).
Run `bun test apps/ios/Protocol/envelope.test.ts` from Worka and Swift
`EnvelopeTests`; the independent connector runs its identical corpus through
`tests/protocol.test.ts`. Compare both protocol source and corpus byte-for-byte
when synchronizing repositories. HTTP decoding must reject unknown root/params
fields before Codable drops them. Parsing never supplies execution authorization.

Time zone names are case-sensitive and come from `time-zones.json`, a versioned
596-name catalogue including supported IANA links (CET, US/Pacific, UTC, etc.).
It was derived from the documented local TZif source and checked against both
Foundation and Node Intl. Numeric offset strings and ambiguous abbreviations such
as CST are not identifiers in this protocol. Aliases are preserved in the payload
and hash; they are never silently renamed after authorization. The device also
requires its installed system to resolve the name; unsupported older runtime zones
fail closed. This fixes name admission, not future differences in OS tzdb rules.

Regenerate both language constants with:

```sh
bun apps/ios/scripts/generate-time-zones.ts /absolute/path/to/worka-mobile
```

Review catalogue changes as protocol changes. The generator does not scrape the
current host on every build. Both reminder creation and calendar snapshots use
these rules. `TimeZoneTests`, connector `time-zones.test.ts`, and the 29 shared wire
cases cover catalogue membership, platform support, aliases and invalid names.
