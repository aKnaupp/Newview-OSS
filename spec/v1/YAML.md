# YAML source profile

Every v1 document uses the same source profile. A tool reads the document kind from the operation that opened it. For example, a referenced setup recipe selects the setup contract. The root `schemaVersion` selects the edition of that contract. Both lookups work offline. [Edition dispatch and historical reading](COMPATIBILITY.md)

## Reading a file

1. Decode the bytes as UTF-8. Read one YAML document with a root mapping and exactly one `schemaVersion` key. Read that value as a positive integer scalar without resolving aliases or applying the rest of the v1 profile. A missing, repeated or ill-typed declaration is invalid. For an unsupported edition, preserve the source for read-only inspection and report **Upgrade required**. A future document that uses new tags outside its version declaration still gets this result.
2. For edition 1, apply YAML 1.2 Core scalar resolution. The source contains printable YAML characters, with valid Unicode both in the source text and after decoding escapes. Accept the default dialect or a single explicit `%YAML 1.2` directive. Reject a byte-order mark, other directives including `%TAG`, explicit tags including bare `!`, anchors and aliases. Check the syntax tree before converting to ordinary JSON values. This preserves information a value-only check loses. [YAML 1.2.2](https://yaml.org/spec/1.2.2/) · [YAML document and node APIs](https://eemeli.org/yaml/#documents)
3. Check every mapping key, including keys inside extension payloads. Keys are unique strings after decoding. A plain `<<` key is invalid. A quoted `"<<"` is an ordinary key wherever the schema permits it. Nested maps, lists, strings, booleans, nulls and finite numbers are valid data types. Reject negative zero and integer values outside the inclusive range −9007199254740991 to 9007199254740991. Numeric fields declared as integers require YAML integers in the source. For example, a line range of `[1.0, 3]` is invalid even though a JavaScript number represents its first value as 1. A finite float in optional vendor data is valid. [Interoperable JSON numbers](https://www.rfc-editor.org/rfc/rfc7493#section-2.2)
4. Validate the resulting values against the local Draft 2020-12 schema for the selected kind. Preserve fields, types and authored order. Then check semantic conditions such as reference identity, file modes and target-branch policy using the inputs available to that check. A result reported without access to Git cannot establish that a selected block exists in the reviewed tree.

## Cases for a reader

| Source condition | Expected result |
| --- | --- |
| A v1 guide contains `&location` on a single ref | Invalid, even if no alias uses it. |
| The guide's version is `2` with a new tag in its body | Upgrade required. |
| A step selects line `3.0` or a setup uses `timeoutSeconds: 5e1` | Invalid integer source spelling. |
| An extension contains `.nan`, `.inf`, `-0`, an unsafe integer or a lone Unicode surrogate | Invalid, including at nested positions. |
| An extension contains `{ratio: 1.25, "true": true}` | Preserve the number, the quoted string key and the boolean value. |
| A UTF-8 document with CRLF source formatting opens in the editor | Read normally. Write only the author's requested edits. The recorded Git blob still identifies the original bytes. |

Run the [source-profile fixtures](../../test/profile.test.mjs) with `node --test test/profile.test.mjs`. They exercise the original source bytes and tokens before schema validation.

## Client safety limits

The six frozen v1 schemas define document validity without imposing arbitrary tool bounds. To stay safe against hostile inputs without narrowing the schemas, compliant v1 clients enforce protective resource and execution limits at read or execution time (reporting exit code `2` on the CLI or disabling the affected local operation):

- **Document size and diagnostic cap:** Reject single v1 YAML documents larger than 16 MiB before parsing, and cap emitted schema diagnostics per document at 100 entries plus a truncation summary. Redact any document key names appearing in schema diagnostics with the rules in [SECURITY.md](SECURITY.md).
- **Linear-time pattern evaluation:** Bound `repository.guideNaming.pattern` complexity and compile with a linear-time NFA engine rather than backtracking regex evaluation.
- **Execution and transport hardening:** Reject Git remote helper syntax (such as `ext::`, `fd::`, or leading `-` options) before clone/fetch, reject raw ASCII control characters in `repository.commands.<id>.run` before executing a command, and clamp extreme `timeoutSeconds` values to safe timer bounds when starting local readiness checks.
