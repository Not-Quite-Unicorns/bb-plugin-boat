import { setTimeout as delay } from "node:timers/promises";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Run in a bb terminal so Git uses the enrolled machine's credentials.
// Only a newly allocated VM with a mapped snapshot takes this path.
export const updateCheckout = `
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
test -d .git
test "$(git remote get-url origin)" = "$1"
branch=$(git symbolic-ref --short HEAD)
test "origin/$branch" = "$(git symbolic-ref --short refs/remotes/origin/HEAD)"
test -z "$(git status --porcelain)"
if ! test -f .git/boat-prepared-head; then
  git rev-parse HEAD >.git/boat-prepared-head.tmp
  mv .git/boat-prepared-head.tmp .git/boat-prepared-head
fi
git fetch --quiet --no-tags origin "refs/heads/$branch:refs/remotes/origin/$branch"
git merge --quiet --ff-only "refs/remotes/origin/$branch"
test "$(git rev-parse HEAD)" = "$(git rev-parse "refs/remotes/origin/$branch")"
if grep -qx '# boat: background-services-v1' .bb-env-setup.sh 2>/dev/null; then
  exit 0
fi
exit 10
`;

export async function refreshCheckout(bb: BbPluginApi, hostId: string, projectId: string, signal: AbortSignal) {
  const { projects, hosts, terminals } = bb.sdk;
  const [project, { path }] = await Promise.all([
    projects.get({ projectId, signal }),
    hosts.cloneDefaultPath({ hostId, projectId, signal }),
  ]);
  const remote = project.gitRemoteUrl;
  if (!remote || /^https?:\/\/[^/]*@/i.test(remote)) throw new Error("Prepared checkouts need a Git remote without embedded credentials.");
  let session = await terminals.create({
    scope: { kind: "host_path", hostId, cwd: path },
    title: "Update prepared Boat checkout",
    start: { mode: "argv", argv: ["bash", "-c", updateCheckout, "boat", remote] },
    cols: 120, rows: 24,
  });
  const terminalId = session.id;
  const deadline = Date.now() + 180_000;
  try {
    while (session.status === "starting" || session.status === "running") {
      if (Date.now() >= deadline) throw new Error("Timed out updating the prepared checkout.");
      await delay(250, undefined, { signal });
      session = await terminals.get({ terminalId, signal });
    }
    if (session.status !== "exited" || (session.exitCode !== 0 && session.exitCode !== 10)) {
      throw new Error("Could not refresh the prepared checkout. Check its origin, branch and Git access.");
    }
    return { backgroundServices: session.exitCode === 0 };
  } finally {
    await terminals.close({ terminalId, mode: "force" }).catch(() => {});
  }
}
