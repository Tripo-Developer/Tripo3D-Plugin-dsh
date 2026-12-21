# Tripo capability reference

Loaded on demand from the `tripo-3d` skill. Mirrors the official API docs so the agent
never has to leave the shell. Everything here is passed with `-p key=value`
(generation) or `step:key=value` (`--then`). Commands use the short `tripo <args>` form:
expand it exactly as the skill's "Command form" section says, attribution variables
included.

## Models & Versions

Keywords: model versions · H series (`tripo-v3.x`) · P series (`tripo-p1`, `tripo-p2`)
· CLI alias → API `model` value · GA / Legacy · quad.

| `--model` (CLI alias) | wire value sent as `model` | status | use for | limits |
| --- | --- | --- | --- | --- |
| `tripo-v3.1` | `v3.1-20260211` | GA | H series: dense geometry, or H-only generation features | full parameter set |
| `tripo-v3.5` | `v3.5-20261108` | preview | H3.5: very dense geometry, low-resolution image input | up to 2M triangles, 5M with detailed geometry (server limits); supports `upscale`, detailed geometry and parts; strips `quad` and `smart_low_poly` |
| `tripo-p1` | `P1-20260311` | GA | P series alternative, only when the user names it or picks it as the lower cost option | `face_limit` 50–20000; no `quad`, `smart_low_poly`, `generate_parts`, `geometry_quality` (the CLI strips them with a warning) |
| `tripo-p2` | `P2-20260801` | GA | P series default: preferred for real-time, editable game assets; triangle or native quad topology | `face_limit` 48–50000 tri / 48–25000 quad; supports `quad`, not `smart_low_poly`, `generate_parts`, `geometry_quality` (stripped with a warning). Costs more credits than H/P1 |
| `tripo-v3.0` | `v3.0-20250812` | Legacy | only when the user asks | `tripo-v2.5` (`v2.5-20250123`) is retired and rejected |

Both supported CLI releases accept `H3.1`, `H3.5`, `P1.0`, `P2.0`, mapped to
the same dated wire values. Bare `v3.5` is a texture alias, not an H3.5 generation ID.

**Alias vs wire value.** `tripo-*`, `p1`, `p2`, `v3.1`… are CLI-side aliases: the CLI
always puts the dated wire value in the request's `model` field (`--model tripo-p2` →
`"model": "P2-20260801"`), and `task.json` records the value actually used. The v3
server whitelist accepts wire values only — an alias sent straight to the API returns
`1004 invalid model` with the allowed list. When the user quotes a model from the
website, map it through this table; the Models & Versions page lists the marketing
names, the P Series endpoint pages list the wire values. `tripo-turbo` and
`tripo-v2.0` appear in older docs but the server rejects them.

**Selection policy.** Consider P2 first for games, real-time scenes, editable assets
and controlled topology, including requests such as "a robot for a game". A face
budget is a compatibility constraint, not a visual-quality ranking or a reason to
force P1. Choose H for explicitly dense/high-poly source geometry, a budget beyond
P2's window, or `smart_low_poly`, `generate_parts` or `geometry_quality`. Within the
P series the default is P2; choose P1 only when the user names it or picks it as the
lower cost option. Texture detail and PBR are independent choices available to both
H and P; PC/mobile platform names do not determine the model family.

**Installed CLI compatibility.** Always pass `--model` after making that decision
and verify `steps[].payload.model` in the normalized dry-run payload. The CLI
defaults to P2 regardless of prompt, preset or face budget. The raw 3D generation API has no default
model: a generation request without `model` returns `1004 model is required` with
the allowed list. CLI and MCP automatic routing selects and sends a model instead.

**P series through the same endpoints.** P1/P2 are not separate endpoints; only the
`model` value changes. For an exact call use
`tripo generate <endpoint> --model tripo-p1|tripo-p2` (see "2D steps before 3D"). The
official docs document them as a separate "P Series" tab on each generation page:

| endpoint | H series page | P series page |
| --- | --- | --- |
| `POST /v3/generation/text-to-model` | `…/docs/generation-text-to-model/standard` | <https://developers.tripo3d.ai/en/docs/generation-text-to-model/p> |
| `POST /v3/generation/image-to-model` | `…/docs/generation-image-to-model/standard` | <https://developers.tripo3d.ai/en/docs/generation-image-to-model/p> |
| `POST /v3/generation/multiview-to-model` | `…/docs/generation-multiview-to-model/standard` | <https://developers.tripo3d.ai/en/docs/generation-multiview-to-model/p> |

