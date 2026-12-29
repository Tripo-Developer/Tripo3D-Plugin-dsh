# Changelog

## 0.3.0

- Extension-less live reference-image backdrop parity: extend `resolveInputImageForJob` and `isSafeRelativeInputImage` to sniff magic bytes on extension-less workspace images and symlink-safely stage `$DSH_HOME/attachments/v1/objects/<2hex>/<64hex>` chat image attachments into `tripo-out/.inputs/` so live `0%–99%` generation progress cards and the right-sidebar studio display reference thumbnails immediately for pasted chat images.

- DSH runtime boundary & asset format parity: sniff magic bytes during bundled `tripo-cli` artifact downloads so WebP renders are saved as `preview.webp` (eliminating `IMAGE_TYPE_MISMATCH` in DSH `read_image`), sniff extension-less DSH chat image/GLB attachments (`$DSH_HOME/attachments/v1/objects/...`) across input detection and multipart uploads, redirect `.tripo/context.json` into `$TRIPO_HOME/context.json` (keeping user Git repositories clean), suppress desktop `osascript`/`notify-send` popups inside DSH sandboxes, and support `.fbx`, `.obj`, and `.stl` task outputs (including `--for game-mobile`, `--for game-pc`, and `--for print`) across workspace bridging, studio auto-open, and `tripo_task` downloads.
- Host sandbox & cold-session lifecycle hardening: verify `tripo-out` and bridged subdirectories step-by-step against symlinks and 36-char `task_id` collisions before any Host `mkdir`/`copyFile` in `-o <subdir>` bridging, replace continuous `2000ms` idle session polling with turn-transition and `visibilitychange` bounded sync (serving cached snapshots on unloaded cold DSH sessions without waking `resolveAgent`), expire `openedPreview` after a `15s` live window and guard historical collapsed card expansions from hijacking the 3D studio, merge normalized task receipts onto `tripo task get --download`, deduplicate right-sidebar version refreshes against active background `ctx.jobs` pollers, skip redundant `scutil`/`reg.exe` system-proxy probes in `cli-shim.js` subprocesses, and align `saveHostTripoApiKey` with the active CLI profile.

- Single native confirmation & streamlined starter workflows: update `tripo:compose`, the `Tripo 3D Creator` persona, bundled skills, and all 6 starter workflow draft prompts so clear creation requests invoke the native `tripo` tool directly (letting its parallel `whoami` + `--dry-run` preflight and single native DSH approval card—or Full access direct mode—replace redundant prose pre-questions and extra tool turns).
- Background `ctx.jobs` & Full access parity for right-sidebar studio operations: wire right-sidebar retexturing, rigging, and motion retargeting (`tripoTexture.submit`) plus legacy quote submissions into detached `startSubmittedTaskJob` watching and `Full access` direct execution so closing the right sidebar never interrupts background completion or GLB auto-download.
- Rendered `preview.png` thumbnails & zero-credit `tripo view` studio inspection: surface `preview.png` (`previewPath`) thumbnails on task cards and large-mesh (`> 2 MB`) loading backdrops, and allow `tripo` with `["view", "<workspace-file.glb|fbx|obj|stl>"]` to open any existing workspace 3D mesh directly inside the right-sidebar `Tripo 3D` studio at zero credits.

- Non-blocking generation & real-time progress streaming: load `@deepseek-ai/dsh-tool-jobs` inside the `Tripo 3D Creator` preset (`cordis.patch.yml`) so preset sessions never fall back to foreground turn blocking, register the adaptive `tripo:compose` system-prompt section guiding DSH sessions to invoke the native `tripo` tool (defaulting general props, game assets, and web models to fast editable `tripo-p2` topology while reserving dense H-series meshes for high-detail sculpts), return `{ status: "started", jobId }` immediately so chat turns never block, auto-open the right-sidebar `Tripo 3D` studio (even when previously collapsed) as soon as a background job starts, and stream `1s` live percentage progress, stage transitions (`starting` / `uploading` / `queued` / `running` / `downloading`), and image-to-3d reference backdrops to both the chat card and studio viewport (transitioning the chat card in place to the finished asset view upon completion).
- Parallel preflight & Full access direct execution: execute `whoami` account checks and offline `--dry-run` planning concurrently via `Promise.all` to cut pre-approval latency in half, and run paid operations immediately without modal blocking when the user explicitly sets the DSH conversation preset to Full access (`permissionPresets` `danger-full-access` + `approval: "never"`), surfacing cumulative 100-credit spend milestones on the card.
- Byte-level large-model loading progress & single-file task recovery: emit `(loadedBytes, totalBytes)` progress callbacks during chunked `readWorkspaceModel` reads so meshes over `2 MB` render a live `MB / MB (%)` progress bar in the 3D studio, and coalesce per-task recovery snapshots in place on disk without multiplying timestamped receipt files.

