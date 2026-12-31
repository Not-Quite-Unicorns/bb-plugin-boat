// Boat sandboxes (boat.dev) as bb machines.
//
// A new machine is a Boat sandbox, from Boat's stock image or a saved snapshot you
// prepare (tools, logins, bb-app pre-installed, repos pre-cloned). bb's own bootstrap
// then enrolls it. Put the slow work in the snapshot and create is: make sandbox, bootstrap.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { refreshCheckout } from "./checkout.ts";
import { Boat, boatExecutor } from "./boat.ts";

const PROVIDER_ID = "boat";
const CHECKOUT_ID = "boat-checkout";
const MINUTE = 60_000;
/** Extend Boat's auto-stop when it is closer than this. */
const TTL_MARGIN_MS = 30 * MINUTE;

interface Config {
  boat: Boat;
  org: string;
  snapshot: string;
  size: string;
  snapshotContainers: Map<string, string>;
  projectSnapshots: Map<string, string>;
  projectSizes: Map<string, string>;
  environment: string;
  ttlSeconds: number;
  idleMinutes: number;
}

interface Resource {
  boxId: string;
  key: string;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isMachineBusy = (err: unknown) => err instanceof Error && "code" in err && err.code === "machine_busy";
/** "a=large, b=xlarge" -> lowercase key -> size. */
const parseOverrides = (raw: string) =>
  new Map(
    raw
      .split(",")
      .map((pair) => pair.split("=").map((x) => x.trim()))
      .filter(([k, v]) => k && v)
      .map(([k, v]) => [k.toLowerCase(), v] as [string, string]),
  );
const boxName = (key: string) => `bb ${key}`.slice(0, 120);

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    apiKey: { type: "string", label: "Boat API key", secret: true },
    snapshot: {
      type: "string",
      label: "Saved snapshot",
      description: "Saved Boat snapshot new machines start from. Empty uses Boat's stock image.",
      default: "",
    },
    size: {
      type: "string",
      label: "Size",
      description: "small, default, large or xlarge. Empty uses the snapshot's size.",
      default: "",
    },
    snapshotContainers: {
      type: "string",
      label: "Containers to wait for by snapshot",
      description: "Boat checkout only. Comma-separated snapshot=containers entries, e.g. web-v1=postgres redis, api-v2=db.",
      default: "",
    },
    projectSnapshots: {
      type: "string",
      label: "Prepared snapshots by project ID",
      description: "Boat checkout only. Comma-separated project IDs and snapshot names, e.g. proj_abc=web-v1. Unlisted projects use Saved snapshot.",
      default: "",
    },
    projectSizes: {
      type: "string",
      label: "Size per project",
      description: "Overrides Size for some projects. Comma-separated project=size, by project name or id, e.g. \"web-app=large, proj_abc=xlarge\".",
      default: "",
    },
    environment: {
      type: "string",
      label: "Boat environment",
      description: "Boat environment with the repos and secrets to attach. Empty uses your default.",
      default: "",
    },
    org: { type: "string", label: "Billing org", description: "Boat org id or name to bill. Empty uses your active wallet.", default: "" },
    ttlHours: { type: "number", label: "Boat auto-stop (hours)", description: "Extended automatically while the machine is in use.", default: 4 },
    idleMinutes: { type: "number", label: "Suspend after idle (minutes, 0 = never)", default: 15 },
  });

  async function config(): Promise<Config | { error: string }> {
    const s = await settings.get();
    if (!s.apiKey) return { error: "Set the Boat API key in the plugin settings." };
    return {
      boat: new Boat(s.apiKey),
      org: s.org.trim(),
      snapshot: s.snapshot.trim(),
      size: s.size.trim(),
      snapshotContainers: parseOverrides(s.snapshotContainers),
      projectSnapshots: parseOverrides(s.projectSnapshots),
      projectSizes: parseOverrides(s.projectSizes),
      environment: s.environment.trim(),
      ttlSeconds: Math.round(s.ttlHours * 3600),
      idleMinutes: s.idleMinutes,
    };
  }
  async function mustConfig() {
    const c = await config();
    if ("error" in c) throw new Error(c.error);
    return c;
  }

  async function launchOptions(c: Config, key: string, prepared: boolean, signal: AbortSignal) {
    const defaults = { size: c.size, snapshot: c.snapshot, projectId: undefined };
    if (!key.startsWith("thr_") || (!c.projectSizes.size && !(prepared && c.projectSnapshots.size))) return defaults;
    try {
      const thread = await bb.sdk.threads.get({ threadId: key, signal });
      const id = thread.projectId.toLowerCase();
      const mapped = prepared ? c.projectSnapshots.get(id) : undefined;
      let size = c.projectSizes.get(id);
      if (!size && c.projectSizes.size) {
        const project = await bb.sdk.projects.get({ projectId: thread.projectId, signal });
        size = c.projectSizes.get(project.name.toLowerCase());
      }
      return { size: size ?? c.size, snapshot: mapped ?? c.snapshot, projectId: mapped ? thread.projectId : undefined };
    } catch (err) {
      signal.throwIfAborted();
      bb.log.warn(`Using Boat defaults for ${key}: ${message(err)}`);
      return defaults;
    }
  }

  const idleKey = (hostId: string) => `idle/${hostId}`;
  const bump = (hostId: string) => bb.storage.kv.set(idleKey(hostId), Date.now());

  async function bootstrap(boat: Boat, r: Resource, report: { step(t: string): void; log(t: string): void }, signal: AbortSignal) {
    const t0 = Date.now();
    report.step("Connecting the bb daemon…");
    const { hostId } = await bb.experimental_machines.bootstrap({ key: r.key, executor: boatExecutor(boat, r.boxId), report, signal });
    report.log(`Daemon connected in ${Math.round((Date.now() - t0) / 1000)} s`);
    await bump(hostId);
    return hostId;
  }

  for (const id of [PROVIDER_ID, CHECKOUT_ID]) {
    const prepared = id === CHECKOUT_ID;
    bb.experimental_machines.register({
      id,
      displayName: prepared ? "Boat checkout" : "Boat",
      description: "Run threads on Boat sandboxes.",
      icon: "./boat.svg",
      ephemeral: true,
      async availability() {
        const c = await config();
        return "error" in c ? { status: "setup-required", message: c.error } : { status: "available" };
      },
      async create({ key, attempt, checkpoint, report, signal }) {
        try {
          const c = await mustConfig();
          const t0 = Date.now();
          const { size, snapshot, projectId } = await launchOptions(c, key, prepared, signal);
          const waitFor = prepared ? c.snapshotContainers.get(snapshot.toLowerCase()) : undefined;
          const names = waitFor?.split(/\s+/) ?? [];
          if (names.some((name) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name))) {
            throw new Error("Invalid Docker container name in snapshotContainers.");
          }
          report.step(`Creating a ${size || "default"} Boat sandbox from ${snapshot || "the stock image"}…`);
          const box = await c.boat.create(
            {
              name: boxName(key),
              ttlSeconds: c.ttlSeconds,
              idempotencyKey: `${key}:${attempt}`,
              from: snapshot,
              org: c.org,
              type: size,
              environment: c.environment,
            },
            signal,
          );
          const resource: Resource = { boxId: box.id, key };
          await checkpoint({ ...resource });
          report.log(`Boat sandbox ${box.id} created in ${Math.round((Date.now() - t0) / 1000)} s`);
          const hostId = await bootstrap(c.boat, resource, report, signal);
          let backgroundServices = false;
          if (projectId) {
            report.step("Updating prepared checkout…");
            ({ backgroundServices } = await refreshCheckout(bb, hostId, projectId, signal));
          }
          if (names.length && !backgroundServices) {
            report.step("Waiting for saved Docker containers…");
            const command = `for name in ${names.join(" ")}; do
  until [ "$(docker container inspect --format '{{.State.Running}}' "$name" 2>/dev/null)" = true ]; do sleep 1; done
done`;
            const result = await c.boat.run(box.id, command, 180, signal);
            if (result.timedOut || result.exitCode !== 0) {
              throw new Error(`Boat did not restore the expected containers for ${snapshot}: ${waitFor}`);
            }
          }
          report.log(`Ready in ${Math.round((Date.now() - t0) / 1000)} s`);
          return { status: "created", name: `Boat ${box.id}`, resource: { ...resource } };
        } catch (err) {
          signal.throwIfAborted();
          return { status: "failed", message: message(err) };
        }
      },
      async reconcileCleanup({ key, signal }) {
        try {
          const { boat } = await mustConfig();
          for (const box of await boat.findByName(boxName(key), signal)) await boat.delete(box.id, signal);
          return { status: "removed" };
        } catch (err) {
          signal.throwIfAborted();
          return { status: "failed", message: message(err) };
        }
      },
      async suspend({ resource, report, signal }) {
        const r = resource as unknown as Resource;
        const { boat } = await mustConfig();
        report.step("Stopping the Boat sandbox…");
        await boat.stop(r.boxId, signal);
        await boat.waitFor(r.boxId, ["archived", "stopped"], signal);
        return { resource };
      },
      async resume({ resource, report, signal }) {
        const r = resource as unknown as Resource;
        const c = await mustConfig();
        report.step("Resuming the Boat sandbox…");
        const box = await c.boat.get(r.boxId, signal);
        if (box === null) throw new Error(`Boat sandbox ${r.boxId} no longer exists`);
        if (!["ready", "idle", "running"].includes(box.state)) await c.boat.resume(r.boxId, c.ttlSeconds, signal);
        await bootstrap(c.boat, r, report, signal);
        return { resource };
      },
      async remove({ hostId, resource, signal }) {
        try {
          const { boat } = await mustConfig();
          await boat.delete((resource as unknown as Resource).boxId, signal);
          await bb.storage.kv.delete(idleKey(hostId));
          return { status: "removed" };
        } catch (err) {
          signal.throwIfAborted();
          return { status: "failed", message: message(err) };
        }
      },
    });

    bb.experimental_environments.register({
      id,
      displayName: prepared ? "Boat checkout" : "Boat sandbox",
      description: prepared ? "Use the project checkout in a new Boat sandbox." : "A new Boat sandbox for this thread, with its own Git worktree.",
      icon: "./boat.svg",
      machineProviderId: id,
      environmentProviderId: prepared ? "project-checkout" : "git-worktree",
    });
  }

  // Idle tracking: thread activity and terminal input keep a machine awake.
  bb.events.on("experimental_thread.events", async ({ thread }) => {
    if ((thread.status !== "starting" && thread.status !== "active") || thread.environmentId === null) return;
    await bump((await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId);
  });
  bb.events.on("experimental_terminal.input", async ({ terminal }) => bump(terminal.hostId));

  // Every minute: suspend idle machines, and keep Boat's auto-stop ahead of active ones.
  bb.background.schedule("boat-idle", "* * * * *", async () => {
    const c = await config();
    if ("error" in c) return;
    const now = Date.now();
    for (const host of await bb.sdk.hosts.list()) {
      if ((host.machineProviderId !== PROVIDER_ID && host.machineProviderId !== CHECKOUT_ID) || host.lifecycle.phase !== "active") continue;
      try {
        const busy =
          (await bb.sdk.threads.count({ hostId: host.id, status: "starting" })).total +
          (await bb.sdk.threads.count({ hostId: host.id, status: "active" })).total;
        const last = await bb.storage.kv.get<number>(idleKey(host.id));
        if (busy > 0 || last === undefined) await bump(host.id);
        else if (c.idleMinutes > 0 && now - last > c.idleMinutes * MINUTE) {
          await bb.sdk.hosts.experimental_suspend({ hostId: host.id });
          bb.log.info(`Suspended idle Boat machine ${host.id}`);
          continue;
        }
        const r = (await bb.experimental_machines.getResource(host.id)) as unknown as Resource | null;
        const box = r && (await c.boat.get(r.boxId));
        if (box?.archiveAfter && Date.parse(box.archiveAfter) - now < TTL_MARGIN_MS) await c.boat.setTtl(box.id, c.ttlSeconds);
      } catch (err) {
        if (!isMachineBusy(err)) bb.log.warn(`Boat idle check for ${host.id} failed: ${message(err)}`);
      }
    }
  });

  const c = await config();
  if ("error" in c) bb.status.needsConfiguration(c.error);
}
