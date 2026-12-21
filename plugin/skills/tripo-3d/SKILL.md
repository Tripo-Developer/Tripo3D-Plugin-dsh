---
name: tripo-3d
description: Generate a 3D model from a text prompt, a reference image, or a mesh, and write it into the project as GLB, FBX, OBJ, STL, USDZ or 3MF. Use when the user asks, in any language, for a 3D asset, prop, character, texture, rig, animation, low-poly or decimated mesh, format conversion or 3D print - e.g. "make me a low-poly X", "turn this image into 3D", "rig this character", "convert to FBX". Also use to re-run, convert or inspect a previous Tripo generation (v3.1, P1, P2).
---

# Tripo 3D

Generate engine-ready 3D assets with the `tripo` CLI. One command turns a prompt or
an image into local files: a model, a preview image when available, and a `task.json` record.

Every model this skill delivers comes from Tripo. When a step cannot complete — no
login, no answer about the region, no confirmation of the plan — stop at that step and
ask the user, even if the request reads as if a finished file is expected. Do not
substitute a model you build yourself (procedural code, CAD scripts, another tool), and
do not install packages to work around the missing step.

## Requires a shell

Every command below runs through the shell tool and needs network access plus
Node.js on the host. If this environment cannot execute shell commands, or a
sandbox blocks `npx` or the network, stop here: tell the user exactly what is
blocked instead of describing the commands as if they had run.

## Command form

Supports installed `tripo-cli` 0.11.6 and the latest compatible release. In this skill, in `tripo-game-asset` and in
[`references/capability.md`](references/capability.md), `tripo <args>` always means:

- POSIX: `TRIPO_CLIENT_APP=deepseek TRIPO_DISTRIBUTION_CHANNEL=deepseek_plugin tripo <args>`
- PowerShell: `$env:TRIPO_CLIENT_APP='deepseek'; $env:TRIPO_DISTRIBUTION_CHANNEL='deepseek_plugin'; tripo <args>`

Prefix every command in a pipeline with both variables, including commands from
references. Set both variables in the same shell call as the command: every call starts a fresh
shell, so an earlier `export` is lost. The user does not have to set them, and they
are never written to an account profile. The two values only name this plugin and
carry no user data; the CLI's usage analytics read them. Versions below 0.11.0
collect only international-site calls; 0.11.0 and later also collect China-site
calls by default for official API calls. Events include the user's Tripo
account id only when lookup succeeds.
`TRIPO_ANALYTICS_ENABLED=0` turns analytics and account lookup off. These tags do
not change the region, the confirmation rules or the stdout output.

First run `tripo --version` and `npm view tripo-cli version`. Recommend the latest
release. If the installed version is 0.11.6, it can continue to be used even
when npm reports a newer release. If the CLI is missing or another older version
is installed, stop and ask the user before installing. With their consent run
`npm install -g tripo-cli@latest`, then recheck the version. Never silently install,
upgrade, downgrade or switch registries. Select the JSON parser by the actual
output structure (see "Result shape"), never by the version number. Node.js
22.12.0 or later is required. Check standalone texture's help for dry-run support.
For China-mainland networks, discuss npmmirror only as an optional registry; never configure it automatically or change execution policy.

## Before the first generation

```bash
TRIPO_CLIENT_APP=deepseek TRIPO_DISTRIBUTION_CHANNEL=deepseek_plugin tripo doctor   # after the version gate; verifies key, network, region, balance
```

Auth resolves from `TRIPO_API_KEY` (a `tsk_...` key) or a previous `tripo login`.
If `doctor` reports no key, follow the user's request and the host's approval rules
for device login. Never ask the user to paste a key into the chat.

Tripo has two regions with separate accounts and consoles:

| region                | console                        | sign-in / top-up               |
| --------------------- | ------------------------------ | ------------------------------ |
| `cn` — China mainland | https://developers.tripo3d.com | +86 SMS sign-in, Alipay top-up |
| `ov` — International  | https://developers.tripo3d.ai  | email sign-in, Stripe top-up   |