Reference pages (status and links only — parameter names come from this skill):
Models & Versions <https://developers.tripo3d.ai/en/docs/models-and-versions> · P
Series model detail <https://developers.tripo3d.ai/en/models/p1>.

## Generation parameters

| param | default | notes |
| --- | --- | --- |
| `face_limit` | adaptive | Integer face budget; H3.5 has server limits above; P1 50–20000; P2 48–50000 triangles / 48–25000 quad |
| `texture`, `pbr` | `true`, `false` (CLI) | raw API defaults to PBR on; this plugin sends `pbr=false` unless the user explicitly asks for PBR. `pbr=true` forces `texture=true`. `texture=false pbr=false` = bare geometry, no texture credits |
| `texture_quality` | `standard` | `standard` / `detailed` (HD) / `extreme` (8K) / `fast` (same price and size as standard, less detail). `fast` requires effective v3.5, including omitted or explicit v3.0 mapped to v3.5 by the server |
| `texture_version` | v3.5 | Independent of geometry: accepts `v3.5-20260815`, `v3.0-20250812` and their short names. The server runs explicit v3.0 as v3.5. The separate texture step uses `model` instead |
| `delight` | false when version is omitted/v3.0, true for explicit v3.5 | Effective v3.5: removes baked-in lighting. An explicit value takes precedence |
| `geometry_quality` | `standard` | `detailed` = Ultra geometry (+20 H3.1, +15 H3.5) |
| `quad` | `false` | quad mesh (+5 on v3.1, none on P2); forces FBX output. H3.5 and P1 remove it |
| `smart_low_poly` | `false` | hand-modelled-style low-poly topology (+10 H3.1); face_limit window 500–20000 tri / 500–10000 quad. H3.5 and P-series remove it |
| `generate_parts` | `false` | editable triangular parts (+20 H3.1, +30 H3.5). Needs `texture=false pbr=false`. Do not combine with `quad` or `smart_low_poly` |
| `upscale` | `false` | H3.5 only: upscale low-resolution input; other models remove it with a warning |
| `auto_size` | `false` | scale the model to real-world metres |
| `compress` | – | `geometry` = meshopt-compressed output. v3.x only |
| `model_seed`, `texture_seed`, `image_seed` | random | reproducibility; `task.json` records the seeds used. `--seed` sets `model_seed` |
| `negative_prompt` | – | text input only, ≤255 chars (prompt ≤1024) |
| `enable_image_autofix` | `false` | image input: repair a low-quality photo first |
| `texture_alignment` | `original_image` | image/multiview: `original_image` matches the picture, `geometry` matches the mesh |
| `orientation` | `default` | image/multiview: `align_image` faces the model like the input viewpoint |
| `export_uv` | `true` | `false` skips UV unwrap (faster, smaller file) |
| `export_orientation` | `+x` | forward axis `+x` `-x` `+y` `-y`. When a chain follows, set it only on the final `convert` step — see "Parameter rules that fail quietly" in the skill |

Multiview (2–4 images): a front view is mandatory and at least two views are needed.
Filenames containing `front`, `back`, `left` or `right` assign the views; otherwise
the order is front, left, back, right.

## Processing steps (`--then`)

Chainable steps consume verified successful input tasks of the appropriate type.
`retarget` needs a rig task and `complete` needs a segment task; `import` and
`smartsegment` take files/URLs/tokens via their own commands, so cannot appear in
`--then`. A bare value after `:` sets the primary argument. For legacy history,
verify the exact task ID and account before continuing.

