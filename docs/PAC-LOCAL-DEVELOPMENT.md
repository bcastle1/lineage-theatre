# PAC development on BROCOTech hardware

The opt-in `PAC in-house Lineage build` workflow runs the existing app build,
test suite and four offline workflow simulations on a BROCOTech runner. It
uses Node 22 and pnpm 11.7.0, matching the existing validation workflow and
package manifest. It does not deploy the app or call a media-generation API.
GitHub still stores source, dispatches jobs and retains the build artifact;
this is in-house build execution, not an entirely self-hosted Git service.

## Administrator setup

Keep this repository private. Register a dedicated Linux GitHub Actions
runner for this repository, with label `brocotech-lineage-build`, using the
registration instructions in the repository's Actions runner settings. Use
a disposable VM/container and an ephemeral runner registration so each
runner processes one job and its machine/work directory is destroyed after
the job. The workflow does not create or register a runner.

The build user must be separate from the production app, PAC runtime and
GPU render workers, with no production mounts, account sessions, provider
keys, SSH keys, Docker socket or service credentials. A repository-scoped
runner is sufficient; if using an organization runner group, restrict its
repository access to this private repository. Do not reuse an interactive
desktop user's identity or mount that user's home directory.

Provision Python 3, Git and the same local media test dependencies as the
existing validation job: `ffmpeg`, `fluidsynth` and `fluid-soundfont-gm`
(including `/usr/share/sounds/sf2/FluidR3_GM.sf2`). Node and pnpm are installed
by pinned action revisions. Outbound access is needed for GitHub, its Actions
artifacts/cache, Node and the npm registry. No inbound runner listener or GPU
is needed. The build also verifies existing public demonstration assets and
may restore missing assets from their checksum-pinned GitHub revision.

After the runner is ready, set the repository Actions variable
`LINEAGE_PAC_LOCAL_BUILD_ENABLED` to the exact string `true`. Unset it or set
it to `false` to stop dispatching new in-house jobs. This setting does not
cancel a job already running; cancel that run separately when needed.

## PAC development loop

1. Use existing PAC `read_github` and `edit_github` tools to work in the
   approved `lineage-theatre` repository on a `codex/pac-...` branch. Its
   enrollment in `PAC_APPROVED_GITHUB_REPOS` must already permit that repo.
2. Each trusted branch push triggers the local check. The workflow has no
   pull-request event and never runs fork PR code. Manual dispatch permits
   the default branch or a `codex/pac-...` branch only. It also requires the
   private repository and opt-in variable before selecting a runner.
3. Read the GitHub check for the exact proposed commit. Download the
   `lineage-in-house-<source SHA>-<attempt>` artifact when reviewing evidence.
   Its `receipt.json` records the source SHA, lockfile hash, individual check
   results and SHA-256 of each built file. `passed: false` means at least one
   check failed or was skipped. Build artifacts are private review output,
   not a deployment receipt.
4. Fix failures on the same branch, then use the existing reviewed PR/release
   process. Hosting, production configuration and media queues are separate.

The dependency store cache is keyed by the lockfile through `setup-node`;
the checkout, `node_modules`, `dist` and job temporary files belong only to
the disposable job. Do not share a writable workspace with a render worker.
Repository writers are trusted code authors here. Do not broaden triggers
to external PRs or `pull_request_target` on a company runner.

The existing `run_terminal_command` tool remains useful for small offline
Bash/Python checks. Its current 120-second and 32 MiB workspace limits are
not a full app build environment. This workflow supplies that build lane
without changing terminal permissions, model routing or the public site.

## Activation evidence

The workflow is delivered disabled. No runner registration, repository
variable change or real hardware build is implied by source validation.
Before reporting it operational, retain one successful exact-commit check,
its saved receipt and a verified built-file hash from the artifact. The
job's simulated workflows exercise real handlers with in-process provider
fakes and a loopback-only network guard; they do not demonstrate paid video
generation, GPU rendering or customer production behavior.