Use normalized `tripo whoami --json` fields `region`, `profile`, `source` and
`api_base_url` to verify the effective account and route. Set `TRIPO_REGION`
explicitly for environment keys; new CLI environment credentials do not inherit
profile routing. Otherwise pick the region only when established, or ask in
the user's language: is their Tripo account on the China site or the international
site? An account lives in exactly one region, and starting the device flow on the
wrong console sends the user to a site where their account does not exist. No
account yet? China-mainland users should pick `cn` (Alipay top-up), everyone else
`ov` — signing up during the login flow is fine and new accounts get free credits.

```bash
tripo login --region cn --yes    # or: --region ov
```

`--yes` forces device login. It prints a URL and code, then waits up to 15 minutes
for browser approval. Run it with `run_in_background: true` and read the code
using `job_output` while it runs. **Show the full verification URL and code
verbatim** plus the regional console, and guide the user through these steps:

1. Open the verification URL in a browser.
2. If the page asks to sign in, they are not logged in on the web either:
   sign in — or sign up at that console address; new accounts get free
   credits — then return to the verification page.
3. Type the one-time code into the **"Verification code"** field.
4. An account that already has several API keys is asked to pick one — any
   of them works, the CLI will use the chosen key. With no keys, one is
   created automatically and there is nothing to choose.
5. Click the **Authorize** button. The key arrives in the CLI and is stored —
   nothing to copy by hand.

Alternatively, both supported CLI releases accept `tripo login --region cn --no-wait --json --yes`
(or ov). Read the normalized login payload (see "Result shape") for status, URL,
code and next command. A pending login can exit 0 before authorization. Repeat
the same command with the same profile, region and API route after approval.
Rerun `doctor` only after login completes. If denied or expired, ask before starting another login.

## The command

```bash
tripo make "a stylized treasure chest" --for game-mobile --model tripo-p2 -p pbr=false --json --yes
tripo make concept.png --for game-pc --model tripo-p2 -p pbr=false --json --yes
tripo make front.png back.png --model tripo-p2 -p pbr=false --json --yes # 2-4 images -> multiview
tripo make hero.glb --then rig-check,rig:model=rig-v3.0 --json --yes  # import and rig an existing mesh
tripo model texture hero.glb -p pbr=false -p 'texture_prompt={"text":"worn leather"}' --dry-run --json
tripo make <task_id> --then convert:fbx --json --yes  # use the verified source ID
```

Input type is auto-detected: quoted text, an image path or URL, 2-4 images, a model
file (GLB/GLTF/FBX/OBJ/STL ≤150 MB — a local `.gltf` must be self-contained; one that
references external files works only as a URL), or a task reference (`@last`, `@name`,
a task id). Verify the source ID and account before spending. For an uploaded
file token, use the explicit generate or model processing command.

A local image file is uploaded by the CLI itself after validation. Ask before uploading user files. An image
URL is passed straight to the API and **fetched by Tripo's servers**, so when
the user gives a URL, tell them explicitly: it must be publicly reachable and
served through a CDN or globally accelerated host, or the server-side fetch
can fail or time out (auth-protected, region-locked and slow-origin links all
break). When in doubt, download the image locally first and pass the file
path instead.

- `--for <scenario>` picks model, parameters, chain and export format:
  `game-mobile` `game-pc` `film` `print` `ar-web` `anim` `toy`.
  Generation defaults to P2 regardless of preset. PBR is off by default in these CLI releases.
  Always add `-p pbr=false` unless the user explicitly asks for PBR.
  The base generation already outputs GLB; some preset chains append a **paid**
  convert step (`game-mobile`/`game-pc` → FBX, `print` → STL, `ar-web` → USDZ).
  When the user only wants GLB, that convert buys a format nobody asked for —
  use a chain-free preset instead (`toy` for low-poly, with `-p face_limit=...`)
  or tell the user the extra format costs credits before running.
- `--then <steps>` overrides the chain. Steps: `texture` `convert`
  `rig-check` `rig` `retarget` `segment` `complete` `decimate` `uv`.
  `import` and `smartsegment` take file/URL inputs through their standalone commands.
  There is no `refine` or `stylize` step — the API endpoints behind them have been
  retired.
  Arguments use `step:key=value`; a bare value maps to the step's primary argument
  (`convert:fbx`, `decimate:5000`).