| step | primary arg | arguments and constraints |
| --- | --- | --- |
| `texture` | `texture_quality` | `standard`/`detailed`/`extreme`/`fast`, `pbr` (send `false` unless the user explicitly asks for PBR), `texture_seed`, `texture_alignment`, `part_names`, `bake`, `compress`; `model` `v3.5-20260815` or `v3.0-20250812` (omitted or v3.0 runs as v3.5). `fast` works with effective v3.5. `delight` defaults to false for omitted/v3.0; true only for explicitly selected v3.5. Guidance `texture_prompt` may contain `{"text":"…"}` (optionally with `style_image`), `{"image":"<URL, file_token or local image path>"}` or `{"images":[front, left, back, right]}`, including named views with front plus another. Supply guidance for imported meshes and reuse the original reference when applicable. Only the `-p` form carries this object: `tripo model texture <input> -p pbr=false -p 'texture_prompt={"text":"worn leather"}' --dry-run --json`. Verify local model and reference image types before uploading |
| `convert` | `format` | `GLTF` `USDZ` `FBX` `OBJ` `STL` `3MF` (3MF = single-colour print). Mesh: `quad`, `force_symmetry` (quad only), `face_limit`, `flatten_bottom` + `flatten_bottom_threshold` (0.01). Texture: `texture_size` (4096), `texture_format` `JPEG`/`PNG`/`WEBP`/`BMP`/`TIFF`/`TARGA`/`HDR`/`DPX`/`OPEN_EXR`, `bake` (true), `pack_uv`, `export_vertex_colors` (OBJ/GLTF only). Export: `pivot_to_center_bottom`, `scale_factor`, `with_animation` (true), `animate_in_place`, `part_names`, `export_orientation`, `fbx_preset` `blender`/`3dsmax`/`mixamo`. `quad` with `GLTF` is rejected. A non-default `quad`, `face_limit`, `flatten_bottom`/`flatten_bottom_threshold`, `texture_size`, `texture_format`, `pivot_to_center_bottom` or `scale_factor` bills the complex tier (10 credits instead of 5); the other options do not |
| `import` | – | GLB/GLTF/FBX/OBJ/STL ≤150 MB; `make <file>` runs it implicitly. A local `.gltf` uploads only when self-contained (buffers and textures as `data:` URIs); one that references external files works only as a URL — otherwise pass a `.glb` |
| `rig-check` | – | free. GLB/FBX/OBJ/STL input (≤150 MB). Returns `riggable` and `rig_type`: `biped` `quadruped` `hexapod` `octopod` `avian` `serpentine` `aquatic`. Gate step — the chain continues from the same model |
| `rig` | `rig_type` | An explicitly selected rig model takes precedence; resolve incompatibilities before submission. Both supported CLIs default to `v2.5-20260210` for `quadruped` and `v3.0-20260909` otherwise. The built-in anim chain obtains its body type from rig-check and leaves the model unresolved until then. The raw API default is `v1.0-20240301` (biped only; available explicitly as `rig-v1.0`). `rig_type` defaults to `biped`; use rig-check's recommendation; `others` needs v3.0. `spec` is biped-only: `tripo` / `mixamo`; `actorcore` / `unity` / `unreal` / `vrm` require v3.0. `out_format` `glb` / `fbx`. Match presets to the returned rig model |
| `retarget` | `animation` | needs a successful `rig` task. One clip per `--then retarget:preset:walk`; for several clips use `tripo anim retarget <rig_task_id> --animation preset:idle preset:walk` (≤5 per task, billed per clip). `out_format` `glb`/`fbx`, `animate_in_place` (no root motion), `export_with_geometry`; `bake_animation` is deprecated |
| `segment` | `model` | `v2.0-20260430` (semantic, the only model; `v1.0-20250506` is retired and rejected) with `segmentation_granularity` `simple`/`balanced`/`detailed`, `split_by_connectivity`, `ref_image` (overrides the other two) |
| `complete` | – | needs a `segment` task. `completion_mode` `ai_completion` (default) / `quick_cap` (hole fill, cheaper); `part_names` |
| `decimate` | `face_limit` | `model` `v2.0` (default) / `v3.0` (newest retopology) / `v1.0` (basic). v2.0 and v3.0: `face_limit` optional (adaptive when omitted), 500–20000 tri / 500–10000 with `quad=true`; `bake=true` bakes textures onto the low-poly; `part_names`. `smart_uv=true` unwraps UVs in the same task at no extra cost (no atlas image) and works on **v3.0 only**: always specify `model=v3.0` in the confirmed plan (35 tri / 40 quad credits, versus 30 for v2.0); an explicit `v2.0`/`v1.0`/`default` is rejected before submitting (exit 2; the server would answer `1004`). `model=v1.0` accepts up to 2 000 000 faces but requires `face_limit` and has no `bake`/`part_names`. The budget is a target, not a ceiling |
| `uv` | – | re-unwraps the UVs and remaps the existing textures, rig and animation onto the new layout. `bake` (true; `false` = geometry + UVs only), `export_orientation` `+x`/`-x`/`+y`/`-y`, `compress=geometry`; `model` is `default` only. **Input ≤ 80 000 equivalent triangles** (a quad counts as two) — a bigger model is accepted, then fails and is refunded, so decimate first: `--then decimate:20000,uv`. Adds `uv_render.webp`, the flat UV atlas, which is not a preview (see "Result shape") |
| `smartsegment` | `granularity` | file/URL only, so in practice `tripo mesh smartsegment <file> --seg-type image\|model`. `seg_type=image` (photo → model → parts, 85 credits) or `seg_type=model` (GLB only, 55); without `--seg-type` the CLI picks `image` for an image file/URL and `model` otherwise; `granularity` `coarse`/`medium`/`fine`; `hint` |