- Trans-Pacific polling livelock, pending-grant lifecycle & read-only `TRIPO_HOME` sandbox fix: replace fixed `3000ms` `setInterval` status polling during device-code sign-in with post-settlement `setTimeout` scheduling (preventing `>3s` international TLS handshakes from self-aborting mid-flight), apply validated `AccountStatus` mutations directly on `saveKey`/`setProxy`/`signOut`, unlink obsolete `pending-login.json` records when an API key is bound manually, and probe writability when `TRIPO_HOME` is inherited from the host environment so `workspace-write` sandboxes fall back cleanly to an isolated writable `TRIPO_HOME` instead of failing on `history.jsonl`.
- Precision user-mistake & cross-region key diagnostics: detect when a valid China-mainland (`cn`) `tsk_` key is pasted under International (`ov`) or vice versa (`ERR_KEY_CROSS_REGION`), separate malformed keys (such as accidentally pasting a `sk-` LLM key), revoked keys (`ERR_KEY_INVALID`), and network/proxy timeouts (`ERR_KEY_NETWORK` with automatic proxy-form reveal) into distinct bilingual callout banners.
- Strict manual proxy validation & closed-port guidance: reject `socks5://` and portless loopback/bare inputs with actionable HTTP/mixed-port guidance, guard against partial `****` password clobbering, and probe manual loopback proxy ports immediately on save so unauthenticated users are warned right away if their local proxy port is not listening.

- Full-flow E2E hardening & honest tri-state account/proxy UX: eliminate the 7-15s retry/SIGTERM UI freeze on unreachable status probes (`<= 5s` fast fail with structured `networkUnreachable` vs `authInvalid` classification), preserve stored regional account state (`maskedKey`, `region`, and dropdown sync) across page reloads when offline instead of misreporting `Not connected`, and add proactive regional site & proxy guidance (`developers.tripo3d.com` vs `developers.tripo3d.ai`).
- Manual HTTP(S) proxy configuration & Host-to-sandbox proxy propagation: add one-click local HTTP(S) proxy override (`tripoAccount.setProxy`, for browser-only SwitchyOmega, PAC-only, or pure TUN setups), propagate Host-resolved proxy env into sandboxed `runTripo()` / `ctx.shellEnv`, fall back to direct routing on China-mainland (`cn`) endpoints when an auto-detected system proxy fails, and add a real-time Chinese/English UI language toggle across Plugin Settings, Asset Library, and Right-Sidebar Studio.

- Overseas (`ov`) browser sign-in & OS system-proxy alignment: auto-detect Windows WinINET Registry (`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`) and macOS `scutil --proxy` settings (with loopback TCP liveness checks so closed local proxy clients never poison direct China-mainland requests) across both Host account RPCs (`tripoAccount` / `tripo_sign_in`) and `cli-shim.js` subprocesses.
- Cross-region device-login isolation & 1-click browser launch: cancel prior pending device-code watchers when switching between `cn` and `ov`, validate regional verification hosts (`developers.tripo3d.com` vs `developers.tripo3d.ai`), open the selected site's verification URL directly on sign-in click, redeem parked `pending-login.json` grants during status checks, block sandbox-trapped `tripo login` inside `DSH_SHELL=1`, and auto-refresh Plugin Settings and Right-Sidebar account badges on window focus and tool completion.

- Long-job & Windows cross-platform hardening: pass `onExpiry: 'none'` with a fused 30-minute `AbortSignal` on long `ctx.jobs` pipelines so DSH's 10-minute `maxTimeoutMs` clamp cannot prematurely terminate multi-step 3D jobs; normalize Windows drive-letter casing, 8.3 short paths, and drive-root (`D:\`) workspaces in symlink-safe GLB resolution; inject `TRIPO_DSH_HOST_CONFIG` when unprivileged Windows denies `symlinkSync` (`EPERM`) so named `--profile` lookups work without Developer Mode; and retry transient Windows Defender `EPERM`/`EACCES` locks on atomic JSON renames.

