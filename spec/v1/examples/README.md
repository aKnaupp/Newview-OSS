# Reading the v1 examples

Start with the [export API guide](guide.newview.yaml). In its architecture map, the `toolbar` node opens the `export` step and its `submit` block in the [web guide](web.newview.yaml). The `permission` node opens `authorize` and its `guard` block in the API. The web guide's `coordination.origin` points back to the API guide. Both belong to the change `export-permission`. The API recommends merging first so that the toolbar can handle the API's denial.

Choose **Start walkthrough** in the API guide to open the web flow `submit-export`. Its last step shows where the toolbar sends the request. **Next step** opens `authorize`, the first step of the API flow `handle-export`, in the same Local Review Hub window. If the web author later adds a step before sending the request, they insert it in `submit-export` in the web guide and update that guide's entry if its first step changes. The API's `request` sequence still points to the same two flows.

## Where the files belong

The paths below are relative to the root of the named repository unless marked private. The table uses descriptive filenames. Links inside the guides use the stable repository and guide IDs.

| Source | Example destination | Purpose |
| --- | --- | --- |
| [guide.newview.yaml](guide.newview.yaml) | API · `.newview/reviews/export-permission.newview.yaml` | Origin PR. The same step explains the permission check and its denial. A secondary flow explains the test runner's executable mode. |
| [web.newview.yaml](web.newview.yaml) | Web · `.newview/reviews/export-permission.newview.yaml` | Participant PR for the toolbar. It owns its code reference and links to the origin. |
| [compact.newview.yaml](compact.newview.yaml) | Worker · `.newview/reviews/retry-limit.newview.yaml` | Independent PR. A single step explains the limit. **Tests · 1** opens its regression test. The Git recipe below reproduces both files. |
| [generated.newview.yaml](generated.newview.yaml) | API · `.newview/reviews/regenerate-client.newview.yaml` | Separate PR illustrating the empty-step form. Eligibility depends on the actual diff matching the API's approved `generated.client` rule for every eligible change. |
| [qa-preflight.newview.yaml](qa-preflight.newview.yaml) | Dedicated reviews repository · `.newview/reviews/qa-preflight.newview.yaml` | A guide for the `api` code repository. Both comparison commits belong to the API clone. It includes ordered code and prose, test evidence, source classifications and a local test plan. |
| [qa-services.setup.yaml](qa-services.setup.yaml) | API · `.newview/setup/qa-services.yaml` | Reusable recipe. The preflight guide selects just the environment check from its API group. |
| [minimal-config.yaml](minimal-config.yaml) | Single repo · `.newview/config.yaml` | Minimal inline catalog using the frozen built-in v1 template (no policy lock required; matches `newview init` output). |
| [config.yaml](config.yaml) | API · `.newview/config.yaml` | Shared catalog and API policy selection. Web and worker each use their own `.newview/config.yaml` with the matching `repository.alias` and a pinned reference to this catalog. |
| [template.yaml](template.yaml) | Team standards repository · `templates/api-v1.yaml` | Versioned team policy selected by the API. |
| [lock.yaml](lock.yaml) | API · `.newview/locks/api-v1.yaml` | Tracked policy snapshot. Copy the exact bytes, including LF endings. Its SHA-1 Git blob is `59847ebf652f501a44ba854f56803c327f2fa425`. |
| [clones.yaml](clones.yaml) | Private · Windows `%APPDATA%/Newview/clones.yaml` | Set absolute checkout directories for this machine. The private project-specific API directory overrides the private default. See the [macOS and Linux locations](../CONFIGURATION.md#private-directory-mappings). |

The Git URLs and template source revision are illustrative. This layout assumes the team has authorized sharing those URLs. The repository catalog also accepts an empty entry such as `web: {}` for use with a private clone mapping. Keep actual checkout directories in the developer's per-user file. When applying this layout to real repositories, commit the team template, pin its actual commit in the catalog and regenerate the policy lock before opening the example PRs. Pin the actual catalog revision in each participant. Refresh the guides' base and object IDs against those repositories. The [configuration contract](../CONFIGURATION.md) includes the participant configuration shape and the rule for selecting an approved lock.

## Reproduce the compact guide's Git diff

Run this in Git Bash or a POSIX shell. It creates a temporary SHA-1 repository. The fixed identity, timestamps and message reproduce the parentless base commit. The three printed blob IDs identify the selections in the guide, in the order `limit.before`, `limit.after`, `test.after`.

The guide explains one changed line of implementation. Its six-line test appears collapsed under **Tests · 1**. Each selection spans its whole file, so the generated anchor records both file boundaries and the digest of the selected lines. A hand-written guide can omit the anchors.

```sh
(
  set -eu
  work=$(mktemp -d)
  git init -q --template= --object-format=sha1 "$work"
  cd "$work"
  git config core.autocrlf false
  export GIT_AUTHOR_NAME='Example Author' GIT_AUTHOR_EMAIL=author@example.invalid
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  export GIT_AUTHOR_DATE='@1700000000 +0000' GIT_COMMITTER_DATE='@1700000000 +0000'

  mkdir -p src tests
  printf '%s\n' 'export const maxAttempts = 2;' >src/retry.ts
  git add src/retry.ts
  git -c commit.gpgsign=false commit -qm 'Initial example'
  test "$(git rev-parse HEAD)" = 7dc87a24f339688f90eb5614df7468892fc600d1
  git rev-parse HEAD:src/retry.ts

  printf '%s\n' 'export const maxAttempts = 3;' >src/retry.ts
  cat >tests/retry.test.ts <<'EOF'
import { expect, test } from "vitest";
import { maxAttempts } from "../src/retry";

test("allows a third attempt", () => {
  expect(maxAttempts).toBe(3);
});
EOF
  git add src/retry.ts tests/retry.test.ts
  git rev-parse :src/retry.ts :tests/retry.test.ts
  git diff --cached --no-ext-diff HEAD
)
```

## Follow the QA preflight from code to a local check

Open the preflight guide and follow **Explain how to configure the QA database**. It shows the updated diagnostic followed by the prerequisite added to the recipe. The author marks a source comment in the implementation, two lines that construct the test environment and the snapshot that the test produces. Expand **Tests · 1** to inspect the missing-setting case or open its generated output. The walkthrough references **3 of 3** changed implementation and recipe lines. Those lines count once their selections verify against the Git diff, even before the reviewer runs the test.

In **Test locally**, the configured-environment scenario selects only `api/check-env`. The action's **Changed in this PR** link opens the same step at the diagnostic. Providing the named environment setting satisfies the prerequisite. The check reads the environment and exits without connecting to a database. The API group's other action and the web service remain outside this plan.

<details>
<summary>Reproduce the Git selections and test snapshot</summary>

Run this in Git Bash or a POSIX shell from the Newview checkout with Node.js 24.22.2. It creates a temporary SHA-1 repository and uses the checked-in example recipe. The final commands list the Git objects and verify the base and head of the code comparison. The fixture includes the selected API command. Other actions in the shared recipe resolve against the corresponding application catalogs when selected.

```sh
(
  set -eu
  examples="$PWD/spec/v1/examples"
  work=$(mktemp -d)
  git init -q --template= --object-format=sha1 "$work"
  cd "$work"
  git config core.autocrlf false
  export GIT_AUTHOR_NAME='Example Author' GIT_AUTHOR_EMAIL=author@example.invalid
  export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
  export GIT_AUTHOR_DATE='@1700000000 +0000' GIT_COMMITTER_DATE='@1700000000 +0000'
  mkdir -p .newview/setup scripts test
  cat >.newview/config.yaml <<'EOF'
schemaVersion: 1
project: {id: qa-demo, repositories: {api: {}, web: {}}}
repository:
  alias: api
  commands:
    check-qa-env: {run: node --env-file=.env.local scripts/check-qa-env.mjs}
EOF
  tr -d '\r' <"$examples/qa-services.setup.yaml" |
    sed '/^    requires:$/ { N; d; }' >.newview/setup/qa-services.yaml
  cat >scripts/check-qa-env.mjs <<'EOF'
if (!process.env.QA_DATABASE_URL) {
  console.error("Missing setting");
  process.exitCode = 1;
}
EOF
  git add .newview scripts
  git -c commit.gpgsign=false commit -qm 'Existing QA check'
  test "$(git rev-parse HEAD)" = eb2221c435e2287ad73802b3554ae9a2da9ec6a0
  tr -d '\r' <"$examples/qa-services.setup.yaml" >.newview/setup/qa-services.yaml
  cat >scripts/check-qa-env.mjs <<'EOF'
if (!process.env.QA_DATABASE_URL) {
  // Give the operator a location without exposing a connection string.
  console.error("Set QA_DATABASE_URL in .env.local before starting the API.");
  process.exitCode = 1;
}
EOF
  cat >test/check-qa.test.mjs <<'EOF'
import test from "node:test";
import { spawnSync } from "node:child_process";
const env = { ...process.env };
delete env.QA_DATABASE_URL;
test("missing QA setting", (t) => {
  const run = spawnSync(process.execPath, ["scripts/check-qa-env.mjs"], { env, encoding: "utf8" });
  t.assert.strictEqual(run.status, 1);
  t.assert.snapshot(run.stderr.trim());
});
EOF
  node --test-update-snapshots --test test/check-qa.test.mjs
  node --test test/check-qa.test.mjs
  printf '%s\n' 'QA_DATABASE_URL=fixture-only' >.env.local
  node --env-file=.env.local scripts/check-qa-env.mjs
  git add .newview scripts test
  git ls-files --stage
  git -c commit.gpgsign=false commit -qm 'Explain QA preflight'
  test "$(git rev-parse HEAD)" = d022fbd23acced84d99896a713e6bd126d6e6873
)
```

</details>

## Scope of the Git examples

The coordinated guides also use synthetic SHA-1 Git objects. Their recorded lines exist in the example revisions. A fresh clone of Newview contains the guides and their descriptions. Opening their source in a Git-backed reader requires the corresponding Git objects in each mapped repository. The API and web fixtures model these net changes:

| Repository and base | Original selection | Final selection |
| --- | --- | --- |
| API · `8b24567040ef59acb461183f3fa8388139a15d59` | Inside `requestExport`, line 2 queues the job. | Lines 2–4 check `user.canExport` and return status 403 on denial. The original queue call moves to line 5. The separate `scripts/test-permissions` object changes from mode `100644` to `100755`. |
| Web · `ad0bf6560ad689bcc8bb10f216518ce53765b3c7` | Inside `submitExport`, line 2 awaits the export request. | Lines 2–5 capture the response and return a permission-denied message for status 403. Successful requests continue to the existing queued message. |

The generated-only guide illustrates the required document shape and an optional policy pin. Its coverage result depends on a supplied regenerated diff. [Fragment resolution and fingerprints](../FRAGMENTS.md)