Retarget presets for v2.5/v3.0 biped rigs: `preset:idle` `preset:walk`
`preset:run` `preset:dive` `preset:climb` `preset:jump` `preset:slash` `preset:shoot`
`preset:hurt` `preset:fall` `preset:turn`. Non-biped presets are body-specific:
`preset:quadruped:walk`, `preset:hexapod:walk`, `preset:octopod:walk`,
`preset:serpentine:march`, `preset:aquatic:march`; avian and others have no presets.
Do not send generic biped clips to creatures. The v1.0 rig is biped-only and uses
`preset:biped:<name>` (90+ clips); never mix its family with v2.5/v3.0.

Do not add a separate UV task for retopology's `smart_uv`: it already unwraps in
that task but returns no atlas image. Use the separately billed `uv` step only
when the user needs independent re-unwrapping or the UV layout preview.

## 2D steps before 3D (`tripo generate`)

```bash
tripo generate text-to-image "full-body front view of a ninja" -p template=t_pose --json --yes
tripo generate image-to-image sketch.png --prompt "clean concept art, neutral background" --json --yes
tripo generate image-to-model IMAGE_TASK_ID --model tripo-v3.1 -p pbr=false --json --yes  # use the exact successful image task ID
tripo generate image-to-multiview photo.png --json --yes   # 1 image -> front/left/back/right sheet
tripo generate edit-multiview MULTIVIEW_TASK_ID -p 'prompts=[{"view":"front","prompt":"add a sword"}]' --json --yes  # 1-4 {view,prompt} edits on that sheet
tripo generate image-to-splat photo.png --json --yes       # gaussian splat, not a mesh
# P series, same 3D endpoints, explicit model (the CLI sends the wire value):
tripo generate text-to-model "a low poly knight" --model tripo-p2 -p face_limit=8000 -p pbr=false --json --yes   # model=P2-20260801
tripo generate image-to-model photo.png --model tripo-p2 -p quad=true -p face_limit=12000 -p pbr=false --json --yes  # model=P2-20260801, FBX out
```

- Templates (`-p template=...`) are whitelisted per endpoint. text-to-image:
  `t_pose` (the pre-step for rigging), `character_completion`, `asset_extraction`,
  `variants`, `figure`. image-to-image: `t_pose`, `character_completion`,
  `3d_enhance` (clean a photo before image-to-model), `variants`, `figure`. The docs
  also list `head_extraction` and `print_clay`, but they are not on the server-side
  whitelist the CLI mirrors — expect a parameter error.
Replace the task ID placeholders only after verifying the source task succeeded
on the intended account. For every command group, preflight all local image
inputs before uploads and all model inputs in processing steps; keep positional
inputs and prompts bound to the confirmed request.

