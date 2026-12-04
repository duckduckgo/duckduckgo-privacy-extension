---
name: extension-release
description: Guide a release of the privacy extension end to end, on one of three channels - "stores" (Chrome/Firefox, plus Edge and Opera, via the store-review flow), "apple-embedded" (the embedded build shipped to the Apple browsers repo) or "chromium-embedded" (the build the DDG Chromium fork rolls from). Covers the version-bump PR, merging, finding the Asana release task, test builds with a summary of what changed, and store uploads / downstream hand-off. Use when the user wants to cut, ship, re-cut or continue any extension release. Takes an optional argument naming the channel.
---

# Extension release

This repo ships three builds through three separate release flows. Each is started by a
version bump in its own manifest landing on `main`:

| Channel | Manifest | Workflow on merge | Goes to | Asana automation |
| --- | --- | --- | --- | --- |
| `stores` | `browsers/chrome/manifest.json` (+ firefox, embedded) | `release.yml` (needs `ci release` in the commit message) | GitHub release → Chrome, Firefox, Edge, Opera stores (manual uploads) | `Extension Release <version>` task |
| `apple-embedded` | `browsers/embedded/manifest.json` | `release-embedded.yml` | PR on `duckduckgo/apple-browsers` | `Apple Embedded Extension Release <version>` task, or a comment on the autoconsent Apple task |
| `chromium-embedded` | `browsers/chromium-embedded/manifest.json` | `release-chromium-embedded.yml` | commit on orphan branch `build/chromium-embedded/release`, which the DDG Chromium fork rolls as a submodule | none |

Run the automated parts, gather context for the manual ones, and **stop at every
checkpoint (⏸)** for the user to act or confirm. Never merge a PR, upload to a store,
push to a release branch or complete an Asana task without the user's go-ahead in this
conversation.

## Choose the channel

If the skill was invoked with an argument, map it: `stores` / `extension` / `chrome` /
`firefox` → **stores**; `apple` / `embedded` / `ios` / `macos` → **apple-embedded**;
`chromium` / `chromium-embedded` / `ddg-chromium` → **chromium-embedded**. Otherwise ask
with AskUserQuestion (single select, the three channels, `stores` first), describing each
with its "Goes to" column above.

Cross-channel effects to mention when relevant:

- A **stores** release also bumps the embedded manifest (`scripts/bumpVersion.js`
  writes chrome, firefox and embedded), so it triggers an **apple-embedded** release
  too. If the embedded manifest is already *ahead* of the new version (it gets bumped on
  its own between store releases), the stores bump would move it backwards: check
  first and, if so, restore the embedded manifest in the release PR (or bump only
  chrome + firefox) and tell the user.
- **chromium-embedded** is never bumped by the other flows. Shared code changes reach
  the Chromium fork only when someone bumps (or otherwise edits) that manifest.

## Shared reference

| Thing | Value |
| --- | --- |
| Repo | `duckduckgo/duckduckgo-privacy-extension`, default branch `main` |
| Asana project | Extension Review/Release `312629933896096` |
| Section with merged PRs waiting to ship | Release `1138897367672278` |
| Section with release tasks | Extension releases `1201759129227683` |
| Stores release task template | `1201192367380462` |
| Apple embedded release task template | `1213491725945432` |
| Version custom field | `1204270899747122` |

**Versions** are dates with no zero padding, `YYYY.M.D` (`2026.12.4`), on every
channel; the Chrome Web Store rejects leading zeros. Older chromium-embedded bumps used
padded dates (`2026.12.03`). In every channel the new version must compare greater than
the manifest's current one; if a version was already used today, ask the user what to use.

`scripts/bumpVersion.js [version] [browser]` bumps all of chrome/firefox/embedded, or
only the named browser (`embedded`, `chromium-embedded`, ...). It strips leading zeros
(warning on stderr), rejects malformed versions, defaults to today's date when called
with no arguments, and prints the version it wrote. Always set manifest versions with
it rather than by hand.

