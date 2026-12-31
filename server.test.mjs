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
      projects: { get: async () => ({ name: "Same-Name" }) },
    },
    experimental_machines: { register: register(machines), bootstrap: async () => ({ hostId: "test" }) },
    experimental_environments: { register: register(environments) },
    storage: { kv: { set() {} } }, background: { schedule() {} }, events: { on() {} },
  });
  for (const [id, key, provider] of [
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
  assert.equal(waits.length, 1);
  assert.match(waits[0], /for name in pg redis;/);
  assert.deepEqual(requests, [["Prepared-A", "large"], ["base", "large"], ["base", "large"]]);
});