- Image models (`--model`): `seedream_v4`
  (text-to-image default; not accepted by image-to-image), `seedream_v5`,
  `banana`, `banana_pro`, `banana2`, `chat_image_2`,
  `chat_image_2.5_flare` (faster), `chat_image_2.5_sunburst` (keeps untouched regions
  of an edited image closer to the original) — the two 2.5 models cost the same.
  `chat_image_1` and `chat_image_1.5` are retired: never submit them. Explain alternatives such as
  `chat_image_2` or a 2.5 model and get confirmation; never silently switch paid models.
  GPT-image options: `-p quality=low|medium|high` (`chat_image_2`; the 2.5 models add
  `xhigh`, `max`; omitted = `low`; `high` and above cost extra and take longer; any
  other model rejects the field), `-p background=auto|opaque|transparent` (2.5 only;
  `transparent` needs `-p output_format=png`; other models ignore the field).
  `image-to-image` takes several references as positional inputs (local files, URLs,
  file tokens or task ids; the CLI uploads files and sends them as `inputs`):
  `tripo generate image-to-image hero.png outfit.png --prompt "the character from image[1] wearing the outfit from image[2]" --json --yes`
  (seedream ≤4, banana ≤10, GPT image ≤16), referenced in the prompt as `image[1]`, `image[2]`…
  Image-to-image accepts `--prompt`; text generation takes a positional prompt.
  `generate` has no machine dry-run; use matching `make --dry-run` for supported
  3D generation and disclose other operations as manually planned.
- `image-to-splat` returns a `.splat` file (30 credits, ~4 min): no texture, rig or
  convert downstream — use image-to-model when a mesh is needed.

## Result JSON example

Dry-run result excerpts for the same confirmed inputs. A valid legacy 0.11.6
plan is flat:

```json
{
  "dry_run": true,
  "valid": true,
  "model": "P2-20260801",
  "steps": [{"name":"text-to-model","endpoint":"/v3/generation/text-to-model","payload":{"prompt":"a chest","model":"P2-20260801","pbr":false}}],
  "warnings": [],
  "errors": [],
  "generation_credits_estimate": 110
}
```

The versioned CLI nests the same planning fields under `result` and can also
report a destination. Review its actual value before uploading:

```json
{
  "schema_version": "tripo.result/v1",
  "command": "make",
  "ok": true,
  "result": {
    "dry_run": true,
    "valid": true,
    "model": "P2-20260801",
    "steps": [{"name":"text-to-model","endpoint":"/v3/generation/text-to-model","payload":{"prompt":"a chest","model":"P2-20260801","pbr":false}}],
    "warnings": [],
    "errors": [],
    "generation_credits_estimate": 110,
    "destination": "https://openapi.tripo3d.ai"
  },
  "warnings": [],
  "exit_code": 0
}
```

Legacy 0.11.6 returns the last stdout line as a flat payload, for example
a chained `tripo make ... --json` result:

```json
{
  "task_id": "...",
  "type": "convert_model",
  "status": "success",
  "credits_consumed": 145,
  "credits_breakdown": [
    { "task_id": "<generation>", "type": "text_to_model", "credits_consumed": 110 },
    { "task_id": "<texture>", "type": "texture_model", "credits_consumed": 30 },
    { "task_id": "<convert>", "type": "convert_model", "credits_consumed": 5 }
  ],
  "output_dir": "tripo-out/knight-1a2b3c4d",
  "files": ["model.fbx", "rendered_image.webp", "preview.png"],
  "model_file": ".../model.fbx",
  "preview": ".../preview.png",
  "source_task_id": "<generation>",
  "chain": [
    { "task_id": "<texture>", "type": "texture_model", "credits_consumed": 30 },
    { "task_id": "<convert>", "type": "convert_model", "credits_consumed": 5 }
  ]
}
```

The versioned form wraps the command payload. A successful local delivery
may look like this (illustrative example):

```json
{
  "schema_version": "tripo.result/v1",
  "command": "make",
  "ok": true,
  "result": {
    "task_id": "<task_id>",
    "type": "text_to_model",
    "status": "success",
    "credits_consumed": 110,
    "output_dir": "tripo-out/knight-1a2b3c4d",
    "files": ["model.glb", "preview.webp"],
    "model_file": "tripo-out/knight-1a2b3c4d/model.glb",
    "preview": "tripo-out/knight-1a2b3c4d/preview.webp"
  },
  "warnings": [],
  "submission": "accepted",
  "exit_code": 0
}
```

