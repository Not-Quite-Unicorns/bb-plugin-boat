# bb-plugin-boat

Run bb threads on [Boat](https://boat.dev) sandboxes. Pick **Boat sandbox** in the New Thread
environment picker: bb creates a sandbox, enrolls it as a machine, and gives the thread a Git
worktree on it. Pick **Boat checkout** to run directly in the project checkout on a
fresh VM. Both options use the same idle policy.

## Setup

1. Create a Boat API key: `boat api-key create bb` or the [dashboard](https://boat.dev/dashboard).
2. Install the plugin and paste the key into its settings.

That's it. New machines start from Boat's stock Ubuntu image, which has everything bb needs.
For faster starts, make a saved snapshot (below).

## How it works

- **Create:** `POST /sandboxes`, then bb's own bootstrap installs and enrolls the bb daemon.
- **Suspend / resume:** Boat stop / resume. Resume re-runs the bootstrap, which is a no-op
  when the daemon is already installed.
- **Remove:** deletes the sandbox.
- **Idle:** every minute, machines with no running thread for `idleMinutes` are suspended.
  Active machines get their Boat auto-stop pushed out before it hits.

## Settings

| Setting | Default | |
|---|---|---|
| `apiKey` | | Boat API key (secret) |
| `snapshot` | stock image | Saved snapshot new machines start from |
| `projectSnapshots` | empty | Boat checkout overrides by project ID, e.g. `proj_abc=web-v1, proj_xyz=api-v3` |
| `snapshotContainers` | empty | Wait up to 180 seconds for saved containers before checkout setup, e.g. `web-v1=postgres redis, api-v2=db` |
| `size` | snapshot's size | `small`, `default`, `large` or `xlarge` |
| `projectSizes` | empty | Per-project size, e.g. `web-app=large, proj_abc=xlarge` (project name or id) |
| `environment` | your default | Boat environment with the repos and secrets to attach |
| `org` | active wallet | Boat org id or name to bill |
| `ttlHours` | 4 | Boat auto-stop; extended while in use |
| `idleMinutes` | 15 | Suspend after this long idle; 0 = never |

## Prepared checkouts

Use `bb project list --json` to find the project ID. Build a snapshot on a clean
machine with the repository at the exact path bb uses on that host. Install dependencies
and prepare any local services in that folder. Save it before enrolling the machine.
Keep the Git tree clean, remove credentials and use disposable demo data.

Set **Prepared snapshots by project ID** and select **Boat checkout**. bb uses its
project checkout provider, including its branch picker and normal setup hooks. Choose
a new branch to work off a base. For mapped snapshots, the plugin uses a machine terminal to fetch and fast-forward
the default branch before bb selects the thread branch. The saved checkout must
be clean, on the origin default branch, with the same remote URL as the project.
A mismatch, failed fetch or divergence stops provisioning.

The original commit stays in `.git/boat-prepared-head`. A hook can compare setup
inputs against it and reuse installed dependencies when they match. A hook with
the exact line `# boat: background-services-v1` takes responsibility for waiting
for saved containers before using them. This lets the hook start services in the
background while the agent begins work. Keep the normal setup path for fresh clones.

Use **Boat sandbox** for a separate worktree with the usual fetch on creation.

Boat restores Docker containers asynchronously. If setup creates missing containers,
list the ones the snapshot starts in `snapshotContainers` to prevent a race.
This checks Docker's running state. Setup still handles service readiness.

Unlisted projects and machines without a thread use the shared snapshot.
Project names only affect sizing. A renamed project keeps its snapshot, and a
different project with its old name cannot inherit it.

## Secrets

Keep tokens out of the snapshot. Two places work:

- `bb machine env set NAME` (value on stdin) gives every bb machine's threads the variable.
- A Boat environment (`environment` setting) attaches its secrets to each sandbox.

## Faster starts: a saved snapshot

A stock sandbox spends most of its start downloading and installing bb. Do that once, save
the result, and set `snapshot` to its name.

1. `boat new`, then `boat ssh <id>`.
2. Install the CLIs and agents you want.
3. Pre-install the hub's bb-app so bootstrap skips the download and npm install. With
   `HUB=https://<your-hub>` and `D=~/.bb-machines/<hub host>`:
   ```bash
   curl -fsS -D h -o bb-app.tgz $HUB/install/bb-app.tgz
   npm install -g --allow-scripts=better-sqlite3,node-pty,@parcel/watcher --prefix $D/npm bb-app.tgz
   grep -i '^x-bb-artifact-sha256' h | tr -d '\r' | awk '{print $2}' > $D/host-artifact.sha256
   ```
   Redo this when the hub updates bb; until then bootstrap just downloads the new build.
4. Optional: pre-clone project repos where bb looks for them, so bb skips the clone:
   `$D/checkouts/project-<project id, lowercased, non-alphanumerics as ->`, with `origin`
   set to the project's exact Git remote URL. Run the project's install there too, to fill
   the package manager cache.
5. Do not enroll this sandbox in bb: the data dir must not contain `auth.json` or `host-id`.
6. `boat snapshot <id> <name>`, then set `snapshot` to `<name>`.