`gh` may be limited to `gh api` (REST). The REST forms are given below;
`gh pr ...` / `gh workflow ...` work too where the full CLI is available. Workflow run
status for any workflow:
`gh api 'repos/duckduckgo/duckduckgo-privacy-extension/actions/workflows/<file>/runs?per_page=3' --jq '.workflow_runs[] | [.id,.event,.head_sha[0:7],.status,.conclusion,.html_url] | @tsv'`.
On failure, list jobs with `.../actions/runs/<id>/jobs` and fetch the failed job's
`.../actions/jobs/<job_id>/logs`.

**Comments the skill posts start with 🤖** followed by a space, so readers can tell
they came from automation rather than from the person whose account posted them. This
covers every Asana comment on any channel (release tasks, store subtasks, Apple and
Chromium tasks) and any GitHub comment. In HTML comments put it first inside `<body>`:
`<body>🤖 <strong>Store status update:</strong> ...`. It applies to comments only, not
to task descriptions, subtask notes or the store status table.

---

# Channel: stores

Chrome and Firefox via the store-review flow. The Chrome build also goes to Edge and Opera.

## S0 - Orient

Work out where the release is, so the skill can resume midway:

1. `git fetch origin main --tags`; read `jq -r .version browsers/{chrome,embedded}/manifest.json`
   on `origin/main` and the latest tag (`git tag --sort=-creatordate | head -1`).
2. Open release PR:
   `gh api 'repos/duckduckgo/duckduckgo-privacy-extension/pulls?state=open&per_page=100' --jq '.[] | select(.head.ref | startswith("release/")) | [.number, .title, .html_url] | @tsv'`
3. Incomplete release task: Asana `search_tasks` with `text: "Extension Release"`,
   `projects_any: 312629933896096`, `completed: false`. Ignore
   `Apple Embedded Extension Release ...` tasks here.
4. **Last shipped version.** The latest tag is not always in the stores: a release can be
   tagged and then abandoned (2026.11.27 was). Starting from the latest tag, find its
   `Extension Release <tag>` task and check its `Send to store: Chrome` / `Firefox`
   subtasks (under `Send to stores`). If they're incomplete, that version never shipped:
   step back one tag and repeat. Call the result `<shipped>`; use it, not the latest tag,
   for every "what's going out" range below, and tell the user when the two differ.

Then tell the user which step you're starting from:

- no release PR, chrome manifest version == latest tag → S1
- open `release/<version>` PR → S2
- chrome manifest newer than latest tag → `release.yml` is running or failed → S3
- release task exists → S4 (or S5 if testing is done). If some `Send to store` subtasks
  are already complete, run **Store status** (S5) first and report it.

## S1 - Prepare the release PR

1. Show what's going out: `git log --oneline <shipped>..origin/main`. If it is empty
   or only dependabot / embedded-only commits, ask whether a release is worth cutting.
2. List PR tasks in the Release section: Asana `get_tasks` with
   `section: 1138897367672278`, `opt_fields: name,assignee.name,completed`. The incomplete
   ones become the "Included In This Release" list. Flag stale ones, e.g. left over from
   a release that did ship but whose tasks were never closed.
3. Propose the version (today, `YYYY.M.D`) and compare it with the embedded manifest
   (see cross-channel effects). Say plainly which of these applies:
   - embedded is lower → it's bumped too, and merging starts an **apple-embedded** release
   - embedded is equal → it's unchanged, and **no** Apple release starts
   - embedded is higher → it would go backwards; keep it out of the PR
   ⏸ Confirm the version.
4. Start the stage workflow:
   ```bash
   gh api -X POST repos/duckduckgo/duckduckgo-privacy-extension/actions/workflows/stage.yml/dispatches -f ref=main -f 'inputs[version]=<version>'
   ```
   It runs `bundle-config` (fresh privacy config and tracker lookup), bumps the
   manifests, commits `Release <version> [ci release]` to `release/<version>`, and opens
   `Prepare release <version>`.
   Local fallback: `scripts/prepare-release-pr.sh [version]` (needs a GPG signing key).
5. Watch `stage.yml` (wait with a background loop on the run's status; don't poll in
   the foreground) and report the PR link.

## S2 - Merge the release PR