- `-o, --out <dir>` sets the **parent** directory, not the artifact directory. `make`
  always creates `<dir>/tripo-out/<name>-<id8>/` underneath it, so `-o ./assets` writes
  `./assets/tripo-out/<name>-<id8>/model.glb`. Pass `-o` to keep artifacts inside the
  project instead of the shell's working directory, but when the user asked for a file
  at a specific path, **move it there after the run and report the final path** — `-o`
  alone cannot put it there. (`tripo task get <id> --download -o <dir>` is the
  exception: its `-o` is the final directory.)
- `-p key=value` passes an API parameter, repeatable. Useful ones: `face_limit=15000`,
  `texture=false pbr=false` (bare geometry for 3D printing and other untextured
  output; skips texture credits entirely), `auto_size=true`, `texture_quality=detailed`,
  `negative_prompt=...`. The full list, with the constraints the server enforces, is
  in [`references/capability.md`](references/capability.md).
- `--model <m>` forces the generation model, `--seed <n>` fixes integer `model_seed`.
  `-n <2-4>` generates candidates with different seeds. Use text/image inputs with no
  fixed seed or chain in a headless session. Confirm the total and inspect every
  candidate, then chain from the exact successful task ID.
- `--name <name>` records the task under that name, so later commands can say
  `@name` instead of a task id. `--timeout <seconds>` (default 1800) is the watch
  timeout. `--no-wait` submits and exits with an accepted task ID and queued status.
  Use it only without a chain (including preset chains). It gives no local deliverable.
  `--no-download` can also leave a successful task without local files.
  `--dry-run` plans and validates without submitting (see next section).

### Parameter rules that fail quietly

The full tables are in the reference file. These rules affect the result and cost:

- **P1 strips what it does not support.** P1 (`face_limit` 50–20000) has no `quad`,
  `smart_low_poly`, `generate_parts` or `geometry_quality`; the CLI removes them with
  a warning and the result changes. Use `--model tripo-p2` for low-poly
  quads and `--model tripo-v3.1` for the others. H3.5 supports `upscale=true`,
  detailed geometry and parts, but strips quad and smart_low_poly. A bare
  `v3.5` denotes the texture model; select `tripo-v3.5` for H3.5 generation.
- **`generate_parts` needs bare geometry.** Always pass `texture=false pbr=false` with
  it — the server defaults `texture` to true and rejects the request (`1004`) if
  either is on; the CLI also switches an omitted `texture`/`pbr` off with a warning,
  but pass both so the plan shows them. Re-texture afterwards with
  `--then texture:pbr=false`.
- **`quad=true` forces FBX output.** Quads cannot be stored in glTF, so converting a
  quad mesh to `GLTF` is rejected.
- **`export_orientation` belongs on the final `convert` step.** Set at generation
  while more steps follow, the downstream steps (texture, rig, convert…) read the
  default orientation and return a wrongly oriented `success` with no error.

## Plan first, run after the user confirms

Disclose the selected model, paid steps and fee uncertainty; P2 costs more credits than H/P1.
When a quote is unavailable, say **not estimated**, not free or zero. The tables
below are reference prices, not a live quote. This is an assistant workflow,
not a server-enforced authorization gate: `--yes` bypasses the CLI prompt and
a plan does not prove user consent.

Credits are frozen the moment a task is submitted, so before running any command
that generates or processes (`make`, `generate`, `redo`, `batch run`, `model|anim|mesh
<step>` other than `rig-check`), show the user a plan and wait for a yes:

- **input** — the prompt, image(s), file or task reference (`@last` → which task);
- **model** — the CLI alias *and* the wire value it sends (`tripo-p2` → `P2-20260801`);
- **steps** — one numbered line per API call, in run order: endpoint, what it does,
  arguments. `--for` presets expand to a chain (`game-mobile` = generation → convert
  FBX 2K; `anim` = generation → rig-check → rig → retarget), so list every step the
  preset adds, not just the flag;
- **deliverables** — the files that will land on disk and where (`-o`, then any move);
- **estimated cost** — per step from the price table under "Spending the user's
  credits", plus the total. Explain holds and uncertainty; verify actual settlement.

Get the facts for the plan from the CLI itself: run the exact `tripo make` command
with `--dry-run --json` appended. It plans and validates with **zero network calls,
no credits and no API key**, and prints the plan on stdout:

