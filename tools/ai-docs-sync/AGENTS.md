# ai-docs-sync agent guide

Internals of ai-docs-sync. Repo-wide rules are in the [root AGENTS.md](../../AGENTS.md); the
consumer guide is [README.md](README.md).

> **Only `TRIAGE_ONLY=1` writes nothing.** Every other run writes to the real consumer repo as
> soon as it reaches a decision: `DRY_RUN=1`, and even a run that exits at the loop guard, moves
> the cursor ref; a plain run force-pushes the rolling branch and opens or updates the PR. See
> [Running locally](#running-locally).

## Code layout

| Path | Role |
| --- | --- |
| `main.mjs` | Reads the env, loads config, runs the stages in order. The only file that reads `process.env`. |
| `src/runtime.mjs` | Every side effect: git, the checkout on disk, GitHub, the model APIs. |
| `src/stages/` | The pipeline, one module per step (below). |
| `src/config.mjs` | `DEFAULTS`, `REPO_OVERRIDABLE`, `DENYLIST`, the contract constants and `.github/docs-sync.yml` parsing. |
| `src/allowlist.mjs` | Which paths are editable docs; rolling branch name validation. |
| `src/git.mjs`, `src/range.mjs` | Git log and diff parsing, range selection, diff packing. |
| `src/narrative.mjs` | PR lookup and the change narrative fed to the models. |
| `src/carry.mjs` | Carrying rolling-branch edits forward, and reviewer decisions. |
| `src/manifest.mjs`, `src/links.mjs` | The doc manifest and relative-link handling. |
| `src/plan.mjs` | Delete, create and link-fix planning after triage. |
| `src/triage.mjs`, `src/screen.mjs`, `src/writer.mjs`, `src/checker.mjs` | Each model stage's prompt, input builder and output parser. |
| `src/gates.mjs`, `src/linediff.mjs` | The mechanical gates and the line diff they use. |
| `src/publish.mjs`, `src/pr-body.mjs` | Commit message, PR marker and PR body. |
| `src/commit.mjs` | Creating the signed rolling-branch commit through the Git Data API. Takes `gh` and `git` as arguments. |

Every module in `src/` except `runtime.mjs` and `stages/` is pure: no `process.env`, no network,
no side effects at import time.

`main.mjs` builds one context from the env, config and runtime, then runs the stages in order.
Each stage reads what it needs from the context and returns what later stages use; returning
`{ done: true }` ends the run. `main.mjs` also deletes the token and API keys from `process.env`
at startup, so child processes never inherit them.

## Pipeline

1. `pick-range`: the range runs from the cursor ref to `HEAD`; `SINCE` overrides it, and with no
   cursor yet it falls back to `PUSH_BEFORE`, then `HEAD~1`. Capped at the newest 250 commits on
   the target's first-parent line.
2. `read-changes`: changed files, ignores, and the change narrative: each commit's title and
   body, plus the title and body of any PR it came from, within `narrative_max_tokens`. A push
   that touches only docs (including merging the rolling PR) stops here, before any paid call.
3. `carry-forward`: validates the rolling branch and carries its open edits, deletes and
   reviewer decisions into this run (see [Rolling branch](#rolling-branch)).
4. `read-docs`: the manifest of editable docs and the guideline files.
5. `triage-docs`: the triage model picks docs to update, create or delete.
6. `screen-docs`: `screen_model` reads the docs triage picked for an update, before the writer is
   paid (see [Screen](#screen)). Ends the run (moving the cursor) when nothing is left to write or
   delete and the open PR needs no refresh.
7. `write-docs`: `writer_model` rewrites each doc and `create_model` writes each new one, up to
   `writer_concurrency` at a time. A second wave links new docs from an index. A correction goes to
   the model that wrote the draft. The Anthropic cache is per model, so the shared prefix gets a
   cache breakpoint only for a model with more than one call planned across the two waves; that
   model's first call runs before its others to warm it. An update, link fix-up or index update
   comes back as edit blocks and a create as the whole file (see [Writer output](#writer-output)).
   A doc the writer leaves unchanged skips the checker and is listed as a gate 1 "no change" drop.
8. `check-docs`: the checker model reviews every rewrite, create and delete, with the guideline
   files in `<guidelines>`. Before its verdict is acted on, `mechanicalIssues` adds the dashes and
   attribution it finds on added lines as `must` issues. The stage can demand at most one
   correction pass of a rewrite, or drop a create or delete.
9. `gate-docs`: the mechanical gates.
10. `report`: logs the result, and ends the run (moving the cursor) when nothing survived.
11. `publish`: renders the commit message, PR title and PR body, pushes the rolling branch,
    opens or updates the PR, requests `reviewers` (users and teams in separate calls, so the
    Actions token, which cannot see teams, still requests the users; the PR author, who is the
    `DOCS_SYNC_TOKEN` user when one is set, is left out since GitHub refuses that request; a failed
    request logs a warning and the run carries on), sets the commit status and moves the cursor.

Every affected doc the screen keeps is written; there is no per-run cap.

### Partial clone

The workflow checks the target branch out with `filter: blob:none`: every commit and tree, but
only the file contents of the target head. The working tree is complete, so `setup_command`,
prettier and the link checks see every file.

Diffs and rename detection read older contents, so a stage calls `fetchBlobs(pushUrl, ranges)`
before any `git diff`, `git show` or `git diff-tree -M` over those ranges. It lists the blobs on
both sides, keeps the ones missing locally and gets them in one authenticated fetch. In a full
clone nothing is missing and it does nothing.

Every other git call runs with `GIT_NO_LAZY_FETCH=1`. A diff over a range nobody fetched fails
the run instead of asking GitHub for the contents without credentials, which a private repo
refuses, and a cursor commit that is not in the clone still counts as "not an ancestor". `gitOk`
turns any git failure into `false`, so only use it for commands that read commits and trees.

### Screen

Triage sees no doc bodies and `read-changes` leaves doc files out of the diff, so triage cannot
know that the author already updated a doc. The screen gets the guidelines, the narrative and the
packed diff, then for each doc triage's reason, the doc's own diff over the range in
`<already_changed>` and its text in `<current>`. A renamed doc is compared with its old path, so
only its edited lines show, and a rename without edits counts as not touched. Docs are batched with `checkInBatches` and
`checker_batch_tokens`, like the checker's.

It reads only updates whose reason is still the one triage wrote. `applyInboundLinks` and
`planCreates` add a note to the reason of a doc that must also fix or gain a link, and that edit is
needed whatever the doc says. These are never screened either:

- creates, deletes, link fix-ups and index updates;
- docs in `staleCarried`, whose edit documents code changes from before the range;
- docs in `tombstones`, which the rolling branch deletes: leaving one alone would leave it deleted;
- docs whose `source_files` name a file left out of the packed diff (over `max_diff_tokens`): the
  screen would judge them without that code, while the writer gets its patch;
- docs over `max_doc_tokens`, which `write-docs` holds back.

A doc in `carried` is read in the rolling branch's version, which is what the PR would leave.

Only an explicit `keep: false` drops a doc. It is logged with its evidence and listed in the PR
body, except a carried doc: its earlier edit stays in the PR, so it is listed as carried forward.
For a kept doc the evidence, which quotes the wrong line or names the missing fact, replaces
triage's reason for the writer, the checker and the PR body; empty evidence leaves the reason.

### Creates

A new doc is created when the change adds a user- or developer-facing surface (an app, package,
service, CLI command, config area, API, workflow or integration) that no doc covers and that
would not fit in an existing one.

Placement is checked before any writer call: the path must sit in a directory that already holds
an editable doc, one new directory level under such a directory, or beside a sibling directory's
doc of the same name (`packages/new/README.md` next to `packages/old/README.md`). The repo root
does not count as a parent or sibling, so a new top-level directory is always refused.

The exemplar, used for structure and heading depth, is the same-named doc in a sibling directory,
else the median-sized doc in the same directory, else one in the parent. A create larger than 3x
its exemplar is held back when the exemplar is over 400 bytes.

The second writer wave links the new doc from the `README.md` or `index.md` in its directory or
the parent, else the shortest-path doc that already links into that directory, its parent or a
sibling directory. If a create is held back, so is its index update. The checker drops a create
that duplicates an existing doc's scope or that the diff does not justify.

### Deletes

Triage nominates a delete only when a doc's whole subject is gone from the code, citing the diff
files that removed it. A delete whose cited files are not in the diff is listed as a suggested
deletion and not acted on: narrative text alone never deletes a doc. The checker confirms or
drops every delete. Editable docs that link to a deleted doc get their links removed or
retargeted in the same run; links from docs the tool may not edit are listed under the delete.

### Gates

Run on every change: the path allowlist, resolution of added links against the post-edit tree,
dash and attribution checks, size sanity, a banner for guideline-file edits and deletes, and
prettier when `format_check: strict`. Results go to the `docs-sync/gates` commit status, since a
PR pushed with `GITHUB_TOKEN` runs no CI.

Dashes are handled twice. `mechanicalIssues` runs before a checker verdict is acted on and returns
`must` issues tagged `source: 'style'` for dashes and attribution on the lines the draft adds;
`decideAfterCheck` sends the file to the correction pass for them whatever the model's verdict,
except when it is `drop`. `gateStyle` (gate 4) is the fallback for what survives, which happens
when the correction call fails or returns unparseable output, or when the writer leaves a dash in.

`gateStyle` masks fenced blocks, code spans, HTML comments, link targets, URLs, HTML tags and YAML
front matter, so a dash inside a code sample is never touched, and it only rewrites lines this run
added: lines carried from an earlier draft keep their dashes. Its replacement table lives in
`fixParagraph` and works a paragraph at a time, so a dash at the end of a wrapped line and a pair
split over two lines follow the same rules as on one line. A number range becomes a hyphen, a pair
becomes parentheses, a label in a list item, heading or table cell becomes a colon, any other
single dash becomes a colon, or a comma when the sentence already has a colon, and a dangling dash
is dropped. Unspaced `--` and a spaced hyphen are reported, not rewritten. Attribution on an added
line still drops the file.

Every replacement comes back in `fixes` as `{ line, before, after, count }`, and
`describeDashFixes` turns those plus `left` (added lines whose dash pairs with one on a line this
run did not change) into the PR body line. Gate 4 fixes never fail the status.

`gateFlags` adds the non-blocking `style` flag next to `new_urls`, `raw_html` and `vendor_names`:
bullets that start with a bold label, unspaced `--` outside code, and a spaced hyphen used as a
dash, each with its line numbers.

### Writer output

`parseUpdateOutput` in `src/writer.mjs` applies the edit blocks of an update to the current text,
and those of its correction to the draft. Each `<find>` must occur there exactly once, edits must
not overlap, an edit that adds or removes lines must copy the indentation of its first line, and
either all of them apply or none do. An empty `<replace>` for whole lines removes their line break
too, and the doc keeps its own line endings. `<no_change/>` returns the text as it was, and a
whole file in a four-backtick fence is accepted.

The tags are matched only where the prompt puts them: an opening tag at the start of a line, a
closing tag at the end of one. When they do not form complete blocks, or the doc has such a tag in
one of those places itself, nothing is applied, because the parser cannot tell doc text from the
format.

When the edits do not apply, or the output was cut off by `writer_max_tokens`, the run logs the
reason and makes one more call that asks for the whole file. Its usage label ends in
`(whole-file retry)`, so the extra cost shows in the log and the PR body. This is also why
`max_doc_tokens` still limits updates. A create that was cut off is held back without a retry.

A correction that changes nothing leaves the draft standing. It is marked `declined`, not
`corrected`, and the log and the PR body say so next to the checker's issues.

### Failures and retries

Every GitHub and model call has a timeout and is retried once, with backoff, on a 5xx, 429 or
529. A second failure fails the run and leaves the cursor, so the next push picks the range up
again. Three exceptions:

- A screen failure, an outage included, unparseable output or a doc missing from the answer keeps
  the doc for the writer, with a warning.
- A checker failure leaves the edits unchecked. Dashes and attribution that `mechanicalIssues`
  finds still send the file to the correction pass.
- A writer failure holds back only that doc, unless no writer call succeeded and at least one
  failure was an outage (5xx, 429, 529, network error) rather than about the request (a 400, a
  timeout). Then the run fails.

## Prompts

Each model stage owns its prompt next to the input builder and output parser that go with it:
`TRIAGE_SYSTEM` and `triageUser` in `src/triage.mjs`, `SCREEN_SYSTEM` and `screenUser` in
`src/screen.mjs`, `WRITER_SYSTEM`, `writerPrefix`, `writerDocPart`, `correctionPart` and
`WHOLE_FILE_REQUEST` in `src/writer.mjs`, `CHECKER_SYSTEM` and `checkerUser` in `src/checker.mjs`.
Two constants are shared: `DOC_STYLE` in `src/prompting.mjs` holds the writing rules for any doc
text, and `UNTRUSTED` marks repository text as data. Prompts stay in the tool rather than in
`core/`, because no other tool shares them.

`DOC_STYLE` gives way to the consumer. The docs in `<guidelines>` (the consumer's `AGENTS.md` plus
any nested one above a changed file) and the voice of the doc and its neighbours win over the
defaults. Two rules hold whatever the guidelines say: no en or em dashes in prose, with no `--` or
spaced hyphen standing in for one, and no attribution. `WRITER_SYSTEM` includes `DOC_STYLE`
verbatim and adds one set of rules per case: update, create, link fix-up. It also describes both
output formats, one per action, because the prefix cache includes the system prompt: it has to stay
byte-identical across the calls of a run to one model. `CHECKER_SYSTEM` gets
`<guidelines>` too, so it can tell the repo's voice from a style problem, and its style modes are
always `should`.

Lines the tool adds or rewrites never show how a secret's value is made; untouched lines stay as
they are. Under "Rules for every doc", `WRITER_SYSTEM` tells the writer to name a secret's
variable (API key, token, signing key, password) and its requirements (length, format, where it
is used), never the command or snippet that generates its value and no sample secret value, and
to point the reader to `.env.example` or their own tooling. The update rule to keep every true
fact, command, path and link target has a carve-out for this: a secret-generating command on a
line the writer rewrites is dropped. `CHECKER_SYSTEM` flags such a command or sample value on
added lines, or anywhere in a create, as `must`, even when the replaced line showed the same
command, and dropping one is never mode 4.

Prompt prose follows the same rules as the docs. `test/prompts.test.mjs` scans every prompt for en
and em dashes, for `--` in prose and for the shouted `ONLY`, `COMPLETE`, `NOT` and `NEVER`. It
also pins the `DOC_STYLE` precedence paragraph and both hard rules, that `WRITER_SYSTEM` contains
`DOC_STYLE` and no "two hyphens" instruction, that the checker no longer lists "model or vendor
names" as a violation, that `correctionPart` applies style notes only to lines already changed,
that `checkerUser` renders `<guidelines>` first, the secret rule and its carve-out in
`WRITER_SYSTEM` with the matching `must` paragraph in `CHECKER_SYSTEM`, that `TRIAGE_SYSTEM` names
the later read while `SCREEN_SYSTEM` judges the text and not the reason, and the output contract:
the edit blocks and `<no_change/>` that `parseUpdateOutput` depends on, and the four-backtick fence
that `parseWriterOutput` depends on. `write-docs.test.mjs` checks that every writer call gets the
same system prompt.

Other suites pin phrases the parsers and the plan rely on: the JSON action shape in
`triage.test.mjs`, the delete rules in `checker.test.mjs`, the writer's link rules in
`writer.test.mjs`, the `<reviewer_decisions>` block and the writer's "keep every existing link to
a doc whose delete a reviewer reverted" in `carry.test.mjs`, and the `<exemplar>`, duplicate-scope
and index-link phrases in `plan.test.mjs`.

Prose cannot be unit-tested, so compare drafts before and after a prompt change.
`TRIAGE_ONLY=1` is free; the writer comparison costs a few dry runs.

1. Pick two or three ranges with a mix of updates and a create. The usual one is this repo at
   `SINCE=c471546`, the range `c471546..4ae6408` that produced the doc edits merged in #9.
2. Run each range with `DRY_RUN=1` from the released tag and from the branch, as in
   [Running locally](#running-locally). `DRY_RUN` moves the cursor, so use a sandbox fork or put
   the cursor back with `git push -f origin <sha>:refs/ai-docs-sync/cursor`.
3. Compare the drafts: `rg '[–—]| -- '` must find nothing in prose, hype words and bold-label
   bullets should be gone from added text, untouched paragraphs must be identical, and no doc may
   hit the size gate because of restyling.

## Rolling branch

The branch is always the target head plus one commit by `github-actions[bot]` holding every open
edit. The tree is built with git plumbing in a throwaway index, so the working tree never changes.

The commit is signed. It is created through the Git Data API with `COMMIT_TOKEN` (the Actions
token) and no custom author, the only way GitHub signs it, so "require signed commits" rules pass.
Its blobs and tree are recreated on GitHub first, and every returned SHA must equal the local one.
GitHub is the committer; `isBotCommit` and `isToolCommit` know it by its bot author. Without
`COMMIT_TOKEN` the bot is set as author and the commit stays unsigned.

The push fetches the commit by SHA and pushes it with `GITHUB_TOKEN` and `--force-with-lease`
pinned to the branch state the tool inspected, so a `DOCS_SYNC_TOKEN` push still triggers CI.

Besides the tool's commits, the branch may hold merges and other people's commits that only add,
edit, delete or rename editable docs (a rename counts only when both paths are editable).
Anything else, or a branch the tool never committed to, makes the run refuse before any paid call.

While a PR from the rolling branch into the target is open, its edits and deletes carry into the
next run. If the target has since changed a carried file, the change is discarded and the file
goes back to triage with the earlier code changes it documented; triage may select it again and
redo it on the target's new version. If the target deleted the file, the carried change is
dropped. A new nomination beats a carried one: an update of a carried delete restores the doc, a
delete of a carried edit replaces the edit. After the PR is merged or closed nothing carries.

A reviewer's change on the branch beats the tool's while the PR stays open: a deleted doc stays
deleted, a renamed doc keeps its new path (links retargeted), a deleted new doc is not created
again, a restored doc is not deleted again. If the target later changes a doc a reviewer deleted,
the delete is discarded and reported. Because every run rebuilds the branch and drops reviewers'
commits, decisions are recorded in a `Reviewer decisions:` section of the tool's commit message
and read back next run, rechecked against the branch. Forging those lines is harmless: a decision
can only stop a write, never cause one, and each is checked against the allowlist and the branch
tree before use.

## PR body

The body opens with the range line, then lists deleted docs, reviewer changes, new docs and
edited docs in that order. Each file line gives the path and, after a colon, the reason (the
screen's evidence when there is any, else triage's), followed by the checker's verdict and issues
and whether a correction pass addressed them, changed nothing or failed.
`checkerLines` lists issues from the dash and attribution check (`source: 'style'`) apart from the
checker's, so a reviewer can tell a regex finding from a model's judgement, and new and edited
docs add the `describeDashFixes` line when gate 4 replaced or left a dash. Then come carried and
discarded changes, held-back files and their gate, new links, raw HTML and vendor names, "Style to
check (not blocking)" with each doc's `style` flag, suggested deletions, code files left out
of the diff, "Read and left as they are" with the docs the screen dropped, the commits and PRs in
the range, and API cost. A guideline-file edit or delete is bannered at the top with its diff,
capped at 8,000 characters.

- Everything model- or narrative-derived is defused: no live `@mentions`, no closing keywords,
  no raw HTML.
- Capped at `PR_BODY_MAX` (60,000 characters). Over it, detail is shed in steps: narrative,
  checker notes and the docs left as they are, flags, per-file detail, then non-deleted file
  lines. Deleted paths and reviewer changes are never cut.
- A hidden `<!-- ai-docs-sync {...} -->` marker keeps up to `MARKER_RUNS` (20) runs within
  `MARKER_MAX_CHARS` (20,000), oldest dropped first. It is informational only and never drives
  control flow; the rolling PR is located by head and base.

## Cursor

`CURSOR_REF` (`refs/ai-docs-sync/cursor`) moves to `HEAD` whenever a run reaches a decision: a
docs-only push, no code files left after ignores, nothing affected, nothing surviving the gates,
a dry run, a published PR. A failed run leaves it. `TRIAGE_ONLY` never moves it.

## Security invariants

- Writes and deletes are limited to `.md` files in `doc_paths` minus `never_touch` minus
  `DENYLIST`, checked on the canonicalised path (no `..`, no absolute path, no symlink component)
  after every model call.
- The diff, commit messages and PR bodies are data and only ever go in user turns.
- The writer loads the target branch's guidelines, never a draft from the same run.
- No write credential is persisted in the checkout. Only the push, cursor-update and `fetchBlobs`
  child processes get a token (`GITHUB_TOKEN`; `COMMIT_TOKEN` is only used for API calls), via env, from
  a throwaway git dir that borrows the checkout's objects, so no hook or config written into
  `.git` runs next to it. `fetchBlobs` writes what it gets into the checkout's objects.
  `setup_command` is not sandboxed.
- The force-push target is validated: never the target or default branch, safe charset only.

## Changing a model

Edit `DEFAULTS` in `src/config.mjs`, then check two places in `core/models.mjs`, which every tool
shares:

1. `PRICES`: add the new model, or the cost line reports it as unpriced and leaves it out of the
   total. Set `cacheRead` when cache reads do not cost a tenth of input, and `long` when the vendor
   charges more above a prompt size: `over` is the threshold in tokens (cached ones included), `in`
   multiplies the input and cache rates, `out` the output rate.
2. `EFFORT_MODELS` and `REASONING_MODELS`: regexes gating Anthropic `output_config.effort` and
   OpenAI `reasoning.effort`. A model that does not match silently loses its effort config
   rather than erroring.

Then update the models named in the README's Secrets section.

## Running locally

`cd` into a full clone of the consumer repo, fetched and checked out at its target branch, so the
config and the rolling branch's remote-tracking ref are current:

```bash
git fetch origin && git checkout --detach origin/develop
```

```bash
GITHUB_TOKEN=$(gh auth token) REPO=owner/name TARGET_BRANCH=develop SINCE=<sha> \
  ANTHROPIC_API_KEY=sk-ant-junk OPENAI_API_KEY=sk-junk TRIAGE_ONLY=1 node /path/to/ai-tools/tools/ai-docs-sync/main.mjs
```

| Env | Effect |
| --- | --- |
| `SINCE` | Start of the range; must be an ancestor of the target head. Skips the cursor read. |
| `TRIAGE_ONLY=1` | Stops after triage, before the screen, and never writes. With junk API keys every free step runs (range, changed files, narrative, packed diff, carry-forward, manifest, guidelines) and the run dies at a 401 having spent nothing. |
| `DRY_RUN=1` | Runs the model calls and gates (paid), prints the branch, diffs, PR title and body and the reviewers it would request, and moves the cursor. Pushes no branch, touches no PR. |
| `DEBUG=1` | Logs every model's raw output and stack traces to stderr. |
| `PUSH_BEFORE`, `PUSH_FORCED` | From the push event; used only when there is no cursor ref. |
| `RUN_URL` | Linked from the PR body, the commit message and the commit status. |
| `COMMIT_TOKEN` | Creates the commit. Only the Actions token gets it signed, so leave it unset locally: the commit is then made with `GITHUB_TOKEN`, unsigned, as `github-actions[bot]`. |

`GITHUB_TOKEN` is needed even for `TRIAGE_ONLY`: the cursor ref, the default branch, the open
rolling PR and the commit-to-PR lookups are all API reads. `workflow_call` cannot be dispatched
directly, so workflow changes have to be proved on a real push in a consumer repo.

## Testing

Each pure module has a suite in `test/`. `test/helpers.mjs` provides `CFG_TEXT` and `cfg()` (a
representative consumer config) and `tmpRepo(files)`, which writes a throwaway tree to a temp
directory. `publish.test.mjs` pins the exact marker shape and `config.test.mjs` pins
`STATUS_CONTEXT`, since both are consumer contracts. `screen-docs.test.mjs` runs `triageDocs` and
`screenDocs` with a fake model, so which docs are screened is tested against the real planning, and
runs every stage after `pick-range` on a temporary git repo to check what a dropped carried doc
leaves in the commit and the PR body.

## Consumer contracts

Changing any of these changes behaviour in every consumer repo:

- `.github/docs-sync.yml` and its `REPO_OVERRIDABLE` keys, with their defaults (`branch`
  `docs/repo/sync`, `label` `docs-sync`, `reviewers` none) and the `@login` / `@org/team` syntax
  of `reviewers` (checked at config load; a team must be in the repo owner's org).
- `CURSOR_REF` and `STATUS_CONTEXT` (`docs-sync/gates`).
- The `Reviewer decisions:` section of the commit message, which the next run parses.
- The commit identity (`BOT_NAME`, `BOT_EMAIL` in `src/git.mjs`, or the Actions token's bot when
  the commit is signed): the ownership check knows the tool's own commits by a bot address, so a
  change can make every existing rolling branch refuse.
- The `<!-- ai-docs-sync {...} -->` marker shape: the next run reads it back for run history.
- The workflow inputs (`target_branch`, `since`, `dry_run`) and secret names.