1. Files: `gh api repos/duckduckgo/duckduckgo-privacy-extension/pulls/<n>/files --jq '.[].filename'`.
   Expect only the manifests, `shared/data/bundled/extension-config.json`,
   `shared/data/etags.json` and possibly `tracker-lookup.json`. Flag anything else.
2. CI: the PR is opened with the workflow's `GITHUB_TOKEN`, so the test workflows don't
   run on it; expect only the Asana sync check. Don't report the PR as green. Since the
   PR only adds config and versions, report CI on `main`'s head commit instead:
   `gh api "repos/.../commits/$(git rev-parse origin/main)/check-runs?per_page=100" --jq '[.check_runs[] | .conclusion] | group_by(.) | map("\(.[0]): \(length)") | join(", ")'`
   and list any check that isn't `success` or `skipped`.
3. ⏸ The user (or a reviewer) approves and merges. Remind them:
   - **Squash merge and keep `[ci release]` in the commit title** (e.g.
     `Release <version> [ci release] (#<n>)`). Without `ci release` in the head commit
     message, `release.yml` is skipped. If that happens it can be started by hand:
     `gh api -X POST .../actions/workflows/release.yml/dispatches -f ref=main`.
   - Merge only if the user explicitly asks you to; otherwise wait for them to say it's merged.

## S3 - Release workflow and Asana task