For the versioned result read `result`; for the flat form read the whole JSON.
Do not drop shell exit status, `ok`, `submission`, `error`, warnings or any
partial results. Require `ok=true`, `exit_code=0` and actual shell exit 0 to
agree for versioned success; inconsistent output requires reconciliation.
For a dry-run approval also require `dry_run=true`, `valid=true` and an empty
`errors` array. A query can succeed while its task is failed or still queued.
An old `task get --download` may have only `output_dir` and `files`, so verify
the actual paths and task.json for the original task. Read a preview using
its actual image format. The old preview.png copy may contain WebP bytes.
Both CLI formats return basenames in make's `files` array (join them to the
reported `output_dir`). Task get/watch with download return file paths,
which may be absolute or relative to the shell working directory. Use them
directly, resolving relative paths against that directory. Do not join an
already qualified path to the output directory again.
If a manifest lacks verified account/route binding, its task ID differs or the
directory is otherwise occupied, recover the same ID into a new empty location:
`tripo task get <task_id> --download --out <new-empty-directory> --json`.

Example of a successful remote task with a local delivery failure in the
versioned format:

```json
{
  "schema_version": "tripo.result/v1",
  "command": "make",
  "ok": false,
  "result": {"task_id": "<task_id>", "status": "success", "stage": "download"},
  "warnings": [],
  "submission": "accepted",
  "error": {"code": "download_failed", "message": "download failed", "action": "download"},
  "exit_code": 7
}
```

Legacy errors can instead include `{"error":"download failed","task_id":"<task_id>","exit_code":7}`
at the top level. Query the known ID and retrieve its files with
`tripo task get <task_id> --download --json`. If a submit failed or was interrupted
before returning an ID, preserve request information and reconcile it first.
Never infer a rejection from an empty history or balance change. Unknown
`schema_version` values, `submission=unknown`, `error.action=verify_submission`
and unreadable results require reconciliation before authorizing new paid work.

## Other commands

| command                          | purpose                              |
| -------------------------------- | ------------------------------------ |
| `tripo task get <id> --download` | fetch or re-download an earlier task (`@last`/`@name` work; `--step` adds pipeline step details; `-o` here is the final directory) |
| `tripo task watch <id> --download` | block on the same task; exit 6 can mean a wait deadline or a failed task. Query by exact ID to distinguish; never regenerate automatically |
| `tripo task list [ids...]`       | batch query; no ids = recent local history refreshed from the server. `missed` lists ids not returned under this key/site. Legacy empty list can be `[]`; versioned payload has `tasks` and `missed` arrays |
| `tripo history --json`           | legacy flat array or versioned `result` array. Entries hold `task_id`, `type`, `name`, `status`, `output_dir` when known. Query older IDs on original account and route |
| `tripo balance` / `tripo usage`  | normalized payload `balance`, `frozen` (holds for running tasks) / recent per-task spend array; preserve unknown charges |
| `tripo whoami --json`            | inspect normalized `region`, `profile`, `source`, `api_base_url` plus masked key and balance for the actual credential and route |
| `tripo topup`                    | opens the billing page and polls until credits arrive — a human action, never run it for the user |
| `tripo redo <verified-task-id> [--seed N]` | new paid request, new seed when supported. Requires trusted current-account recorded request; legacy recovered ID alone is insufficient. Confirm before replay |
| `tripo files upload <path>`      | get a `file_token`: images PNG/JPEG/WebP/BMP/TIFF ≤20 MB, models GLB/GLTF/FBX/OBJ/STL ≤150 MB (`.gltf` only when self-contained) |
| `tripo batch run manifest.yaml`  | bulk jobs, resumable — manifest below |
| `tripo generate <endpoint> ...`  | one exact endpoint, no auto-chain: `text-to-model` `image-to-model` `multiview-to-model` `text-to-image` `image-to-image` `image-to-multiview` `edit-multiview` `image-to-splat` |
| `tripo model\|anim\|mesh <step>` | one processing step with explicit flags (`tripo model convert <task_id> --format FBX --fbx-preset mixamo`); input = argument > piped stdin JSON > `@last`, but `@last` only with a terminal on stdin — in a non-interactive shell pass the input explicitly, or it exits 2 and submits nothing; shared flags `--json --yes -o --no-wait --no-download --timeout --name -p` |
| `tripo config context key=value` | per-directory defaults in `.tripo/context.json`, e.g. `output_dir=./assets`; `tripo config list` shows the merged config |
| `--profile <name>` / `tripo use <name>` | several accounts: one-shot override on any command (`TRIPO_PROFILE` env works too) / switch the active profile. An unknown profile exits 3 with the fix in the message — do not retry blindly |
| `tripo docs --topic <topic>`     | full docs: `commands/make` `commands/generate` `commands/process` `commands/task` `commands/account` `commands/batch` `commands/view` `examples/<scenario>` `common-errors` |

