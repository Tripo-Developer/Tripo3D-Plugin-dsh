# Tripo 3D for DeepSeek Harness

Turn text prompts, single concept images or multi-view character sheets into production-ready 3D assets for game engines, web apps, AR and 3D printing—complete with PBR retexturing, smart retopology, auto-rigging, motion retargeting and interactive 3D preview inside the DeepSeek Harness workspace.

## Key Capabilities

- **Zero-Dependency Out-of-the-Box Runtime**: Ships a self-contained `tripo-cli` runtime and an on-demand lazy 3D viewer chunk. Works immediately inside DSH's default `workspace-write` sandbox without global CLI installs.
- **Full Generation & Post-Processing Pipeline**: Supports `P2` (editable topology default), `H3.5` (high-detail geometry and low-res input upscaling), `H3.1` and `P1` fast low-poly generation, plus standalone `v3.5` retexturing, `v3.0` smart retopology/decimation (`smart_uv=true`), `v2.0` part segmentation, auto-rigging (up to 100,000 faces) and animation retargeting.
- **Interactive Multi-Format 3D Studio**: Preview `GLB`, `FBX`, `OBJ` and `STL` files directly in the right-sidebar `Tripo 3D` panel or file tree with Textured / Clay / Wireframe modes, skeleton joint inspection, clip playback and `WASD` third-person play mode.
- **Workspace Engine Awareness & Creator Mode Service**: Automatically aligns polygon budgets, PBR maps and export formats with local Unity, Unreal, Godot, Three.js, Blender or 3D-printing projects, and exposes the public `ctx.tripo` Cordis service for Creator Mode composition.

## Quick Start in 3 Steps

1. **Connect Your Account**: Open the plugin's **Settings** section, choose your Tripo site (China Mainland or International), and sign in via one-click browser device authorization or save a `tsk_` API key locally on the host (`0600` permissions; raw keys never enter model prompts).
2. **Describe or Pick a Starter Scenario**: Click one of the starter scenario cards in the right-sidebar `Tripo 3D` panel, or describe your asset and reference images in chat.
3. **Single Approval & Non-Blocking Live Studio**: Paid requests run account verification and `--dry-run` validation in parallel and open a single native DSH confirmation prompt (or execute directly with 100-credit milestone notices when the session is set to Full access). Once started, chat stays unblocked while background `ctx.jobs` auto-open the right-sidebar `Tripo 3D` studio, stream live percentage progress, and load the finished 3D mesh and preview thumbnail automatically.

## Data Destination & Billing Disclosure

- **Data Destination**: Only the prompt, reference images or input mesh explicitly submitted for a Tripo task are transmitted to your selected regional Tripo cloud service. Unrelated workspace files are never uploaded.
- **Billing Subject & Official Top-Up**: Paid 3D generation and post-processing consume credits on your Tripo account, billed directly by VAST / Tripo according to official API pricing (not billed by DeepSeek). Manage API keys, inspect pricing or top up credits at:
  - [Tripo 3D Official Website](https://www.tripo3d.ai)
  - [Tripo China Mainland Developer Console & Top-Up](https://developers.tripo3d.com)
  - [Tripo International Developer Console & Top-Up](https://developers.tripo3d.ai)