1. Watch `release.yml` for the merge commit (it may already be done when the user says
   it's merged). It builds Chrome and Firefox, creates GitHub release `<version>` with
   both zips and a changelog, then runs `scripts/asana-release.js`, which:
   - duplicates the template into `Extension Release <version>` in the Extension
     releases section, filling in the release URL and the "Included In This Release" list
   - attaches both zips
   - adds each included task's assignee as a follower and creates one
     `Extension Testing` subtask per assignee, leaving the template's own unassigned
     `Extension Testing` copy in place as well
   - sets the version field on each included task
   If the Asana step failed but the GitHub release exists, say so: the task has to be
   made by hand from the template, and builds come from GitHub.
2. Find the task: `search_tasks` with `text: "Extension Release <version>"`,
   `projects_any: 312629933896096`, then `get_task` with
   `opt_fields: name,html_notes,permalink_url,assignee.name,attachments.name,subtasks.name`.
   `get_task` doesn't return subtask assignees, so get the `Extension Testing` subtasks'
   owners with `get_task` per subtask (`opt_fields: assignee.name,completed`).
3. Report: the task link, attachments, follower count, who owns each `Extension Testing`
   subtask (flag owners shown as away or on leave), and whether the description still
   has the DRI placeholders.
4. If the embedded manifest changed, also point at the `Apple Embedded Extension
   Release <version>` task and the Apple PR (see A3).

## S4 - Builds, testing brief and release task setup

Builds are on the Asana release task (attachments) and the GitHub release:

```bash
gh api repos/duckduckgo/duckduckgo-privacy-extension/releases/tags/<version> --jq '.html_url, (.assets[] | .name + "  " + .browser_download_url)'
```

- Chrome / Edge / Opera: `chrome-release-<timestamp>.zip`. Unzip and load unpacked
  from `chrome://extensions` (developer mode).
- Firefox: `duckduckgo_search_tracker_protection-<version>.zip`. Load as a temporary
  add-on from `about:debugging`, or `npx web-ext run -s <unzipped dir>`.

To download locally, use a fresh directory:
`gh api -H 'Accept: application/octet-stream' repos/.../releases/assets/<asset_id> > file.zip`.

Write the testing brief (see **Testing brief** below) for the range
`<shipped>..<version>`, keeping only what reaches Chrome/Firefox. Also point the
user at the standing `Extension Testing` subtasks (smoke, happy path, regression,
acceptance).

### Release task setup

List these updates as the plan, **all on by default**, leaving out any that don't apply
(e.g. no away testers):

1. **Add the testing brief** to the `Release Specific Testing` subtask, appended after
   its existing notes.
2. **Comment on the release task** (🤖-prefixed) that the release-specific testing notes are in,
   linking the subtask and naming the main areas to test.
3. **Assign the release task** to the user.
4. **Set the user as Release DRI** in the description (only that line changes; the
   Secondary DRI stays a placeholder unless the user names someone).
5. **Unassign `Extension Testing` subtasks** whose owners are away, naming them.
6. **Delete the unassigned template copy** of `Extension Testing` (only if it has no
   comments and only the four standard checklist subtasks).
7. **Add the store status table** to the description, under `Release URL` (see
   **Store status table** in S5), with every store `⏸️ Not submitted` and the version
   each store serves now.

⏸ Then ask with AskUserQuestion, single select (multi-select options can't be
pre-checked, so "all" is the default answer instead):
- **Apply all (Recommended)**
- **Apply some**: the user says which numbers to skip (via "Other" or a follow-up)
- **None for now**

Carry out what was chosen:
- Before writing any task description, re-read its `html_notes` and `projects.name`
  and keep everything else as it is. Sending mentions and task links back as
  `<a data-asana-gid="..."/>` is fine: Asana expands them again. Afterwards read
  `notes` back and check nothing was lost.
- Delete only after the user chose it in this step, and re-check the task first.
- Report each change with a link.

**Waiting on testers.** This usually takes a day or two of everyday browsing. Show who
owns each `Extension Testing` subtask and whether it's done. If the user stops here,
tell them to run the skill again to resume; S0 picks it back up.

**If a regression is found**, comment on the release task with the link and ask whether
to pause or abandon. To abandon, the fix lands on `main` and the release is re-cut with
a new version (back to S1). Close the old task with a comment naming the replacement.

## S5 - Store uploads

1. List the `Extension Testing` subtasks and their state. ⏸ Ask (single select) whether
   to ship now, wait for testers, or ship Firefox only, even if some are still open.
   Firefox only is not a holding step: AMO publishes a listed add-on as soon as its
   automatic checks pass (minutes), and the human review comes later. Say so when
   offering it.
2. `get_task` on the `Send to stores` subtask with
   `opt_fields: subtasks.name,subtasks.completed,subtasks.notes`. Each
   `Send to store: <Store>` subtask has the current upload steps and console links for
   that store. Read them from there, not from memory. Credentials live in the team
   password manager; never ask for them in chat.
3. Gather what each upload needs from the GitHub release:
   - Chrome, Edge, Opera: `chrome-release-*.zip`
   - Firefox: `duckduckgo_search_tracker_protection-<version>.zip` (the subtask may still
     name the older `duckduckgo_privacy_essentials-*` file); the source zip
     `https://github.com/duckduckgo/duckduckgo-privacy-extension/archive/refs/tags/<version>.zip`;
     and the reviewer note with build steps (`npm run release-firefox`, output in
     `build/firefox/release/`) and Node/npm versions from the `Built with node ...` line
     at the end of the release notes
   - Opera: the tag URL and the Node/npm versions
   - If a manifest gained permissions, remind them that Chrome asks for a justification.
4. One store at a time. ⏸ For each: give the file and steps, wait until the user says
   it's submitted, then mark that subtask complete (`update_tasks`, `completed: true`)
   with a short dated comment ("🤖 Submitted 2026-12-05, pending review"), including any
   validation warnings the user mentions. Then run **Store status**: that store moves to
   `🕓 In review` (or straight to `✅ Live`; AMO often publishes within minutes), which
   updates the table and posts the thread update. If they skip a store, leave it open
   and note why.
   For Chrome, warn: never click "Unpublish". To limit a bad release, lower the rollout percentage.
5. When all four are done, mark `Send to stores` complete.

### Store status

Check which version each store is actually serving. These are public endpoints, no
login needed. They need the hosts `addons.mozilla.org`, `clients2.google.com`,
`edge.microsoft.com` and `addons.opera.com`; if the network policy refuses one, name the
host and carry on with the others.

```bash
# Firefox: the live listed version
curl -sS 'https://addons.mozilla.org/api/v5/addons/addon/duckduckgo-for-firefox/' | jq -r '.current_version.version, .last_updated'
# Chrome: the update check Chrome itself makes
curl -sS 'https://clients2.google.com/service/update2/crx?response=updatecheck&acceptformat=crx3&prodversion=140.0&x=id%3Dbkdgflcldnnnapblkhphbgpggdiikppg%26uc' | grep -o 'version="[^"]*"'
# Edge: needs prodversion and a starting version, or it returns HTTP 500
curl -sS 'https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=updatecheck&prodversion=140.0.0.0&x=id%3Dcaoacbimdbbljakfhgikoodekdnlcgpk%26v%3D0.0.0.0%26uc' | grep -o 'version="[^"]*"'
# Opera: version on the public listing page
curl -sS 'https://addons.opera.com/en/extensions/details/duckduckgo-for-opera-2/' | grep -o 'Version</dt>[^<]*<dd[^>]*>[^<]*'
```

Edge reports `<version>.0` (e.g. `2026.12.4.0`); compare numerically. Report a table of
store, live version and whether it matches the release. What these can't tell apart:
"still in review" and "rejected" both just show the old version; for that the user
checks the store dashboard or email. Chrome can also show the old version for a while
under a staged rollout.

Each store's state comes from its `Send to store: <Store>` subtask and the live version:

| State | When |
| --- | --- |
| `⏸️ Not submitted` | store subtask open |
| `🕓 In review` | store subtask complete, store still serves an older version |
| `✅ Live` | store serves the release version |

AMO's `last_updated` gives Firefox's live time. For the other stores the live time is
when a check first saw the new version; write it as "seen live by" that check.

### Store status table

The release task description carries this table straight after the `Release URL` line:

```html
<strong>Store status</strong> (last checked 2026-12-04 16:13 UTC)
<table><tr><td><strong>Store</strong></td><td><strong>Status</strong></td><td><strong>Submitted</strong></td><td><strong>Live</strong></td><td><strong>Store serves</strong></td></tr>
<tr><td>Firefox</td><td>✅ Live</td><td>2026-12-04</td><td>2026-12-04 11:26 UTC</td><td>2026.12.4</td></tr>
<tr><td>Chrome</td><td>⏸️ Not submitted</td><td>—</td><td>—</td><td>2026.11.12</td></tr>
...Edge, Opera...
</table>
```

(Asana tables take only `<table>`, `<tr>` and `<td>`; bold the header cells.)

Every time **Store status** runs:
1. Work out each store's state as above.
2. Re-read the description (`html_notes`) and rewrite only the table and its
   "last checked" time. Send everything else back unchanged (`<a data-asana-gid="..."/>`
   for links and mentions), then read `notes` back and check nothing else moved. If the
   table is missing (a task made before this step existed), insert it after `Release URL`.
3. If any store's state changed since the table was last written, post one comment
   to the release task: `🤖 <strong>Store status update:</strong>` and a sentence per
   changed store (e.g. "Chrome is live with 2026.12.4, seen live by 2026-12-06 09:10 UTC"),
   plus a short line on the rest. No comment when nothing changed.

## S6 - Wrap-up

Offer each; do only what the user confirms:

- Complete the `Release`, `Pre Release`, `Assign DRIs` and `Notify relevant parties`
  subtasks that are done. `Notify relevant parties` asks whether any change risks site
  breakage the breakage owners should hear about; use the testing brief to answer.
- `Post release notes`: draft the post (title like `Extension release <version>`,
  included changes, special notes, test instructions) for the user to post where the
  subtask says.
- `Monitoring for breakage and uninstalls` stays open for the monitoring period. Remind the user.
- Included PR tasks still in the Release section are picked up again by the next
  release. List the incomplete ones and ask whether to complete them or move them out.
- Run **Store status**. Offer to complete the release task only when every store
  serves the release version; otherwise list which stores are still behind (Chrome can
  take days, Edge up to 7 business days) and leave it open.

Finish with: version, GitHub release link, Asana task link, stores submitted, what's still open.

---

# Channel: apple-embedded

The embedded build (`npm run release-embedded`, which makes the main zip plus a
temporary `cpm-skip-blank-frames` variant for iOS) is copied into
`duckduckgo/apple-browsers` together with `shared/data/bundled/site-buckets.json`.
There's no GitHub release and no store; the Apple PR is the hand-off.

## A0 - Orient

1. Read the embedded manifest version on `origin/main` and the last commit that changed
   it: `git log -3 --format='%h %ad %s' --date=short origin/main -- browsers/embedded/manifest.json`.
2. Open PRs that would release it:
   - an autoconsent update (`update-autoconsent` branch, opened by automation, body has
     `<!-- apple_task_gid: ... -->`). **That PR is already an embedded release**: if it
     bumps the embedded manifest, merging it runs the flow and attaches the build to
     the existing Apple autoconsent PR and task. Don't cut a separate one; go to A2 with it.
   - a stores release PR (`release/<version>`). Merging it also releases embedded; ask
     whether waiting for it is enough.
3. Incomplete `Apple Embedded Extension Release` tasks in project `312629933896096`.

Pick up at A1, A2 or A3 accordingly.

## A1 - Prepare the bump PR

1. Show the changes since the last embedded bump that reach the embedded build:
   `git log --oneline <last-bump-sha>..origin/main -- shared browsers/embedded scripts/build-tools package.json package-lock.json`.
2. Propose the version (`YYYY.M.D`, above the current one). ⏸ Confirm.
3. On a new branch from `origin/main`: `node scripts/bumpVersion.js <version> embedded`. Only the embedded manifest
   changes; standalone bumps like `Bump embedded extension to <version> for ...` haven't
   refreshed the bundled config. Commit, push, and ⏸ ask before opening the PR. Title
   e.g. `Release embedded extension <version>`, using the repo PR template and saying
   why (e.g. which fix or dependency the Apple apps need).

## A2 - Merge

Check CI on the PR. ⏸ The user merges (squash). No special commit message is needed:
any change to `browsers/embedded/manifest.json` on `main` runs `release-embedded.yml`.

## A3 - Workflow, Apple PR and Asana

1. Watch `release-embedded.yml`. It builds, pushes to `update-embedded-extension` on
   `apple-browsers` (or `update-autoconsent` for autoconsent releases), finds or opens
   the Apple PR `Update embedded extension to <version>`, marks it ready, and removes
   `DO NOT MERGE`. If the build output is unchanged it commits nothing and stops.
   The `Update Asana` step logs the result: either a new
   `Apple Embedded Extension Release <version>` task (Extension releases section) or a
   comment on the autoconsent Apple task. Read the Apple PR URL from the run log.
2. Find the Asana task (`search_tasks`, `text: "Apple Embedded Extension Release <version>"`)
   and report its link and the Apple PR link.
3. If the workflow failed, report the failing step. It can be re-run with
   `gh api -X POST .../actions/workflows/release-embedded.yml/dispatches -f ref=main`
   (standalone flow; pass `inputs[apple_task_gid]` / `inputs[apple_projects]` only to
   redo an autoconsent release, using the values in that PR's body).

## A4 - Testing context and hand-off

- Builds: the zip committed on the Apple PR, or locally `npm run release-embedded`
  (output in `build/embedded/release/`). Testing happens in macOS/iOS builds made from
  the Apple PR branch.
- Write the testing brief (see **Testing brief**) for the range since the previous
  embedded bump, keeping what reaches the embedded build. Embedded NTP, autoconsent / CPM,
  native messaging and site-buckets changes matter most here. ⏸ Offer to post it as a
  comment on the Apple Asana task.
- The Apple PR is reviewed and merged by the Apple apps team. ⏸ Ask whether to complete
  the Apple release task now, or leave it open until the Apple PR merges.

---

# Channel: chromium-embedded

The `chromium-embedded` build (`npm run release-chromium-embedded`, unpacked, no zip)
is committed to the orphan branch `build/chromium-embedded/release`. Each commit there
says `chromium-embedded <version>` with the `Source commit:` it was built from. The DDG
Chromium fork pins commits on that branch as a third_party submodule and rolls them in;
that roll happens in the fork, outside this repo. There's no Asana automation. The work
is usually tracked in the Chromium team's own project, so ask the user for the task link
if they want it updated.

## C0 - Orient

1. What's live:
   `gh api 'repos/duckduckgo/duckduckgo-privacy-extension/commits?sha=build/chromium-embedded/release&per_page=3' --jq '.[] | .sha[0:7] + "  " + (.commit.message | gsub("\n+"; " | "))'`.
   Take the newest `Source commit` as the last published source.
2. Manifest version on `origin/main` and recent edits:
   `git log -5 --format='%h %ad %s' --date=short origin/main -- browsers/chromium-embedded/manifest.json`.
   Any change to that manifest republishes, not only version bumps (e.g. a permission
   change). So the branch can already hold newer code under the same version; check the
   `Source commit` rather than assuming.
3. Open PRs touching `browsers/chromium-embedded/manifest.json` (bump PRs are titled
   `(Chromium-embedded) Version bump to <version>`).

## C1 - Test build (optional, before bumping)

`release-chromium-embedded.yml` has a **test** channel that builds any ref and appends
to `build/chromium-embedded/test`, which the fork can point at for a trial roll:

```bash
gh api -X POST repos/duckduckgo/duckduckgo-privacy-extension/actions/workflows/release-chromium-embedded.yml/dispatches -f ref=<branch-or-main> -f 'inputs[channel]=test'
```

⏸ Ask before starting it, since it pushes to a shared branch. The release channel only
accepts `main`. Locally: `npm run release-chromium-embedded` → `build/chromium-embedded/release`.

## C2 - Prepare the bump PR

1. Show what the fork would get: `git log --oneline <last-source-commit>..origin/main -- shared browsers/chromium-embedded scripts/build-tools package.json package-lock.json`.
   If empty, there's nothing to release.
2. Propose the version (today, `YYYY.M.D`). ⏸ Confirm.
3. On a branch from `origin/main`: `node scripts/bumpVersion.js <version> chromium-embedded`.
   Commit, push, and ⏸ ask before opening the PR
   `(Chromium-embedded) Version bump to <version>`, with a line on what the roll contains.

## C3 - Merge and publish

1. ⏸ The user merges. Any change to the manifest on `main` runs
   `release-chromium-embedded.yml` (runs queue rather than race).
2. Watch the run, then confirm a new `chromium-embedded <version>` commit on
   `build/chromium-embedded/release` with `Source commit` equal to the merge commit. If
   the run says the build output is unchanged, nothing was published; tell the user.
3. To republish a version without bumping (e.g. after a failed run):
   `gh api -X POST .../actions/workflows/release-chromium-embedded.yml/dispatches -f ref=main -f 'inputs[channel]=release'`.

## C4 - Testing context and hand-off

- Write the testing brief (see **Testing brief**) for `<last-source-commit>..<merge commit>`,
  keeping what reaches chromium-embedded: NTP, settings, `(Chromium-embedded)` commits
  and shared code. Drop store-only and Apple-only changes.
- Give the user the release-branch commit SHA to roll in the fork. ⏸ Offer to post the
  brief and SHA to their Asana task (merge with existing notes or add as a comment).

---

# Testing brief

Used by every channel. Build it from:

1. **Commits** in the channel's range (`git log --format='%h %s' <from>..<to>`, plus the
   GitHub release body on the stores channel). Classify each:
   - reaches this channel's build (shared code, this channel's `browsers/<dir>`, build scripts)
   - other channels only: `(Chromium-embedded)` / `Embedded` titles, or diffs only under
     another channel's `browsers/<dir>`. List these as "not in this build"
   - dependency bumps: for DDG packages (`@duckduckgo/privacy-dashboard`,
     `@duckduckgo/content-scope-scripts`, `@duckduckgo/autoconsent`, ...) show the version
     range from `git diff <from>..<to> -- package.json` and point at that package's release
     notes. Dev-only bumps (lint, test, build tooling) need no manual testing.
   - manifest changes: `git diff <from>..<to> -- browsers/<dir>/manifest.json` for new
     permissions or host permissions.
2. **Linked tasks**: the "Included In This Release" list (stores) or the Asana / PR links
   in commit bodies. Fetch each task's notes and recent comments for testing steps the
   PR author wrote.
3. **Config**: `extension-config.json` changes come from the remote privacy config,
   which ships independently. Call them out only if a feature changes state for the first time.

Present: high-risk areas first (what to test and how), then lower-risk changes, then
"no manual testing needed", then "not in this build".