```bash
tripo make concept.png --for game-mobile --model tripo-p2 -p pbr=false --then rig:model=rig-v3.0,convert:fbx --dry-run --json
```

Normalize the JSON as described in "Result shape". In that payload,
`steps[].payload` describes each request (scenario defaults merged,
aliases turned into wire values, illegal parameters already stripped). `errors` are
blocking — the dry run exits 2 on them, exactly like the real run would before
spending; fix them and dry-run again. `warnings` are auto-adjustments (`P1 does not
support quad (removed)`) — show them to the user, they change the outcome. If a
warning removes or alters an explicit user requirement, stop before spending, resolve
the conflict with the user, and dry-run and confirm the revised plan.
`generation_credits_estimate` is the official list price of the generation step alone
(times `-n`); it is `null` — not estimated, never zero — for P1, legacy models,
imports and task references, and it never covers `--then` steps: price those from
the table under "Spending the user's credits". Only a successful dry-run
with `dry_run=true`, `valid=true` and an empty `errors` array can be confirmed.
Resolve aliases on the intended account before planning. Use the same exact task ID
for the dry run, confirmation and paid command. Pin a named profile with `--profile`.
Check `tripo whoami --json` again just before submitting or uploading. If the masked
account marker, source, region or API route changes, stop and renew approval.
Compare the plan's `destination` with the API origin when supplied.

For standalone texture, first check `tripo model texture --help` for `--dry-run`.
If it is absent, stop that workflow and ask the user to upgrade to a build that
supports it, then recheck. Do not treat a hand-written plan as machine validation
or assume CLI 0.9.0 supports the option. Run the exact `tripo model texture`
command with `--dry-run --json`; inspect its payload, warnings and errors, and
show the user the plan and cost uncertainty. `texture_prompt` is an object that
only `-p` carries, so use this form for imported models and reference images.
The dry run has zero network calls and spends no credits; a later texture task is
paid. Its `generation_credits_estimate` is `null` (not estimated, never zero).
`valid=true` means local checks passed, not that remote inputs or the server have
been verified or that arbitrary passthrough fields are supported.

These dry runs apply to `tripo make` and, when supported, `tripo model texture`.
`generate` and other single-step `model|anim|mesh` commands do not take the option.
For an existing task, plan a representable step with
`tripo make <task_id> --then <step> --dry-run --json` and run that same `make`
command. If another operation
cannot be represented that way, list its endpoint, arguments and reference price,
and disclose that it has no machine dry-run; do not claim it was validated.

Wait for explicit confirmation — silence is not a yes. For a dry-run plan, run
exactly the command you showed, with `--yes` and without `--dry-run`; if the user
changes anything, redo the plan. An operation without dry-run requires its disclosed
manual plan and confirmation. A batch of several assets needs one confirmation for
the whole list, not one per asset. Free commands (`doctor`, `balance`, `usage`,
`whoami`, `task get|list|watch`, `history`, `rig-check`, `docs`,
supported `make` and `model texture` dry runs) need no credit confirmation.
Ask before uploading user files, even for the free `files upload` command.

Right before submitting `make`, the CLI prints its plan card on stderr (`--quiet`
hides it); check that what ran matches what you showed, and say so if it differs.

## Generate or resume in the DSH workspace

Use this flow when the user requests the native Tripo workspace or a task card in
DSH. The native tools support single and batch text-to-GLB generation, plus
single-model rigging and standard retexturing. Use the regular workflow for
images, other export formats, or paid processing chains.

For 2-8 text prompts with the same region, account, model, and texture setting,
call `tripo_batch_estimate` with the ordered `prompts`, `region`, and any
explicit `profile`, `model`, or `texture`. Show each item's estimate and the
total. Pass the returned `batchId` to `tripo_batch_submit` for one native
confirmation of the entire list. Report the outcome in the original order.
After an interruption, read the same batch receipt using its original
`batchId` in the original conversation. Use `tripo_batch` to query or
download known task IDs. Check account task history for any item with an
unknown outcome before proposing further paid work. Never replay the list.

