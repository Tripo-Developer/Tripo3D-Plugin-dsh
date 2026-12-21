# Changelog

## Unreleased

- Support both the flat CLI 0.11.6 output and `tripo.result/v1` in the native tools
  and skills. Existing 0.11.6 installations can continue after an update is offered.
- Retain accepted task IDs after local failures and close action cards for
  unconfirmed submissions to prevent duplicate paid requests.
- Use the downloaded PNG, JPEG or WebP render, including older files saved as
  `preview.png` with WebP content.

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