- Windows PowerShell & Electron Desktop compatibility: replace inline `node -e` relay quoting in `runTripo()` with `cli-shim.js --dsh-argv-b64 <base64url>` and prepend PowerShell's `&` call operator (plus `''` single-quote escaping and `ELECTRON_RUN_AS_NODE=1`) so spaced executable paths like `DeepSeek Harness.exe` and prompts with quotes run cleanly under Windows PowerShell 5.1 and `pwsh`.
- Diagnostic preservation: surface secret-redacted `stderr` tails in `extractCliError()` whenever a CLI or shell subprocess exits non-zero without structured JSON on `stdout`.

- Marketplace zero-dependency packaging: bundle `tripo-cli` (`0.11.6`) and `@deepseek-ai/schemastery` into `plugin/dist/`, remove `dependencies` from `plugin/package.json`, add bilingual `docs/detail.{zh,en}.md` (`meta.detail`), and disclose regional Tripo cloud data handling plus VAST/Tripo credit billing in `meta.description`.
- Native thin-CLI architecture & sandbox hardening: ship `cli-shim.js` (`TRIPO_HOME` temporary directory isolation), `tripo_sign_in` host-side browser device login, unified `tripo` passthrough with `ctx.jobs` background streaming (`250ms` live progress), public `ctx.provide('tripo')` service + `cordisInspect` for Creator Mode, and `danger-full-access` confirmation fallback.
- One-stop Plugin Settings & Studio onboarding: add browser sign-in, `0600` local API key hosting, live credit balance and official top-up links (`developers.tripo3d.com` / `developers.tripo3d.ai`) in Plugin Settings and the right-sidebar `Tripo 3D` header, plus 4 starter workflow cards and a 0-credit rigged 3D sample.
- Engine context & multi-format 3D viewer: preview `GLB`, `FBX`, `OBJ` and `STL` files in the lazy `client.viewer.js` chunk with Textured / Clay / Wireframe modes, sync `H3.5` (`v3.5-20261108`), smart retopology `v3.0` (`smart_uv=true`), and `<= 100,000`-face rigging preflight guidance, and auto-detect Unity, Unreal, Godot, Three.js, Blender and 3D-printing workspace markers.

## 0.2.3

- The asset page asks DSH to read the six newest conversations, or the chosen
  source conversation, again when their saved asset index is missing, so results
  from conversations saved before 0.2.1 appear.
- Asset cards show the prompt, or the operation and a short task ID, with the
  source conversation and date; the full task ID is the tooltip. A prompt from
  `tripo_estimate` or `tripo_batch_estimate` now stays with the task that
  downloads its model.
- A card whose files are no longer in the conversation workspace says so instead
  of showing an empty preview.
- The right workspace records a download with `/tripo ready` only after DSH has
  checked its files, and only when the asset index lacks those paths or labels.
  The conversation no longer shows these records.
- The asset page has more spacing and cards with a fixed preview ratio and
  truncated text. The source picker shows how many models each conversation
  holds and leaves out conversations whose asset index has none.
- Buttons, dropdowns, checkboxes, the reference image chooser, and the
  fullscreen approval use DSH's own components, so they follow its light and dark
  themes. Clicking outside the fullscreen approval now dismisses it, as Escape
  already did.

## 0.2.2

- The `tripo_next_step` action card has a header with the step and its status,
  padded content, and a left-aligned expand toggle.
- The skill asks for a one- or two-sentence card brief with the list price,
  without internal terms.

## 0.2.1

- Drop retired models: generation and texture `tripo-v2.5` (`v2.5-20250123`),
  segmentation `v1.0-20250506` (segment is `v2.0-20260430` only) and image models
  `chat_image_1` / `chat_image_1.5`; tripo-cli 0.11.5 rejects them. Rig `rig-v2.5`
  (`v2.5-20260210`) and mesh completion `v1.0-20250506` are unchanged.
