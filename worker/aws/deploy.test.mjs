// Hosting safety contracts: no second consumer, schema before code, old callbacks remain usable.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import http from "node:http";
import { assertNoCloudRunConsumers, deploy, runtime, validateRuntime } from "./deploy.mjs";
import { assertPublicRoute } from "./deploy-config.mjs";
import { secretSource } from "./copy-secrets.mjs";
import { cutover } from "./cutover.mjs";
import { createRelay, relayTarget } from "./relay/index.mjs";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const digest = "a".repeat(64);
const repository = "063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker";
const image = `${repository}@sha256:${digest}`;
const domain = "worker.example.test";
const outputs = { InstanceId: "i-abc", RepositoryUri: repository, WorkerIp: "192.0.2.10", WorkerDomain: domain };
function relayRevision(name = "goodparts-worker-relay") {
  return {
    metadata: { name, labels: { "goodparts-mode": "webhook-relay" },
      annotations: { "autoscaling.knative.dev/minScale": "0", "run.googleapis.com/cpu-throttling": "true" } },
    spec: { containers: [{ command: ["node"], args: ["/relay/index.mjs"], env: [{ name: "RELAY_TARGET", value: `https://${domain}` }] }] },
  };
}
function fixture(cloudRun = [], migrationFailure = false) {
  const events = [];
  const run = vi.fn((bin, args) => {
    events.push(`${bin} ${args.join(" ")}`);
    if (bin === "aws" && args[0] === "sts") return JSON.stringify({ Account: runtime.account });
    if (bin === "aws" && args[0] === "cloudformation") return JSON.stringify({ Stacks: [{ StackStatus: "CREATE_COMPLETE",
      Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] });
    if (bin === "aws" && args[0] === "ec2") return JSON.stringify({ Reservations: [{ Instances: [{ InstanceId: outputs.InstanceId }] }] });
    if (bin === "gcloud") return JSON.stringify(cloudRun);
    if (bin === "docker") return `sha256:${digest}`;
    if (bin === "node" && args[0]?.includes("check-migrations-applied") && migrationFailure) throw new Error("pending migration");
    return "";
  });
  const send = vi.fn(async (_run, _outputs, mode) => { events.push(mode); });
  const deps = { run, send, dns: async () => [{ address: outputs.WorkerIp }], health: async () => {} };
  return { events, deps, send };
}

describe("AWS activation gates", () => {
  it("refuses an old Cloud Run revision even when it receives zero traffic", async () => {
    const f = fixture([{ metadata: { name: "goodparts-worker-old" }, spec: { containers: [{}] } }]);
    await expect(deploy({ image }, f.deps)).rejects.toThrow(/queue-consuming/);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.events.some(e => e.startsWith("supabase"))).toBe(false);
  });
  it("prepare starts no queue consumer and applies no migrations while Cloud Run is active", async () => {
    const f = fixture([{}]);
    await deploy({ prepare: true, image }, f.deps);
    expect(f.events.filter(e => e === "prepare" || e === "activate")).toEqual(["prepare"]);
    expect(f.events.some(e => e.startsWith("supabase"))).toBe(false);
  });
  it("requires the linked project, schema push and verified migrations before activation", async () => {
    const f = fixture();
    await deploy({ image }, f.deps);
    const gates = f.events.filter(e => e === "activate" || e.startsWith("supabase") || e.startsWith("node"));
    expect(gates).toEqual(["node scripts/check-linked-project.mjs", "supabase db push --linked", "node scripts/check-migrations-applied.mjs", "activate"]);
  });
  it("a pending migration leaves the prepared host inactive", async () => {
    const f = fixture([], true);
    await expect(deploy({ image }, f.deps)).rejects.toThrow("pending migration");
    expect(f.events).toContain("prepare");
    expect(f.events).not.toContain("activate");
  });
  it("a wrong AWS account, DNS answer or unverified GCP API stops activation", async () => {
    const f = fixture();
    f.deps.run.mockReturnValueOnce(JSON.stringify({ Account: "other" }));
    await expect(deploy({ image }, f.deps)).rejects.toThrow(/Expected AWS account/);
    const d = fixture();
    await expect(deploy({ image }, { ...d.deps, dns: async () => [{ address: "192.0.2.20" }] })).rejects.toThrow(/Elastic IP/);
    const g = fixture();
    g.deps.run.mockImplementation((bin, args) => {
      if (bin === "gcloud") throw new Error("permission denied");
      if (args[0] === "sts") return JSON.stringify({ Account: runtime.account });
      if (args[0] === "ec2") return JSON.stringify({ Reservations: [{ Instances: [{ InstanceId: outputs.InstanceId }] }] });
      return JSON.stringify({ Stacks: [{ StackStatus: "CREATE_COMPLETE", Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] });
    });
    await expect(deploy({ image }, g.deps)).rejects.toThrow("permission denied");
    expect(g.send).not.toHaveBeenCalled();
  });
  it("allows only the command that starts a request-only relay pointing to this host", () => {
    const revision = relayRevision();
    const service = { spec: { template: revision } };
    expect(() => assertNoCloudRunConsumers([service], [revision], domain)).not.toThrow();
    expect(() => assertNoCloudRunConsumers([service], [revision, {}], domain)).toThrow(/queue-consuming/);
    expect(() => assertNoCloudRunConsumers([service], [revision], "other.example.test")).toThrow(/queue-consuming/);
    expect(() => assertNoCloudRunConsumers(null, [], domain)).toThrow(/could not be verified/);
    revision.spec.containers[0].args = ["dist/index.js"];
    expect(() => assertNoCloudRunConsumers([service], [revision], domain)).toThrow(/queue-consuming/);
  });
  it("refuses a NAT-only route", () => {
    expect(() => assertPublicRoute([{ DestinationCidrBlock: "0.0.0.0/0", State: "active", NatGatewayId: "nat-abc" }])).toThrow(/no NAT/);
    expect(() => assertPublicRoute([{ DestinationCidrBlock: "0.0.0.0/0", State: "active", GatewayId: "igw-abc" }])).not.toThrow();
  });
});

describe("cutover", () => {
  it("requires the ticket lock acknowledgement before doing anything", async () => {
    const run = vi.fn();
    const release = vi.fn();
    await expect(cutover([], run, release)).rejects.toThrow(/Nick locks/);
    expect(run).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });
  it("stops every old revision before activating AWS, including tagged revisions", async () => {
    const events = [];
    const relay = relayRevision();
    let revisions = [relay, { metadata: { name: "goodparts-worker-old" } }, { metadata: { name: "goodparts-worker-canary" } }];
    const service = { spec: { template: relay }, status: { latestReadyRevisionName: relay.metadata.name } };
    const run = vi.fn((bin, args) => {
      if (bin !== "gcloud") return "";
      if (args[1] === "revisions" && args[2] === "delete") {
        events.push(`delete ${args[3]}`);
        revisions = revisions.filter((r) => r.metadata.name !== args[3]);
      }
      if (args[1] === "services" && args[2] === "describe") return JSON.stringify(service);
      if (args[1] === "services" && args[2] === "list") return JSON.stringify([service]);
      if (args[1] === "revisions" && args[2] === "list") return JSON.stringify(revisions);
      return "";
    });
    const release = vi.fn(async (options) => {
      events.push(options.prepare ? "prepare" : "activate");
      return { image, outputs };
    });
    await cutover(["--locked-ticket", "GOO-945"], run, release);
    expect(events).toEqual(["prepare", "delete goodparts-worker-old", "delete goodparts-worker-canary", "activate"]);
  });
});

describe("runtime secrets and provider contract", () => {
  it("fails before deployment on an undisclosed provider or invalid RevenueCat project", () => {
    expect(() => validateRuntime({ ...runtime, environment: { ...runtime.environment, LLM_PROVIDER: "other" } })).toThrow(/reviewed Bedrock/);
    expect(() => validateRuntime({ ...runtime, environment: { ...runtime.environment, REVENUECAT_PROJECT_ID: "" } })).toThrow(/REVENUECAT_PROJECT_ID/);
  });
  it("copies the running plaintext RevenueCat secret instead of a stale similarly named secret", () => {
    expect(secretSource([{ name: "REVENUECAT_WEBHOOK_SECRET", value: "current" }], "REVENUECAT_WEBHOOK_SECRET")).toEqual({ kind: "environment", value: "current" });
    expect(() => secretSource([], "DATABASE_URL")).toThrow(/no effective value/);
  });
  it("preserves existing secret mounts, Bedrock-only routing, and vendor erasure configuration", () => {
    const old = readFileSync(new URL("../service.yaml", import.meta.url), "utf8");
    const names = [...old.matchAll(/secretKeyRef:\s*\n\s*name:\s*(\w+)/g)].map(m => m[1]);
    expect([...runtime.secrets].sort()).toEqual(names.sort());
    expect(runtime.environment.LLM_PROVIDER).toBe("bedrock");
    expect(runtime.environment.EMBEDDING_DIMENSIONS).toBe("1024");
    expect(runtime.environment.REVENUECAT_PROJECT_ID).toMatch(/^proj[0-9a-f]+$/);
    expect(Object.keys(runtime.environment).some(k => k.startsWith("AWS_ACCESS") || k === "AWS_SECRET_ACCESS_KEY")).toBe(false);
  });
});

async function sendCallback(server, path, method = "POST") {
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path, method,
      headers: { "x-transcription-secret": "synthetic-secret", authorization: "synthetic-rc", "content-type": "application/json" } }, res => {
      let body = "";
      res.on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end('{"transcript_id":"synthetic"}');
  });
}
describe("old-URL callback relay", () => {
  it("preserves the entry query, raw body, auth headers and provider retry status", async () => {
    const fetchMock = vi.fn(async () => new Response("retry", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const server = createRelay(`https://${domain}`);
    try {
      expect(await sendCallback(server, "/webhooks/transcription?entry_id=synthetic")).toEqual({ status: 503, body: "retry" });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url.href).toBe(`https://${domain}/webhooks/transcription?entry_id=synthetic`);
      expect(init.headers).toMatchObject({ "x-transcription-secret": "synthetic-secret", authorization: "synthetic-rc" });
      expect(String(init.body)).toBe('{"transcript_id":"synthetic"}');
      expect(init.redirect).toBe("error");
    } finally { await new Promise(r => server.close(() => r())); }
  });
  it("returns 502 for an unreachable target and rejects non-webhook paths", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unreachable"); }));
    const server = createRelay(`https://${domain}`);
    try { expect((await sendCallback(server, "/webhooks/revenuecat")).status).toBe(502); }
    finally { await new Promise(r => server.close(() => r())); }
    const other = createRelay(`https://${domain}`);
    try { expect((await sendCallback(other, "/admin/backfill-part-summaries")).status).toBe(404); }
    finally { await new Promise(r => other.close(() => r())); }
  });
  it("requires an HTTPS origin and cannot resolve a callback to another origin", () => {
    expect(() => relayTarget("http://example.test", "/")).toThrow(/HTTPS origin/);
    expect(() => relayTarget("https://secret@example.test", "/")).toThrow(/HTTPS origin/);
    expect(relayTarget(`https://${domain}`, "//attacker.test/").hostname).toBe(domain);
  });
});
