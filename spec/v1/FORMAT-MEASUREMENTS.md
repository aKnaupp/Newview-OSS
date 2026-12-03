# Measuring Newview files and copied context

## Reproduce the measurement

From the repository root, run `npm ci`, then `npm run measure`. The checked-in script validates the examples, prints one row per payload and performs a strict TOON round trip. Run `npm test` to compare the rows with this document and exercise the chooser, redaction and reading cases. These are contract checks for `@newview/core`, `@newview/cli` and the Local Review Hub. The suite uses Node, the pinned packages in the lockfile and local files. [Measurement script](../../scripts/measure.mjs) · [Contract tests](../../test/context.test.mjs)

All cells report **UTF-8 bytes / tokens** using the same local `o200k_base` encoding from `gpt-tokenizer@4.1.2`. Authored YAML retains its layout and final newline with checkout CRLF normalized to LF. TOON uses the default encoder in `@toon-format/toon@4.4.0` and its strict decoder. JSON is minified. Each encoding is compared with the exact typed input, including nulls, array order, absent properties and Unicode strings. The YAML parser and Draft 2020-12 validator check the sources, and the resulting TOON values pass the same schema and semantic checks. Token counts for another model can differ. [TOON specification](https://github.com/toon-format/spec/blob/v4.4.0/SPEC.md) · [Tokenizer vocabulary](https://github.com/openai/tiktoken/blob/main/tiktoken_ext/openai_public.py)

## Current v1 files

The first rows measure each checked-in example. The final rows measure complete documents embedded in the walkthrough chapter. Code excerpts and partial plans are omitted. The compact retry guide includes one production ref, linked test evidence and the default fragment anchors for each present side. The coordinated origin links the entire frontend flow to its own API flow. The recipe and dedicated-review guide each use their own document kind. [Fixture catalog](examples/README.md) · [Walkthroughs](WALKTHROUGHS.md)

| Source | Authored YAML | TOON | Minified JSON |
| --- | ---: | ---: | ---: |
| clones.yaml | 161 / 59 | 169 / 60 | 170 / 54 |
| compact.newview.yaml | 1,453 / 520 | 1,520 / 533 | 1,439 / 486 |
| config.yaml | 974 / 285 | 981 / 284 | 974 / 253 |
| generated.newview.yaml | 372 / 116 | 368 / 117 | 396 / 116 |
| guide.newview.yaml | 3,835 / 1,094 | 3,865 / 1,118 | 3,888 / 1,019 |
| lock.yaml | 1,841 / 489 | 1,897 / 499 | 1,816 / 437 |
| minimal-config.yaml | 126 / 38 | 122 / 36 | 135 / 36 |
| qa-preflight.newview.yaml | 3,355 / 1,045 | 3,454 / 1,080 | 3,327 / 960 |
| qa-services.setup.yaml | 556 / 153 | 583 / 156 | 533 / 133 |
| template.yaml | 764 / 194 | 796 / 205 | 785 / 181 |
| web.newview.yaml | 1,010 / 288 | 1,049 / 299 | 1,045 / 272 |
| Walkthrough · retry-limit | 542 / 196 | 561 / 203 | 564 / 186 |
| Walkthrough · invoice-count | 1,991 / 659 | 2,063 / 673 | 1,978 / 598 |
| Walkthrough · qa-services | 556 / 153 | 583 / 156 | 533 / 133 |

## Does TOON have a size threshold?

The two examples below measure **clipboard candidates**, using the compact YAML emitter and no copied format hint. One step includes before-and-after source with significant whitespace and a terminal newline inside each code selection. The other has an inventory of 36 rows sharing the same columns. TOON can encode those columns once, while YAML can display multiline source as a block scalar. The smaller encoding depends on the actual contents. Opening the picker counts the exact two candidates and offers both. The script's synthetic contexts are AI payloads, independent from the on-disk guide schema. [Chooser and token-count rules](FORMAT-CHOICE.md#choosing-the-clipboard-format)

| Selected context | Compact YAML | TOON | Fewer tokens |
| --- | ---: | ---: | --- |
| Multiline code | 1,313 / 269 | 1,143 / 322 | YAML |
| Uniform inventory | 1,896 / 661 | 837 / 272 | TOON |

When format labels or decoding hints will be copied, count them in their respective candidates. The suite independently tokenizes the complete candidate including its prefix. It also checks significant trailing spaces, CRLF, a redaction placeholder, absence of a diff side and unavailable code in another repository. A synthetic equal-count vector exercises the tie. These checks do not send code to a provider, write a clipboard or execute a recipe.

## Reading probe on the public schema

Use the complete QA preflight guide and QA setup recipe in this repository. Validate them as `guide` and `setup`, then give a reader either their YAML or a strict TOON encoding of the same data, the v1 field rules and the following questions. Each answer can be checked against the published fixtures. [QA guide](examples/qa-preflight.newview.yaml) · [Setup recipe](examples/qa-services.setup.yaml)

| Question | Expected reading |
| --- | --- |
| What should the reader look at first? | The `prepare` step interleaves the preflight explanation and `qa-check` with another explanation and `required-setting`. |
| Which test covers it and why is the snapshot listed? | The step links the `missing-setting` case. The `test-generated` classification associates the snapshot's whole-file ref with that case. |
| What does running the plan do? | It selects only `api.check-env`. `QA_DATABASE_URL` is a prerequisite. Its value belongs in the developer's private environment. |
| If a reviewer separately starts the API service, what releases a dependent action? | For this recipe, the reviewer confirms API readiness. The optional `probe-api` diagnostic can help them decide. |
| Can the reader conclude the environment passed? | The guide records an expected result. A run and its observed result would supply execution evidence. |

The executable probe checks content order, evidence linkage, file references, the selected action and the readiness definition after round-tripping. A future evaluation of comprehension should run each target model independently with the same schema rules and questions. A token count measures input size.

## Earlier authoring and reading trials

During design, fresh sessions read a predecessor of the retry guide in YAML and TOON. Both identified its paths, selections and reason. In another trial, a fresh authoring session used Git to draft a guide for a timeout change from five seconds to eight. Independent Git checks matched all four selected blobs and line ranges, and the authoring agent left the reason for exactly eight seconds as an open question.

Two separate editing sessions also revised one reason and added an open question to a temporary guide in each format. Both kept existing IDs, locations, provenance, optional metadata and unrelated bytes. These observations apply to those earlier fixtures. The current, executable conformance results are the tables and checks above. They can be rerun on each change to the v1 examples.