- The native estimate and batch estimate tools accept H3.5 (`tripo-v3.5`,
  `v3.5-20261108`) next to `tripo-v3.1` and `tripo-p2`; P2 stays the default.
  Quoting H3.5 needs tripo-cli 0.11.6, which adds the model and its list price.
- The right sidebar works as a Tripo studio: generate from a prompt or from
  one to four images, then texture, rig, animate, decimate, segment, or export
  the selected model. Downloads keep `preview.png` and a non-GLB export path.
  Panel submissions notify the model and, when the host exposes session
  commands, are also recorded with `/tripo`. Finished downloads fold into a
  `tripoAssets` session projection that the asset page reads.
- The preview switches between textured, clay and normal display, studio or flat
  lighting, a light background and auto-rotate, and saves the current view as a
  snapshot beside the model with `/tripo snapshot`.
- Drop or paste images into the generate form. Right-click an image or an image
  file to generate a model from it, or a GLB/FBX from a Tripo task to open it in
  the studio.
- `/tripo` records show as cards in the conversation. Running tasks appear above
  the input box and as a badge in the session list.
- After a result, the model can offer one paid next step as a `tripo_next_step`
  action card. A click prices the step and asks for the usual native approval
  before anything is submitted.
- `engines.dsh` is `>=0.2.2-rc.5 <0.4.0`, tested on 0.3.0-rc.1. The Tripo preset includes the present tool.

## 0.2.0

- Add a Tripo 3D workspace in the right sidebar. Estimate a retexture, rig, or
  motion preset for the selected model and review its source, account, and cost
  in the native DSH confirmation card. The card also works in fullscreen.
- Compare the original and retextured GLBs from the same viewpoint, inspect the
  rig's joints, and play or pause an animation. Reopen the original conversation
  after a restart to find the same model versions and play the saved motion.
- Add the Tripo asset library, a Tripo 3D Creator preset, and native tools for
  task lookup, individual and batch quotes, submissions, and session recovery.
  An optional read-only account connector is available on hosts with MCP account support.
- Require DSH `>=0.2.2-rc.5`. Ship the built workspace client in the npm package.
  Use `tripo-dsh-v0.2.0` for this scoped release. The historical `v0.2.0` tag
  identifies the earlier unscoped `tripo-dsh` package.

## 0.1.0

- First release of `@vastai/tripo-dsh`. Version numbering restarts at 0.1.0 for the
  scoped package; its content continues `tripo-dsh` 0.2.0. Existing profiles can
  migrate by removing `tripo-dsh` and installing the scoped package. The two skill
  names and the `tripo-3d` bundle row ID are unchanged.
- Releases are published by GitHub Actions through npm Trusted Publishing, so every
  version carries provenance. The `0.0.0` placeholder that npm needs before a trusted
  publisher can be bound is the only version published by hand.

## 0.2.0 (legacy tripo-dsh)

- Plugin card: `locale/en.json` and `locale/zh.json` give DSH the title and
  description, and `icon.svg` the icon; DSH previously showed the package name and
  no icon. Chinese is allowed only in `plugin/locale/zh.json`.
- `engines.dsh` is `>=0.1.2-rc.1`, tested on DSH 0.1.2-rc.1 and 0.2.2-rc.3; DSH
  refuses to install the plugin on a release outside the range. The validator checks
  the icon, both locale files and `engines.dsh`.
- README: desktop install (**Plugins → Add plugin**), first-time setup, and releases
  only through the tag workflow so each version carries provenance.

- Correct AR source/final output fields, independent LOD inputs, imported-mesh examples,
  unsupported-parameter confirmation and segment-version guidance.

- Require the latest `tripo-cli`: compare `tripo --version` with
  `npm view tripo-cli version`; when missing or older, install `tripo-cli@latest`
  with the user's consent. No automatic registry change or older CLI execution.
- Analytics disclosure: `tripo-cli` 0.11.0 and later also collect China-site (`cn`)
  calls by default; earlier versions collect `ov` calls only. Events carry the Tripo
  account id only when lookup succeeds, and `TRIPO_ANALYTICS_ENABLED=0` turns analytics
  and account lookup off. The rig reference names each CLI version's default rig model.
- Select H3.1/P1.0/P2.0 explicitly by intended use. P2 is now GA, costs more
  credits than H/P1 and is the P-series default; P1 is used only when the user
  names it or picks it as the lower cost option. Show fees or
  `not estimated`; plans do not enforce server authorization and `--yes` is not
  proof of user consent.
