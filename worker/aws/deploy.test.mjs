// Hosting safety contracts: no second consumer, schema before code, old callbacks remain usable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import http from "node:http";
import { assertNoCloudRunConsumers, deploy, imageDigest, runtime, validateRuntime } from "./deploy.mjs";
import { adminOnlyChanges, assertPublicRoute, configure } from "./deploy-config.mjs";
import { secretSource } from "./copy-secrets.mjs";
import { cutover } from "./cutover.mjs";
import { createRelay, relayTarget } from "./relay/index.mjs";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const digest = "a".repeat(64);
const repository = "063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker";
const image = `${repository}@sha256:${digest}`;
const domain = "worker.example.test";
const proxyDigest = "b".repeat(64);
const inspectOutput = (lines = [`Digest:    sha256:${proxyDigest}`]) => [
  "Name:      docker.io/library/caddy:2-alpine",
  "MediaType: application/vnd.oci.image.index.v1+json",
  ...lines,
  "",
  "Manifests:",
  `  Name:      docker.io/library/caddy:2-alpine@sha256:${"c".repeat(64)}`,
  "  Platform:  linux/arm64",
].join("\n");
const outputs = { InstanceId: "i-abc", RepositoryUri: repository, WorkerIp: "192.0.2.10", WorkerDomain: domain };
function relayRevision(name = "goodparts-worker-relay") {
  return {
    metadata: { name, labels: { "goodparts-mode": "webhook-relay" },
      annotations: { "autoscaling.knative.dev/minScale": "0", "run.googleapis.com/cpu-throttling": "true" } },
    spec: { containers: [{ command: ["node"], args: ["/relay/index.mjs"], env: [{ name: "RELAY_TARGET", value: `https://${domain}` }] }] },
  };
}
function fixture(cloudRun = [], migrationFailure = false, proxyInspect = inspectOutput()) {
  const events = [];
  const run = vi.fn((bin, args) => {
    events.push(`${bin} ${args.join(" ")}`);
    if (bin === "aws" && args[0] === "sts") return JSON.stringify({ Account: runtime.account });
    if (bin === "aws" && args[0] === "cloudformation") return JSON.stringify({ Stacks: [{ StackStatus: "CREATE_COMPLETE",
      Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] });
    if (bin === "aws" && args[0] === "ec2") return JSON.stringify({ Reservations: [{ Instances: [{ InstanceId: outputs.InstanceId }] }] });
    if (bin === "gcloud") return JSON.stringify(cloudRun);
    if (bin === "docker") return proxyInspect;
    if (bin === "node" && args[0]?.includes("check-migrations-applied") && migrationFailure) throw new Error("pending migration");
    return "";
  });
  const send = vi.fn(async (_run, _outputs, mode) => { events.push(mode); });
  const deps = { run, send, dns: async () => [{ address: outputs.WorkerIp }], health: async () => {} };
  return { events, deps, send };
}

describe("deployment role policy", () => {
  const policy = JSON.parse(readFileSync(new URL("./deploy-role-policy.json", import.meta.url), "utf8"));
  const statements = policy.Statement;
  const actions = (s) => [].concat(s.Action);
  const granting = (action) => statements.filter(s => actions(s).includes(action));
  it("cannot write a policy document onto any role or create a role", () => {
    for (const action of ["iam:PutRolePolicy", "iam:CreatePolicy", "iam:CreatePolicyVersion", "iam:CreateRole",
      "iam:UpdateAssumeRolePolicy", "iam:PutRolePermissionsBoundary", "iam:DeleteRolePermissionsBoundary",
      // Tagging the host role would let a holder satisfy aws:PrincipalTag conditions elsewhere; deleting
      // it or its inline policy is part of administrator-run IAM changes only.
      "iam:TagRole", "iam:UntagRole", "iam:DeleteRole", "iam:DeleteRolePolicy"]) {
      expect(granting(action), action).toEqual([]);
    }
  });
  it("attaches only the admin-owned worker policies, with a condition that is never vacuous", () => {
    const [attach] = granting("iam:AttachRolePolicy");
    expect(attach.Condition).toEqual({ ArnEquals: { "iam:PolicyARN": [
      "arn:aws:iam::063331380238:policy/GoodPartsWorkerSsmCore",
      "arn:aws:iam::063331380238:policy/GoodPartsBedrockInvoke",
      "arn:aws:iam::063331380238:policy/GoodPartsWorkerRuntime",
    ] } });
    // Detaching the AWS-managed core is allowed so the host can move off it; attaching it is not.
    expect(granting("iam:DetachRolePolicy")[0].Condition.ArnEquals["iam:PolicyARN"])
      .toContain("arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore");
    expect(JSON.stringify(policy)).not.toContain("ForAllValues:ArnEquals");
  });
  it("creates no stack resource: launch, disk, security group and address creation are administrator steps", () => {
    for (const action of ["ec2:RunInstances", "ec2:CreateVolume", "ec2:CreateSecurityGroup", "ec2:AllocateAddress", "ec2:CreateTags"]) {
      expect(granting(action), action).toEqual([]);
    }
  });
  it("passes the host role only to EC2", () => {
    const [pass] = granting("iam:PassRole");
    expect(pass.Resource).toBe("arn:aws:iam::063331380238:role/goodparts-worker-HostRole-*");
    expect(pass.Condition).toEqual({ StringEquals: { "iam:PassedToService": "ec2.amazonaws.com" } });
  });
  it("changes only the stack's Elastic IP", () => {
    for (const action of ["ec2:ReleaseAddress", "ec2:AssociateAddress", "ec2:DisassociateAddress"]) {
      for (const s of granting(action)) {
        expect(s.Resource, action).not.toBe("*");
        expect(s.Condition.StringEquals["aws:ResourceTag/aws:cloudformation:stack-name"], action).toBe("goodparts-worker");
      }
    }
  });
  it("writes secrets only under the worker parameter path", () => {
    expect(granting("ssm:PutParameter").map(s => s.Resource))
      .toEqual(["arn:aws:ssm:us-east-1:063331380238:parameter/goodparts-worker/*"]);
    expect(runtime.parameterPath).toBe("/goodparts-worker/");
  });
  it("gives the host role only admin-owned policies, none reading parameters account-wide", () => {
    const template = readFileSync(new URL("./infrastructure.yaml", import.meta.url), "utf8");
    expect(template).not.toMatch(/^\s+Policies:/m);
    expect(template).not.toContain("arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore");
    expect(template).toContain("policy/GoodPartsWorkerSsmCore");
    expect(template).toContain("policy/GoodPartsWorkerRuntime");
    expect(template).toContain("policy/GoodPartsContentKey");
    const core = JSON.parse(readFileSync(new URL("./worker-ssm-core-policy.json", import.meta.url), "utf8"));
    expect(JSON.stringify(core)).not.toMatch(/ssm:GetParameter/);
  });
  it("scopes instance actions by the reserved stack tag, never the spoofable Name tag", () => {
    expect(JSON.stringify(policy)).not.toContain("aws:ResourceTag/Name");
    for (const action of ["ec2:TerminateInstances", "ec2:StartInstances", "ec2:StopInstances"]) {
      const [s] = granting(action);
      expect(s.Condition.StringEquals["aws:ResourceTag/aws:cloudformation:stack-name"], action).toBe("goodparts-worker");
    }
    const onInstances = granting("ssm:SendCommand").filter(s => [].concat(s.Resource).some(r => r.includes(":instance/")));
    expect(onInstances).toHaveLength(1);
    expect(onInstances[0].Condition.StringEquals["aws:ResourceTag/aws:cloudformation:stack-name"]).toBe("goodparts-worker");
  });
  it("pins the AMI instead of resolving the latest one on every update", () => {
    const template = readFileSync(new URL("./infrastructure.yaml", import.meta.url), "utf8");
    expect(template).toMatch(/AmiId:\n(\s+#.*\n)*\s+Type: AWS::EC2::Image::Id\n/);
    expect(template).not.toContain("AWS::SSM::Parameter::Value");
  });
});

describe("infrastructure change review", () => {
  const DEFAULT_PROPERTY = { SecurityGroup: "SecurityGroupIngress", Repository: "LifecyclePolicy" };
  const change = (LogicalResourceId, Action = "Modify", Replacement = "False",
    targets = [["Properties", DEFAULT_PROPERTY[LogicalResourceId] ?? "UserData"]]) =>
    ({ Action, LogicalResourceId, Replacement, Details: targets.map(([Attribute, Name]) => ({ Target: { Attribute, Name } })) });
  it("lets the deployment role apply only in-place, non-IAM modifications", () => {
    expect(adminOnlyChanges([change("SecurityGroup"),
      change("SecurityGroup", "Modify", "False", [["Properties", "SecurityGroupEgress"]])])).toEqual([]);
    expect(adminOnlyChanges([change("Host", "Modify", "True"), change("Host", "Modify", "Conditional")]))
      .toEqual(["replace Host", "replace Host"]);
    expect(adminOnlyChanges([change("SecurityGroup", "Add"), change("WorkerIp", "Remove")]))
      .toEqual(["Add SecurityGroup", "Remove WorkerIp"]);
    expect(adminOnlyChanges([change("HostRole"), change("HostProfile")]))
      .toEqual(["IAM change to HostRole", "IAM change to HostProfile"]);
  });
  it("refuses in-place changes the deployment role's policy cannot apply or roll back", () => {
    // Host updates need ModifyInstanceAttribute and tag writes, which the role does not hold; a
    // UserData edit would stop the worker, fail, and fail its rollback the same way.
    expect(adminOnlyChanges([change("Host")])).toEqual(["update Host.UserData"]);
    expect(adminOnlyChanges([change("SecurityGroup", "Modify", "False", [["Tags", "Tags"]])]))
      .toEqual(["update SecurityGroup.Tags"]);
    // The ECR update handler reads and deletes the repository policy, which the role cannot do.
    expect(adminOnlyChanges([change("Repository")])).toEqual(["update Repository.LifecyclePolicy"]);
    expect(adminOnlyChanges([change("WorkerIp", "Modify", "False", [["Properties", "Tags"]])]))
      .toEqual(["update WorkerIp.Tags"]);
    expect(adminOnlyChanges([{ Action: "Modify", LogicalResourceId: "SecurityGroup", Replacement: "False" }]))
      .toEqual(["update SecurityGroup (no change details)"]);
  });

  const vpc = "vpc-0a1b";
  const subnet = "subnet-0c2d";
  function cfn({ exists: initiallyExists = true, changes = [], status = "CREATE_COMPLETE", reason, stackStatus = "UPDATE_COMPLETE", describeError } = {}) {
    const calls = [];
    let exists = initiallyExists;
    const run = vi.fn((bin, args) => {
      calls.push(args.slice(0, 2).join(" "));
      const [svc, op] = args;
      if (op === "execute-change-set") exists = true;
      if (svc === "sts") return JSON.stringify({ Account: runtime.account });
      if (op === "describe-subnets") return JSON.stringify({ Subnets: [{ VpcId: vpc }] });
      if (op === "describe-route-tables") {
        return JSON.stringify({ RouteTables: [{ Routes: [{ DestinationCidrBlock: "0.0.0.0/0", State: "active", GatewayId: "igw-1" }] }] });
      }
      if (op === "describe-stacks") {
        if (describeError) throw new Error(describeError);
        if (!exists) throw new Error(`Stack with id ${runtime.stack} does not exist`);
        return JSON.stringify({ Stacks: [{ StackStatus: stackStatus,
          Outputs: Object.entries(outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] });
      }
      if (op === "describe-instances") return JSON.stringify({ Reservations: [{ Instances: [{ ImageId: "ami-0aaa" }] }] });
      if (op === "get-parameter") return JSON.stringify({ Parameter: { Value: "ami-0bbb" } });
      if (op === "describe-change-set") {
        return JSON.stringify({ Status: status, StatusReason: reason, Changes: changes.map(ResourceChange => ({ ResourceChange })) });
      }
      return "";
    });
    const createArgs = () => run.mock.calls.map(([, a]) => a).find(a => a[1] === "create-change-set");
    return { run, calls, createArgs };
  }
  const opts = (extra = {}) => ({ vpc, subnet, domain, ...extra });
  beforeEach(() => { vi.spyOn(console, "log").mockImplementation(() => {}); });

  it("passes the running host's AMI, so a newly published image cannot replace it", () => {
    const f = cfn({ changes: [change("SecurityGroup")] });
    configure(opts(), f.run);
    expect(f.createArgs()).toContain("ParameterKey=AmiId,ParameterValue=ami-0aaa");
    expect(f.createArgs()).toContain("UPDATE");
    expect(f.calls).toContain("cloudformation execute-change-set");
  });
  it("refuses a replacement or an IAM change without --admin and discards the change set", () => {
    for (const changes of [[change("Host", "Modify", "True")], [change("HostRole")]]) {
      const f = cfn({ changes });
      expect(() => configure(opts(), f.run)).toThrow(/Administrator update required/);
      expect(f.calls).toContain("cloudformation delete-change-set");
      expect(f.calls).not.toContain("cloudformation execute-change-set");
    }
  });
  it("applies an administrator's IAM migration only with --admin", () => {
    const f = cfn({ changes: [change("HostRole")] });
    configure(opts({ admin: true }), f.run);
    expect(f.calls).toContain("cloudformation execute-change-set");
  });
  it("executes nothing for an empty change set or a dry run", () => {
    const empty = cfn({ status: "FAILED", reason: "The submitted information didn't contain changes." });
    configure(opts(), empty.run);
    expect(empty.calls).not.toContain("cloudformation execute-change-set");
    const dry = cfn({ changes: [change("SecurityGroup")] });
    configure(opts({ dryRun: true }), dry.run);
    expect(dry.calls).toContain("cloudformation delete-change-set");
    expect(dry.calls).not.toContain("cloudformation execute-change-set");
  });
  it("leaves creating the stack to an administrator", () => {
    const f = cfn({ exists: false });
    expect(() => configure(opts(), f.run)).toThrow(/Creating the stack is an administrator update/);
    expect(f.calls).not.toContain("cloudformation create-change-set");
    const admin = cfn({ exists: false, changes: [change("Host", "Add")] });
    configure(opts({ admin: true }), admin.run);
    expect(admin.createArgs()).toContain("ParameterKey=AmiId,ParameterValue=ami-0bbb");
    expect(admin.createArgs()).toContain("CREATE");
  });
  it("stops on a describe-stacks error instead of reading it as a missing stack", () => {
    const f = cfn({ describeError: "An error occurred (ExpiredToken): The security token included in the request is expired" });
    expect(() => configure(opts({ admin: true }), f.run)).toThrow(/ExpiredToken/);
    expect(f.calls).not.toContain("cloudformation create-change-set");
  });
  it("treats an empty REVIEW_IN_PROGRESS stack as not yet created, and removes the one a reviewed create leaves", () => {
    const review = cfn({ stackStatus: "REVIEW_IN_PROGRESS", changes: [change("Host", "Add")] });
    configure(opts({ admin: true, dryRun: true }), review.run);
    expect(review.createArgs()).toContain("CREATE");
    expect(review.calls).toContain("cloudformation delete-change-set");
    expect(review.calls).toContain("cloudformation delete-stack");
    const refused = cfn({ exists: false, status: "FAILED", reason: "Template error" });
    expect(() => configure(opts({ admin: true }), refused.run)).toThrow(/Change set failed/);
    expect(refused.calls).toContain("cloudformation delete-stack");
    const update = cfn({ changes: [change("SecurityGroup")] });
    configure(opts({ dryRun: true }), update.run);
    expect(update.calls).not.toContain("cloudformation delete-stack");
  });
});

describe("content key infrastructure (decision 031, GOO-1024)", () => {
  const template = readFileSync(new URL("./infrastructure.yaml", import.meta.url), "utf8");
  const json = name => JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8"));
  /** One top-level resource's text: from its logical id to the next resource or section. */
  const resource = id => {
    const match = template.match(new RegExp(`^  ${id}:\\n(?:(?: {4}.*|\\s*)\\n)*`, "m"));
    expect(match, id).not.toBeNull();
    return match[0];
  };
  /** One key-policy statement's text, by Sid. */
  const statement = sid => {
    const key = resource("ContentKey");
    const start = key.indexOf(`- Sid: ${sid}\n`);
    expect(start, sid).toBeGreaterThan(-1);
    const next = key.indexOf("- Sid:", start + 1);
    return key.slice(start, next === -1 ? undefined : next);
  };
  const CRYPTO = /kms:(Decrypt|Encrypt|GenerateDataKey|ReEncrypt|CreateGrant|\*)/;
  const BREAK_GLASS = "role/GoodPartsContentBreakGlass";

  it("creates a retained, rotating symmetric key under alias/goodparts-content", () => {
    const key = resource("ContentKey");
    expect(key).toContain("Type: AWS::KMS::Key");
    expect(key).toMatch(/DeletionPolicy: Retain\n\s+UpdateReplacePolicy: Retain/);
    expect(key).toContain("KeySpec: SYMMETRIC_DEFAULT");
    expect(key).toContain("EnableKeyRotation: true");
    expect(resource("ContentKeyAlias")).toMatch(/AliasName: alias\/goodparts-content\n\s+TargetKeyId: !Ref ContentKey/);
  });
  it("lets administrators manage the key but never use it", () => {
    const admin = statement("AdministerWithoutCrypto");
    expect(admin).toContain("arn:aws:iam::${AWS::AccountId}:root");
    expect(admin).not.toMatch(CRYPTO);
    expect(admin).not.toContain("kms:*");
  });
  it("allows only HostRole to wrap and unwrap, and only under the user-dek encryption context", () => {
    const host = statement("HostRoleWrapsUserDeks");
    expect(host).toContain("AWS: !GetAtt HostRole.Arn");
    expect([...host.matchAll(/- (kms:\w+)/g)].map(m => m[1])).toEqual(["kms:Decrypt", "kms:GenerateDataKey"]);
    expect(host).toContain("kms:EncryptionContext:app: goodparts");
    expect(host).toContain("kms:EncryptionContext:purpose: user-dek");
    expect(host).toContain("kms:EncryptionContext:user_id: 'false'");
    expect(host).toContain("kms:EncryptionContextKeys: [app, purpose, user_id]");
    // Tied to the worker host: EC2-delivered credentials, from this instance, used from its address.
    expect(host).toContain("aws:Ec2InstanceSourceVpc: !Ref VpcId");
    expect(host).toMatch(/IpAddress:\n\s+aws:Ec2InstanceSourcePrivateIPv4: !Sub '\$\{Host.PrivateIp\}\/32'\n\s+aws:SourceIp: !Sub '\$\{WorkerIp\}\/32'\n/);
    const glass = statement("BreakGlassDecryptsWithMfa");
    expect(glass).toContain(BREAK_GLASS);
    expect(glass).toContain("aws:MultiFactorAuthPresent: 'true'");
    expect(glass).toContain("Action: kms:Decrypt\n");
  });
  it("denies cryptographic use, and grants, to every other principal", () => {
    const deny = statement("DenyCryptoToEveryOtherPrincipal");
    expect(deny).toContain("Effect: Deny\n");
    expect(deny).toContain("Principal: '*'");
    for (const action of ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey*", "kms:ReEncrypt*"]) expect(deny).toContain(`- ${action}\n`);
    expect(deny).toMatch(/ArnNotEquals:\n\s+aws:PrincipalArn:\n\s+- !GetAtt HostRole.Arn\n\s+- .*GoodPartsContentBreakGlass\n/);
    const grants = statement("DenyGrants");
    expect(grants).toMatch(/Effect: Deny\n\s+Principal: '\*'\n\s+Action: kms:CreateGrant\n/);
    expect(grants).not.toContain("Condition");
  });
  it("keeps wrapped DEKs in a protected, retained DynamoDB table keyed by user_id", () => {
    const table = resource("UserKeysTable");
    expect(table).toMatch(/DeletionPolicy: Retain\n\s+UpdateReplacePolicy: Retain/);
    expect(table).toContain("TableName: goodparts-user-keys");
    expect(table).toContain("BillingMode: PAY_PER_REQUEST");
    expect(table).toMatch(/AttributeName: user_id\n\s+KeyType: HASH/);
    expect(table).toContain("DeletionProtectionEnabled: true");
    expect(table).toMatch(/PointInTimeRecoveryEnabled: true\n\s+RecoveryPeriodInDays: 7/);
  });
  it("attaches GoodPartsContentKey to HostRole, scoped to the alias, the context and the table", () => {
    expect(resource("HostRole")).toContain("policy/GoodPartsContentKey");
    const { Statement: [kms, table, tombstones, ...rest] } = json("content-key-policy.json");
    expect(rest).toEqual([]);
    expect(kms.Action).toEqual(["kms:Decrypt", "kms:GenerateDataKey"]);
    expect(kms.Condition).toEqual({
      "ForAnyValue:StringEquals": { "kms:ResourceAliases": "alias/goodparts-content" },
      StringEquals: { "kms:EncryptionContext:app": "goodparts", "kms:EncryptionContext:purpose": "user-dek" },
      Null: { "kms:EncryptionContext:user_id": "false", "aws:Ec2InstanceSourceVpc": "false" },
    });
    // No DeleteItem: shredding writes a permanent tombstone (UpdateItem). An absent item would
    // read as a new user and mint a fresh DEK for the deleted id.
    expect(table.Effect).toBe("Allow");
    expect(table.Action).toEqual(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]);
    expect(table.Resource).toBe("arn:aws:dynamodb:us-east-1:063331380238:table/goodparts-user-keys");
    // And an explicit Deny, so no other policy later attached to HostRole can grant a delete.
    expect(tombstones.Effect).toBe("Deny");
    expect(tombstones.Action).toEqual(["dynamodb:DeleteItem", "dynamodb:BatchWriteItem", "dynamodb:PartiQLDelete"]);
    expect(tombstones.Resource).toBe(table.Resource);
  });
  it("lets the break-glass role be assumed only with MFA, and only to read one key", () => {
    const [trust] = json("content-break-glass-trust.json").Statement;
    expect(trust.Condition.Bool["aws:MultiFactorAuthPresent"]).toBe("true");
    const actions = json("content-break-glass-policy.json").Statement.flatMap(s => [].concat(s.Action));
    expect(actions).toEqual(["dynamodb:GetItem", "kms:Decrypt"]);
  });
  it("alarms on foreign key use, key tampering, table tampering and break-glass use", () => {
    const foreign = resource("ForeignKeyUseAlarm");
    // Decrypt is a read-only management event; a plain ENABLED rule never sees it.
    expect(foreign).toContain("State: ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS");
    expect(foreign).toContain("arn: [{anything-but: !GetAtt HostRole.Arn}]");
    expect(resource("KeyTamperAlarm")).toContain("eventName: [ScheduleKeyDeletion, DisableKey, PutKeyPolicy, DisableKeyRotation]");
    expect(resource("KeyTableTamperAlarm")).toContain("tableName: [goodparts-user-keys]");
    const glass = resource("BreakGlassAssumedAlarm");
    expect(glass).toContain(BREAK_GLASS);
    // sts:AssumeRole is read-only as well: the break-glass alarm would otherwise never fire.
    expect(glass).toContain("State: ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS");
    // The tamper rules watch write events, which a plain ENABLED rule receives.
    for (const id of ["KeyTamperAlarm", "KeyTableTamperAlarm"]) expect(resource(id), id).toContain("State: ENABLED\n");
    const role = resource("HostRoleTamperAlarm");
    expect(role).toContain("State: ENABLED\n");
    expect(role).toContain("roleName: [!Ref HostRole]");
    for (const event of ["UpdateAssumeRolePolicy", "AttachRolePolicy", "PutRolePolicy", "AddRoleToInstanceProfile"]) expect(role).toContain(event);
    for (const id of ["ForeignKeyUseAlarm", "KeyTamperAlarm", "KeyTableTamperAlarm", "HostRoleTamperAlarm", "BreakGlassAssumedAlarm"]) {
      expect(resource(id), id).toContain("Arn: !Ref SecurityAlerts");
    }
  });
  it("leaves every new resource to an administrator update", () => {
    const ids = ["ContentKey", "ContentKeyAlias", "UserKeysTable", "SecurityAlerts", "SecurityAlertsPolicy", "ForeignKeyUseAlarm"];
    expect(adminOnlyChanges(ids.map(LogicalResourceId => ({ Action: "Add", LogicalResourceId }))))
      .toEqual(ids.map(id => `Add ${id}`));
    expect(adminOnlyChanges([{ Action: "Modify", LogicalResourceId: "ContentKey", Replacement: "False",
      Details: [{ Target: { Attribute: "Properties", Name: "KeyPolicy" } }] }])).toEqual(["update ContentKey.KeyPolicy"]);
  });
});

describe("Caddy proxy digest", () => {
  it("reads the index digest from the imagetools summary, not a platform manifest", () => {
    expect(imageDigest(inspectOutput())).toBe(`sha256:${proxyDigest}`);
  });
  it("refuses output without a well-formed Digest line", () => {
    expect(() => imageDigest(inspectOutput([]))).toThrow("Could not resolve immutable Caddy proxy digest");
    expect(() => imageDigest(inspectOutput(["Digest:    sha256:short"]))).toThrow(/Caddy proxy digest/);
  });
  it("pins the prepared proxy by digest and sends nothing when the digest is missing", async () => {
    const f = fixture([{}]);
    await deploy({ prepare: true, image }, f.deps);
    expect(f.send).toHaveBeenCalledWith(f.deps.run, outputs, "prepare", image, `caddy@sha256:${proxyDigest}`);
    const m = fixture([{}], false, inspectOutput([]));
    await expect(deploy({ prepare: true, image }, m.deps)).rejects.toThrow(/Caddy proxy digest/);
    expect(m.send).not.toHaveBeenCalled();
  });
});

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
  it("releases the person reconcile in shadow, and refuses a mode the worker would not read (GOO-1031 PR2)", () => {
    expect(runtime.environment.PERSON_RECONCILE_MODE).toBe("shadow");
    for (const mode of ["apply", "shadow"]) {
      expect(() => validateRuntime({ ...runtime, environment: { ...runtime.environment, PERSON_RECONCILE_MODE: mode } })).not.toThrow();
    }
    for (const mode of ["Apply", "on", ""]) {
      expect(() => validateRuntime({ ...runtime, environment: { ...runtime.environment, PERSON_RECONCILE_MODE: mode } })).toThrow(/PERSON_RECONCILE_MODE/);
    }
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
