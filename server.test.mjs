import test from "node:test";
import assert from "node:assert/strict";
import plugin from "./server.ts";
import { Boat } from "./boat.ts";

test("prepared checkouts follow the project ID and never change worktree images", async (t) => {
  const machines = new Map();
  const environments = new Map();
  const register = (map) => (provider) => map.set(provider.id, provider);
  const requests = [];
  const waits = [];
  const refreshes = [];
  t.mock.method(Boat.prototype, "run", async (id, command) => {
    waits.push(command);
    return { exitCode: 0 };
  });
  t.mock.method(Boat.prototype, "create", async (request) => {
    requests.push([request.from, request.type]);
    return { id: "test" };
  });
  await plugin({
    settings: { define: () => ({ get: async () => ({
      apiKey: "test", org: "", environment: "", size: "small", snapshot: "base",
      snapshotContainers: "Prepared-A=pg redis",
      projectSnapshots: "proj_a=Prepared-A, same-name=wrong", projectSizes: "same-name=large",
    }) }) },
    sdk: {
      threads: { get: async ({ threadId }) => ({ projectId: threadId === "thr_a" ? "proj_a" : "proj_b" }) },
      projects: { get: async () => ({ name: "Same-Name", gitRemoteUrl: "https://github.com/example/project.git" }) },
      hosts: { cloneDefaultPath: async () => ({ path: "/checkout" }) },
      terminals: {
        create: async ({ scope }) => {
          refreshes.push(scope.cwd);
          return { id: "t", status: "exited", exitCode: refreshes.length === 1 ? 10 : 0 };
        },
        close: async () => {},
      },
    },
    experimental_machines: { register: register(machines), bootstrap: async () => ({ hostId: "test" }) },
    experimental_environments: { register: register(environments) },
    storage: { kv: { set() {} } }, background: { schedule() {} }, events: { on() {} },
  });
  for (const [id, key, provider] of [
    ["boat-checkout", "thr_a", "project-checkout"],
    ["boat-checkout", "thr_a", "project-checkout"],
    ["boat-checkout", "thr_b", "project-checkout"],
    ["boat", "thr_a", "git-worktree"],
  ]) {
    const env = environments.get(id);
    assert.equal(env.environmentProviderId, provider);
    const result = await machines.get(env.machineProviderId).create({
      key, attempt: 1, checkpoint() {}, report: { step() {}, log() {} }, signal: new AbortController().signal,
    });
    assert.equal(result.status, "created", result.message);
  }
  assert.deepEqual(refreshes, ["/checkout", "/checkout"]);
  assert.equal(waits.length, 1);
  assert.match(waits[0], /for name in pg redis;/);
  assert.deepEqual(requests, [["Prepared-A", "large"], ["Prepared-A", "large"], ["base", "large"], ["base", "large"]]);
});

import { updateCheckout } from "./checkout.ts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("refresh records the baked commit, fast-forwards and keeps the baseline on retry", (t) => {
  const root = mkdtempSync(join(tmpdir(), "boat-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", ".bb-env-setup.sh");
    git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "setup");
  };
  git("init", "-qb", "main");
  writeFileSync(join(root, ".bb-env-setup.sh"), "echo setup\n");
  commit();
  const baked = git("rev-parse", "HEAD");
  git("clone", "-q", root, "vm");
  const refresh = (remote) => spawnSync("bash", ["-c", updateCheckout, "boat", remote], { cwd: join(root, "vm") }).status;
  assert.equal(refresh(root), 10);
  writeFileSync(join(root, ".bb-env-setup.sh"), "# boat: background-services-v1\n");
  commit();
  assert.equal(refresh(root), 0);
  assert.equal(refresh(root), 0);
  assert.equal(git("-C", "vm", "rev-parse", "HEAD"), git("rev-parse", "HEAD"));
  assert.equal(readFileSync(join(root, "vm/.git/boat-prepared-head"), "utf8").trim(), baked);
  assert.equal(refresh("other"), 1);
  writeFileSync(join(root, "vm/.bb-env-setup.sh"), "local edits");
  assert.equal(refresh(root), 1);
});