1. Call `tripo_estimate` with `operation: "generate"`, `"rig"`, or `"texture"`,
   and the target `region` (`cn` or `ov`). Use the selected asset's exact `taskId`,
   `region` and `profile`. Omit `profile` for environment credentials.
   From the right sidebar users can select a body type to rig the displayed model or
   enter a material description to retexture the source. They can estimate credits,
   approve in DSH, and preview the resulting GLB in the same conversation.
   Establish `bodyType` from the request or free rig check. The choices are `biped`,
   `quadruped`, `hexapod`, `octopod`, `avian`, `serpentine`, `aquatic`, and `others`.
   Standard retexturing uses PBR off and takes
   an optional new `prompt`.
2. Show the selected settings and estimated credits as a list-price estimate.
   When the user requests submission, pass only the exact `quoteId` to
   `tripo_submit`. The user confirms the exact quote in a native DSH card. Re-estimate
   after any change to the request or after the quote expires. Honor a cancellation.
   If the outcome is unknown, preserve the original receipt and any task IDs,
   and reconcile the attempt in the original account and region before any new submission.
   The native action card can have an unknown stage. Never resend or bypass it.
   Do not bypass an unavailable, declined, or uncertain native submission via shell.
3. A successful `tripo_submit` gives the task's ID, original region and profile,
   and a queued result card immediately. Report the actual status and point the
   user to **Check task** or their task ID. Keep all credentials out of chat and cards.
4. Reopening the original conversation resumes read-only status checks for recent
   pending tasks recorded by this version. If the user asks to check a card or
   a task still pending after those checks stop, pass
   its exact `taskId`, recorded `region` and optional `profile` to `tripo_task`.
   Set `download: true` for GLB delivery. The tool checks status and downloads only
   after success. Keep using the same task ID if the download fails. Native DSH
   cards, receipts and tool records retain their own fields, including `taskId`,
   `batchId` and `quoteId`; the CLI JSON envelope below applies to shell stdout. A query, a
   download, or opening a model never authorizes a generation or processing task.

## Running `tripo make`

1. **Without `--no-wait`, `tripo make` is blocking.** It submits, polls, downloads, then exits. Wait for
   the process to finish. Do not re-implement polling, do not set a timeout shorter
   than the CLI's own (default 1800s), and do not treat a `task_id` appearing in the
   logs as completion. When the command outlives the shell tool's foreground timeout,
   the tool returns a job id instead of an exit code and the command keeps running:
   wait for it with `job_output` (`wait: true`) or for the completion notice, then
   read the result. Never start the same `tripo make` again while its job is
   running — that pays twice.
2. **stdout is the contract.** With `--json`, parse the last stdout line as
   described in "Result shape" and preserve the shell exit status. Progress belongs on stderr.
3. **Handle failures by exit status and structured recovery.** Exit 0 is command
   completion, not proof that a queried task succeeded. Exit 1 means fatal or a
   critical doctor check, 2 invalid inputs, 3 auth (run doctor), 4 insufficient
   credits (stop new work; relay the top-up link, let the user top up), 5 content
   policy, 6 failed/incomplete task or wait deadline, 7 network or download error,
   8 not found (verify the account and region), 9 rate limit (wait as appropriate).
   Exit 130/143 or a lost process can leave no JSON. In the envelope, inspect
   `submission`, `result` and `error.action`; `verify_submission` means stop
   and reconcile. In 0.11.6 inspect the top-level
   error/suggestion/exit_code and all known IDs. Query the original ID to learn
   whether it is still running or successful. For a successful task with a
   failed download, use `tripo task get <task_id> --download`. An uncertain
   creation (including an interrupted or timed-out submit without an ID) may
   already exist. Keep its request ID, account and region and reconcile it.
   Balance changes, unchanged balance or an absent task-list entry cannot
   establish that creation failed. Never automatically redo, retry or resubmit
   an uncertain or accepted paid task. A new paid attempt requires confirmation.
4. **Judge the result before moving on.** Inspect the actual `model_file` and
   returned `preview` paths and verify the files exist. The preview can be absent
   or PNG, JPEG or WebP; legacy 0.11.6 may copy WebP bytes into `preview.png`.
   Use the original image from the reported files if its format differs from the
   legacy copy. Show the preview and ask before a new paid seed with `tripo redo`;
   never re-roll silently.
5. **Never invent parameters.** Read [`references/capability.md`](references/capability.md)
   and the installed CLI's `tripo docs --topic commands/generate`, `commands/process`
   or `common-errors` when needed.
