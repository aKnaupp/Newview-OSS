# Choosing a compact format for Newview

Commit one UTF-8 `.newview.yaml` guide per PR. Authors, reviewers and external agents can inspect the same walkthrough in Git. Store the order, decisions and code locations there. Read selected code and expandable context from Git. Compact YAML and TOON are both available when the reviewer copies a step for an AI. [Current measurements](FORMAT-MEASUREMENTS.md)

## What the UI can leave out

The [retry guide](examples/compact.newview.yaml) groups the changed retry limit with one regression test. The step displays `refs: [limit]` and links the test through `evidence: [third-attempt]`. The reviewer can expand **Tests · 1**. The before and after selections for the limit inherit one path and file scope. The test records an absent before side. The author can override a path or symbol on either side of a rename.

Omit optional sections when they are empty or irrelevant. Named references preserve code selections when steps move. The editor can write short lists inline while retaining useful Git line diffs for prose and blocks. Independent clients expand only defaults specified by the guide's edition. The same effective selections, Git objects and policy yield the same coverage. [Guide contract](GUIDE.md) · [Historical compatibility](COMPATIBILITY.md)

## Alternatives considered

| Representation | Implication for Newview |
| --- | --- |
| Compact YAML in Git | Block and flow styles encode the same data. Multiline reasons remain readable and editable in an ordinary Git diff. The restricted v1 profile gives readers a common grammar. [YAML 1.2.2](https://yaml.org/spec/1.2.2/#3231-node-styles) |
| Minified JSON | Effective for machine interchange. A single-line file turns a one-sentence edit into a whole-line replacement. [JSON grammar](https://www.rfc-editor.org/rfc/rfc8259.html#section-2) |
| TOON | Uniform records can share a table header. Branches, mixed records, explicit nulls, multiline code and optional fields also fit the data model. Escaping and repeated keys influence the final token count. [TOON specification](https://github.com/toon-format/spec/blob/v4.4.0/SPEC.md) |
| CBOR | A compact binary transport. A reader or diff driver is required to inspect changes as text in Git. [CBOR](https://www.rfc-editor.org/rfc/rfc8949.html) · [Git text conversion](https://git-scm.com/docs/gitattributes#_performing_text_diffs_of_binary_files) |

For example, the export guide has two different branch shapes. One terminates with a response and the other continues to a named step. Both survive a strict TOON round trip. A table of uniformly shaped changed-file records may take fewer tokens in TOON, while an irregular step containing multiline code can take fewer in YAML. File length alone cannot predict the result. The measurement script counts both encodings of the same inputs. [Export guide](examples/guide.newview.yaml) · [Reproducible comparisons](FORMAT-MEASUREMENTS.md)

## Choosing the clipboard format

1. When the reviewer selects **Copy context for a question**, assemble one step, including the selected code and unavailable-side messages, and redact the entire record in memory. Preserve the author's block order, scalar types, line endings and meaningful trailing whitespace inside values. [Clipboard context](AI.md#clipboard-context) · [Redaction](SECURITY.md)
2. Render compact YAML and TOON from that same record. Each encoding must decode to the exact redacted value. Count the complete text that would reach the clipboard, including any copied label, instructions and final newline. UI labels outside the payload do not contribute tokens.
3. Show **YAML** and **TOON** together with their individual token counts. Label the lower count **Fewer tokens**. If counts match, show **Same token count**. Use the target tokenizer when known and available offline, otherwise identify the local reference encoding (for example, `o200k_base`) and label the counts as estimates for the destination model. A failed lossless encoding is unavailable and shows its reason.
4. Wait for the reviewer's choice. Selecting **Copy YAML** or **Copy TOON** writes that exact candidate, including when it uses more tokens. Dismissing the picker leaves the existing clipboard intact. The comparison takes place locally. Its candidates and counts stay in memory, with no copy history or provider request.

This action copies only the selected step. An agent that needs more of the walkthrough can follow the qualified links or ask for more context. The on-disk guide retains its original YAML and the reviewer chooses where to paste the text. Replay the acceptance traces against the Local Review Hub's clipboard adapter when verifying the picker. Compare its write count after each event and its exact chosen text with the measured candidate. [Chooser traces](fixtures/clipboard-choices.json) · [Executable conformance cases](../../test/context.test.mjs)

## What an agent should be able to recover

Give a reader the guide, the applicable v1 contract and the selected Git objects. Ask it to identify the entry, each branch outcome, the changed code, the associated tests and the author's reason. A reader should distinguish a fact visible in Git, an author's rationale and its own inference. When the reason for an exact retry limit was never supplied, the reader should say so. When an object is unavailable, it can report the recorded location and explanation. Measure comprehension and serialized size separately. [Agent workflow](AI.md) · [Reading probe and earlier trials](FORMAT-MEASUREMENTS.md)
