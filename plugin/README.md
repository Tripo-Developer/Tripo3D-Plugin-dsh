# @vastai/tripo-dsh

[Tripo](https://www.tripo3d.ai) 3D workspace and skills for
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh).

Generate textured, rig-ready 3D models from a text prompt or a reference
image — files land directly in your local project. Exports GLB/FBX/OBJ/STL/
USDZ/3MF for games, film, AR and 3D printing. Works with both Tripo regions
(China mainland and international).

## Install

Use DSH `0.2.2-rc.5` or later (`<0.4.0`). In the desktop app, open **Plugins -> Add plugin**,
enter `@vastai/tripo-dsh@0.3.9`, choose **Install**, then **Enable now**.

From a terminal:

```bash
dsh plugin --profile desktop add @vastai/tripo-dsh@0.3.9
```

Reopen Desktop after a terminal installation. For a Web installation, use
`--profile web` and start `dsh web`. If the target profile still contains the
legacy `tripo-dsh`, remove it from that profile before installing the scoped
package. Both packages use the same skill names and bundle row ID.

Or install straight from the GitHub repository (the package lives in `plugin/`):

```bash
dsh plugin --profile web add "github:Tripo-Developer/Tripo3D-Plugin-dsh#path:/plugin"
```

For a while after a new release, the pnpm bundled with dsh keeps resolving the previous
version, because it holds back freshly published packages. To get a new release right
away, name the version: `dsh plugin --profile web add @vastai/tripo-dsh@<version>`.

pnpm may also print `Agent skills awaiting approval: @vastai/tripo-dsh`. dsh loads the skills
through the plugin itself, so no approval is needed and the notice can be ignored.

## Requirements

- A dsh session whose agent can run shell commands with network access.
- Node.js LTS and the latest [`tripo-cli`](https://www.npmjs.com/package/tripo-cli).
  The agent compares `tripo --version` with `npm view tripo-cli version` and, with
  your consent, runs `npm install -g tripo-cli@latest` when it is missing or older.
  In DSH the CLI ships bundled inside `plugin/dist/tripo-cli.js`, so no install is needed;
  set `TRIPO_DSH_CLI` to point at a different CLI entry.
  Standalone texture preflight also requires `tripo model texture --help` to list
  `--dry-run`; if it does not, that workflow stops until a supporting build is installed.
- A Tripo account on either site. You can sign up during the first login, and new
  accounts get free credits.

## First-time setup

Open the Tripo plugin **Settings** tab in DSH to choose your default region (`cn` or `ov`)
and export format, and connect your account in one click via browser device sign-in or a
locally stored `0600` `tsk_` API key. You can also connect directly from a conversation by
asking for a model, for example "make a low-poly treasure chest 3D model". Inside DSH, the agent:

1. Uses the bundled `tripo-cli` runtime directly (outside DSH, it checks `tripo --version` and, with your consent, installs `tripo-cli@latest`).
2. Asks which Tripo site your account is on if not already configured (see [Regions](#regions)).
3. Calls `tripo_sign_in` on the host to start browser device authorization and shows the verification URL and one-time code. Open the URL, sign in on that site, enter the code and click **Authorize**; never paste a key into the chat.
4. Verifies your connection and balance in parallel with a zero-credit `--dry-run` preflight, presents a single native DSH confirmation card (or runs immediately with cumulative 100-credit spend notices in Full access mode), and streams background progress to the auto-opened right-sidebar `Tripo 3D` studio without blocking chat.

Later conversations reuse the stored key and skip the login.

## What it does

The bundle registers two skills on the global skill registry:

- **tripo-3d** — text/image/mesh → model: device login, `tripo make`,
  exit codes, credit rules, result handling.
- **tripo-game-asset** — game pipeline recipes: low-poly props on a face
  budget, LOD chains, rigged characters with locomotion clips.

The skills drive `tripo-cli` through the agent's shell tool. The agent guides you
through a one-time device login; API keys are stored by the CLI, never pasted into
chat.

Try prompts like:

- Make a low-poly treasure chest 3D model and export it as FBX for Unity
- Turn this concept image into a textured 3D model and export it as GLB
- Generate a 3D-printable knight figurine and export it as an STL file
- Estimate a wooden crate and a stone arch as two separate GLBs. Show each price
  and the total before submitting the batch.

A text batch accepts 2-8 prompts for the same account, region, model, and texture
setting. DSH shows one approval card for the full list. Each submitted item has
its own task ID and opens in the Tripo workspace. If a submission is interrupted,
ask for the original batch receipt in the same conversation. Reopening the
conversation resumes status checks for recently submitted tasks. Choose **Check
task** on a result card to download the completed GLB.

To compare materials, open a successful model in the right sidebar. Enter a **Material
description**, choose **Estimate credits**, then **Review and submit** to open the DSH
confirmation. Once the new GLB is ready, switch between **Original** and **Retextured**
to compare them from the same angle and zoom. Both versions are available when you reopen
the Tripo workspace in the original conversation.

To rig a model, select the model or texture version you want to bind. Choose a body type
under **Rig this model**, estimate the credits, and confirm in DSH. The workspace downloads the
rigged GLB and lets you inspect the skeleton. It also lists the result when you reopen the
original conversation. A GLB with embedded animation clips offers playback in the preview.

On a rigged result, open **Add motion** and choose a preset for its body type. Click
**Estimate credits**, then **Review and submit** to confirm that motion for the selected
rig. When the new GLB is ready, use **Play** in the sidebar. The original conversation
keeps the rig and its motion versions together after a restart.

## Credits

Every generation spends credits from your Tripo account. Before any paid step the
agent shows a plan — the steps, the files it will write and the estimated cost — and
waits for your confirmation. Unknown fees are **not estimated**, not zero. P2 is the
P-series default and costs more credits than H/P1, P1 is used only when you name it or
pick it as the lower cost option, and the model is chosen explicitly by use.
Planning is not a server-enforced authorization gate. After the run it reports the credits actually billed.
Failed tasks are not charged.

## Regions

Tripo runs two separate sites, and an account exists on only one of them: China
mainland (`cn`, https://developers.tripo3d.com) and international (`ov`,
https://developers.tripo3d.ai). The agent asks which site your account is on before
the first login.

## Attribution and telemetry

The skills set `TRIPO_CLIENT_APP=deepseek` and
`TRIPO_DISTRIBUTION_CHANNEL=deepseek_plugin` on each CLI call to tag usage from this
plugin; the two values carry no personal data. They are read by the usage analytics of
`tripo-cli`. Versions below 0.11.0 collect only international-site (`ov`) calls;
0.11.0 and later also collect China-site (`cn`) calls by default for official
API calls. Events include
your Tripo account id only when account lookup succeeds. Set
`TRIPO_ANALYTICS_ENABLED=0` to turn analytics and account lookup off. The Telemetry section of the
[`tripo-cli` README](https://www.npmjs.com/package/tripo-cli) lists exactly what is sent.

## Uninstall

```bash
dsh plugin --profile web remove @vastai/tripo-dsh
```

## Source & feedback

Source code and issue tracker:
[Tripo-Developer/Tripo3D-Plugin-dsh](https://github.com/Tripo-Developer/Tripo3D-Plugin-dsh)
(the package lives in the `plugin/` directory).

## Workspace sample credits

The animated workspace demo includes the unmodified [Khronos Fox GLB](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/Fox).
The model is by PixelMannen (2014), under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
Rigging and animation are by tomkranis (2014), and glTF conversion is by AsoboStudio and scurest
(2017), under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

## License

MIT © VAST