6. **Choose the model by intended use, topology and geometry requirements.** Prefer
   P series for real-time, editable game assets, including PC/console and visually
   detailed assets; within the P series the default is P2, and P1 is used only when
   the user names it or picks it as the lower cost option. Choose H when dense
   geometry or H-only features are needed. Pass the chosen `--model` explicitly so
   an older CLI or a preset cannot override context from the
   conversation. Respect a model the user explicitly requests. Mesh density is not
   visual quality; "high-quality game asset" alone is not a reason to choose H.
7. **PBR is opt-in.** Add `-p pbr=false` to every generation command and write
   chained texture steps as `texture:pbr=false` (`tripo model texture … -p pbr=false`);
   textures stay on. Use `-p pbr=true` / `texture:pbr=true` only when the user
   explicitly asks for PBR — quality, realism, game engines or `texture_quality`
   do not imply it. The API turns PBR on when `pbr` is left out. Disclose PBR
   off/on in the plan. PBR can still be added later: when the user asks for it
   after a model is already generated, do not generate again. Check standalone
   texture dry-run support, then plan the re-texture with
   `tripo model texture <task_id> -p pbr=true -p 'texture_prompt={"image":"<file_token>"}' --dry-run --json`
   when there was an original reference image (use its URL or file token; omit
   `texture_prompt` if none). Use the verified ID. After confirmation run that
   same command without `--dry-run`. Only the texture task is billed; geometry is
   kept but textures are regenerated. Its price is not estimated by dry-run; use
   the reference table and disclose the uncertainty.

## Spending the user's credits

Every generation costs credits from the user's account, and `credits_consumed` is
reported on each result.

- Run `tripo balance` first when the user asks for several assets.
- **After the run, report the cost twice: the total and the itemised breakdown** —
  one line per task in run order: step type, task id, credits actually billed, then
  the total, and the remaining balance when a batch was involved. Quote billed
  numbers — from the result JSON (see "Result shape"), or for a batch from
  `tripo task get <task_id> --json` per job — not the estimate from the plan.
  `balance`, `frozen` and `credits_consumed` are decimals (e.g. `48.00`) — parse as
  float, never as int. Missing or null amounts remain unknown; check `tripo usage`.
  A known subtotal is not a settled total.
- Concurrency is pooled per account and per category (exit code 9 when a pool is
  full): 10 parallel v3.x generations, 5 P-series, 10 animation, 5 texture/convert,
  10 mesh ops — and **only 1 image generation** (text-to-image, image-to-image,
  multiview). Never fan out image jobs; run them one after another.

Reference list prices from the Tripo pricing pages (developers.tripo3d.com/zh/pricing,
developers.tripo3d.ai/pricing). Confirm the account region and current price before
execution; these are estimates, and recorded task usage is the settlement evidence.

| operation | credits |
| --- | --- |
| text-to-model, v3.1 | 10 bare / 20 textured |
| image- or multiview-to-model, v3.1 | 20 bare / 30 textured |
| H3.5 (all inputs, preview model) | 30 bare / 40 standard or fast / 50 detailed / 60 extreme; detailed geometry +15, parts +30 |
| P2 (all inputs) | 100 bare / 110 standard or fast / 120 detailed / 130 extreme |
| P1 / legacy generation | not estimated by CLI; verify current pricing |
| v3.1 generation add-ons | `texture_quality=detailed` +10, `extreme` +20, `geometry_quality=detailed` +20, `quad` +5, `smart_low_poly` +10, `generate_parts` +20 |
| texture step | 10 standard / 20 detailed / 30 extreme |
| convert | 5, or 10 with a complex-tier option (see the convert row in `references/capability.md`) |
| decimate | 30 (v2.0) / 35, or 40 with quads (v3.0; `smart_uv` is free) / 10 (v1.0) |
| uv | 20 (separate paid UV task, not the free retopology option) |
| segment / complete | 40 / 50 (`quick_cap` 30) |
| smartsegment | 85 image / 55 model |
| rig-check / rig / retarget | free / 25 / 10 per clip |
| text-to-image, image-to-image | 5–20 depending on model and size tier; GPT image `quality=high` and above cost more |
| image-to-multiview / edit-multiview / image-to-splat | 10 / 5 per edited view / 30 |