`tripo view` opens a local browser viewer for humans. Read the reported preview
path for an image when available. For old and new downloads, query by the exact
task ID and use the actual output files; do not assume a fixed preview filename.
The newer CLI scopes history and batch state to the effective key, region and
API route. It does not inherit saved profile region/API overrides when using
`TRIPO_API_KEY`; set the intended `TRIPO_REGION` explicitly in both releases,
then verify with `tripo whoami --json`. A verified legacy task ID can restore
the history association, but its original payload is not automatically trusted.
Keep `$TRIPO_HOME/history.jsonl` and the newer scoped `history-v1` records.
`@last` and `@2` refer to successful recent tasks; `@last:any` may still be
unfinished. Check the exact ID, intended route and account before using any
reference. Legacy local history is shared across accounts, so never rely on
an alias alone after switching credentials. A task must exist under the
effective key and site before it can be reused.
`tripo ai` is the interactive wizard/LLM planner for humans in a terminal — use
`tripo make --for <scenario>`, which is deterministic and needs no LLM. `tripo mcp`
starts the CLI's own MCP server; it is not part of this plugin, do not configure it.

## Batch jobs

Batch manifest (`tripo batch run assets.yaml --concurrency 2 --retries 0 --json`):

```yaml
concurrency: 2
defaults: { model: tripo-p2, for: game-mobile, then: "convert:fbx", out: ./assets, params: { pbr: false } }
jobs:
  - input: "a bronze sword"
  - input: "a wooden shield"
    name: shield                       # becomes @shield and the resume key
  - input: cat.png
    for: print
    then: "convert:stl,flatten_bottom=true"
  - inputs: [hero-front.png, hero-back.png]
    name: hero
    params: { texture_quality: detailed, pbr: false }   # job params replace defaults.params
```

`batch run` prints no interactive plan card and takes no dry-run flag. Plan every
job with matching `tripo make --dry-run --json`, verify account, input,
model, route, uploads and processing costs, and obtain approval for the list.
Read the normalized `generation_credits_estimate`; null is unestimated.

Keep the original manifest path (including symbolic links), names, inputs,
account and both possible state files. Never run the old CLI against a v1 batch.
The legacy CLI 0.11.6 uses `assets.yaml.state.json`, with job names as keys.
Its state is not account-scoped; an interrupted or corrupt state can cause
unsafe replay or silent state reset. Use `--retries 0` for legacy paid batches.
If an existing manifest has pending, failed, unknown, corrupt or missing state,
do not rerun that manifest. Preserve the records and check every job's original
IDs and account usage. Only a separately verified and approved new job may be
submitted to replace an item that genuinely needs replacement. Preserve all
succeeded tasks; never discard records or use `--fresh` to bypass recovery.

The versioned CLI uses `assets.yaml.state.v1.json` with account/site/route and
request binding, pending attempts and accepted IDs. Its first run can mark
associated legacy state `needs_attention`. Keep both files, verify old IDs on
the original account, and use the exact IDs for status/download. If prior work
cannot be reconciled, stop. A separate replacement is a new paid request and
requires approval. `--fresh` is a full new run; the newer CLI refuses unresolved
submissions. Never use it as recovery for an uncertain or accepted task.

The normalized output contains `total`, `success`, `failed`, `needs_attention`,
`state_file` and `jobs` (newer summaries also include `not_started`). Inspect
each job's `status`, `tasks`, final `task_id`, `error`, and any submission
or recovery information. Legacy summaries can have `stopped` and `suggestion`;
newer errors can retain progress under `result`. Exit 4 stops new work for
insufficient credits; exit 6 indicates incomplete work. A signal may leave
no summary. Report actual usage per task, preserve all known successes,
and keep concurrency within the account pools (image jobs: 1).

## Download URLs and task statuses

Output URLs are signed, short-lived (often about five minutes), and can expire.
Query the original ID or use `tripo task get <id> --download` for fresh links.
Tasks can be queued, running, success, failed, cancelled, banned (content policy)
or expired. A queried task's status and actual usage determine recovery and cost.
Expired or policy-blocked work needs a new confirmed request before replacement.