- Sync banana/banana_pro/banana2, image lifecycle dates, rig v3 and compatible
  presets, texture fast/v3.5, and retopology v3 smart_uv versus separate paid UV.
- `bake_animation` is deprecated; the skill no longer suggests passing it.
- PBR is opt-in: every generation command carries `-p pbr=false` and chained texture
  steps `texture:pbr=false` (CLI 0.8.0/0.8.1 presets other than `print` turn PBR on);
  `pbr=true` only when the user explicitly asks for PBR.
- Adding PBR to a model that is already generated re-textures its task instead of
  generating again, so only the texture step is billed. Only `tripo make` takes
  `--dry-run`, so this goes through `tripo make <task_id> --then texture:pbr=true`,
  planned with `--dry-run` first. `tripo model texture` is used only to re-supply
  the reference image as `texture_prompt`; that call has no dry run and the plan
  says so.
- The API has no default model: a generation request without `model` returns
  `1004 model is required`. The skill no longer says it falls back to H.
- Download URLs are signed and expire after about 2 hours, not five minutes;
  re-run `tripo task get <id> --download` for a fresh link.
- Keep the DSH SkillProvider/ESM bundle shape, English skill catalog descriptions,
  per-command DeepSeek attribution and one shared package for cn and ov regions.
- Update repository/package README and semantic regressions.
- Sync CLI 0.8.0 output contracts: exit 7 with a `task_id` means the task succeeded
  and is billed but its download failed (`tripo task get <task_id> --download`, never
  re-run `tripo make`); `task watch --json` prints one final JSON line with progress
  on stderr; headless process commands no longer fall back to `@last`.
- Sync the rest of the published CLI 0.8.0: dry-run `generation_credits_estimate`
  prices only the generation step (`null` for P1, legacy models and imports; chain
  steps are never estimated); `batch run` stops a job that may have left a paid task
  as `needs_attention` and never resubmits it; `--for ar-web` generates P2 at 20k
  faces and delivers the GLB plus a USDZ with no decimate step; `--for anim` sends no
  rig `spec`; P2 has no `quad` surcharge.
- README: DeepSeek attribution is recorded for `ov` calls (CLI 0.8.0 recognizes
  `deepseek` / `deepseek_plugin`).
- Sync CLI 0.8.1 inputs and steps: a local `.gltf` uploads or imports only when it is
  self-contained; `rig-check` takes GLB/FBX/OBJ/STL up to 150 MB; rig aliases
  `rig-v3.0`/`rig-v2.5`/`rig-v1.0`; segment's v2.0-only options and smartsegment's
  default `seg_type`; `image-to-image` takes several positional references, written
  `image[1]`, `image[2]` in the prompt; `image-to-model` from an image task always
  passes `--model`.
- Exit codes: exit 6 with a `timeout` error means the task is still running and is
  billed if it succeeds, so resume it with `tripo task watch <id> --download` instead
  of a redo; after exit 7 check `tripo balance` (`frozen`) before re-running.
- Recipes fixed: the rig example runs `rig-check` and `rig` in one `tripo make --then`
  chain; decimate v1.0 takes up to 2 000 000 tri / 150 000 quad; convert's complex
  tier names its options.
- Prices are the official list prices (developers.tripo3d.com/zh/pricing and
  developers.tripo3d.ai/pricing, the same in both regions, checked 2026-10-30): the
  `quad` +5 add-on applies to v3.1 only, and GPT image `quality` high and above costs
  more.
- Corrected against the official API docs: `export_uv` is not limited to the P series;
  a Unity Humanoid skeleton is `--spec unity` (v3.0 rig), while `--spec mixamo` gives
  Mixamo bone names; the undocumented `-p t_pose=true` / `-p sketch_to_render=true`
  shortcuts are removed in favor of `-p template=t_pose`.
- Rigging passes the model explicitly by body type, `model=rig-v3.0` for bipeds and
  `model=rig-v2.5` (the official animal rig) for animals (the rig row and the chain
  examples; `--for anim` always rigs with v3.0, so an animal's chain uses `--then`): the
  official API default is still `v1.0-20240301`, which rigs bipeds only, and the CLI's
  v3.0 fallback is no longer relied on.