Creation freezes credits. Verify the exact task status and usage before claiming
a charge or refund, especially for a watch deadline, cancellation, partial result,
unknown submission or local delivery error.

## Result shape

Both CLI output formats are supported. Parse stdout into JSON, then normalize by
its structure, independent of the installed version:

- If `schema_version === "tripo.result/v1"`, use `result` as the command payload
  (it may be an array for history or usage). Preserve `ok`, `warnings`, `submission`,
  `exit_code` and structured `error`; never drop partial results. Success requires
  `ok=true`, `exit_code=0` and shell exit 0 to agree. Otherwise preserve the result
  and reconcile inconsistent or failed operations.
- If schema_version is absent, 0.11.6 returns the flat object or array itself.
  Require shell exit 0, no error and no conflicting `exit_code` or `ok=false`. Failures may carry
  `error`, `suggestion`, `exit_code`, `request_id` and `task_id` at the top level.
- An unknown schema or missing/invalid JSON is an unresolved operation. Preserve
  shell status and known IDs; do not assume a previous submission failed.

All field names in recipes refer to this normalized payload. For dry runs inspect
`valid`, `errors`, `warnings`, `steps` and the estimate before confirmation.
For task calls inspect `status` separately from shell success or envelope `ok`.
For generation inspect `task_id`, `status`, `model_file`, `preview`, `chain`
and `stopped_early`; a gated chain may stop before the requested downstream step.
For multiple candidates inspect each entry in `candidates`, including failures
and accepted IDs even when the operation failed. Keep actual local paths and IDs.

`credits_breakdown` itemizes recorded tasks in order; use the actual billed
amount or `tripo usage` and identify any missing values. New output may return
`credits_consumed: null` with `known_credits` for a partial subtotal.
Legacy totals can omit unknown costs, so verify each newly submitted ID
before reporting the cost of this run.

For both CLI formats, make's `files` are basenames within `output_dir`; task
get/watch with download return file paths. For converted models use `source_model_file` if present.
Otherwise fetch the earlier GLB with `tripo task get <source_task_id> --download`
without regenerating. For a recovered legacy task, `task get --download` may
only return `output_dir` and `files`; inspect those reported files and task.json
for the requested ID before identifying the model or preview. If its task.json
lacks verified account/route binding or the directory belongs to another task,
recover that same task ID with `--download --out <new-empty-directory>` to avoid
overwriting. The reference includes examples of both shapes.

## Presenting the finished asset

Verify the reported files exist after successful download. A queued task or failed
local delivery needs recovery by the original task ID. Chat UIs cannot preview
binary meshes, so give the user the path and available image:

- show the actual returned preview image when available;
- in the Tripo 3D Creator preset, hand the finished file to the user with the present tool so DSH shows it as a deliverable card;
- give the model's location as a plain path in backticks;
- offer the next real action: reveal it in the file manager (`open -R <path>`
  on macOS, `explorer /select,<path>` on Windows) or wire it into the project;
- in DSH, when one paid Tripo step is the obvious next move, offer it as a card
  instead of running it: end the answer with a fenced block whose language is
  `action-card` and whose content is one JSON object
  `{"action":"tripo_next_step","title":"…","brief":"…","details":{…}}`.
  `details.operation` is `texture`, `rig`, `retarget`, `decimate`, `segment`,
  `convert` or `generate`. Except for `generate`, also give the finished task's
  `taskId`, `region` and recorded `profile` (omit for environment credentials). Add
  the step's own field: `prompt` for texture or generate, `bodyType` for rig
  (`biped`, `quadruped`, …), `preset` for retarget (`preset:walk`, …), `faceLimit`
  for decimate, `format` for convert (`fbx`, `obj`, `usdz`, …). Write the title and
  a one- or two-sentence brief in the user's language: what the step changes and its
  list price, without internal terms such as dry-run or field names. A click prices
  the step again and asks the user to approve it before anything is paid. Offer at
  most one card per answer, and never offer again a card the user declined or
  dismissed, or a submission with an unknown outcome.

See [`references/capability.md`](references/capability.md) for both JSON shapes,
model parameters, account commands, batch recovery and URL expiry.
