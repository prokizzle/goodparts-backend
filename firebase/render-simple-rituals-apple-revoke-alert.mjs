#!/usr/bin/env node

import { writeFileSync } from "node:fs";

const NOTIFICATION_CHANNEL_RE = /^projects\/goodparts-prod\/notificationChannels\/[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CLOUD_RUN_SERVICE_NAME = "simpleritualsapplerevoke";

function usage() {
  console.error(
    "Usage: node render-simple-rituals-apple-revoke-alert.mjs " +
      "--notification-channel projects/goodparts-prod/notificationChannels/12345 " +
      "[--output /tmp/simpleRitualsAppleRevoke-5xx-alert.json]",
  );
}

function parseArgs(argv) {
  let notificationChannel = "";
  let outputPath = "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--notification-channel") {
      notificationChannel = argv[i + 1] ?? "";
      i += 1;
      continue;
    }
    if (arg === "--output") {
      outputPath = argv[i + 1] ?? "";
      i += 1;
      continue;
    }
    usage();
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (!NOTIFICATION_CHANNEL_RE.test(notificationChannel)) {
    usage();
    throw new Error(
      "--notification-channel must be a goodparts-prod Monitoring notification channel resource name with one non-empty channel id",
    );
  }

  return { notificationChannel, outputPath };
}

function buildPolicy(notificationChannel) {
  return {
    displayName: "simpleRitualsAppleRevoke 5xx",
    documentation: {
      mimeType: "text/markdown",
      content: [
        "Alerts on real `simpleRitualsAppleRevoke` outages in `goodparts-prod`.",
        "",
        "This policy matches Cloud Run request logs for POSTs served by the deployed",
        `service label \`${CLOUD_RUN_SERVICE_NAME}\` when they return 5xx.`,
        "",
        "The function's own error logs are still the first stop for triage:",
        "",
        "- `Simple Rituals Apple token revocation failed` — 502 from Apple's code exchange/revoke path, including `invalid_client` after a bad Apple key rotation.",
        "- `Simple Rituals Apple revocation request failed` — 503 from Firebase Auth, secret/config, or other server-side failures before or outside the Apple revoke call.",
        "",
        "Probe or junk bearer tokens should not page: they now return `401` and log `WARNING` with a rejection reason.",
      ].join("\n"),
    },
    userLabels: {
      function: "simpleritualsapplerevoke",
      surface: "simplerituals",
      ticket: "sim-215",
    },
    combiner: "OR",
    conditions: [
      {
        displayName: "simpleRitualsAppleRevoke request 5xx",
        conditionMatchedLog: {
          filter: [
            'resource.type="cloud_run_revision"',
            `resource.labels.service_name="${CLOUD_RUN_SERVICE_NAME}"`,
            'logName="projects/goodparts-prod/logs/run.googleapis.com%2Frequests"',
            'httpRequest.requestMethod="POST"',
            'httpRequest.status>=500',
            'httpRequest.status<600',
          ].join("\n"),
        },
      },
    ],
    alertStrategy: {
      notificationRateLimit: { period: "300s" },
      autoClose: "1800s",
    },
    enabled: true,
    notificationChannels: [notificationChannel],
  };
}

function assertPolicyShape(policy, notificationChannel) {
  if (policy.displayName !== "simpleRitualsAppleRevoke 5xx") {
    throw new Error("alert policy displayName drifted");
  }
  if (!Array.isArray(policy.notificationChannels) || policy.notificationChannels.length !== 1) {
    throw new Error("alert policy must declare exactly one notification channel");
  }
  if (policy.notificationChannels[0] !== notificationChannel) {
    throw new Error("alert policy notification channel drifted");
  }
  if (!Array.isArray(policy.conditions) || policy.conditions.length !== 1) {
    throw new Error("alert policy must declare exactly one log-match condition");
  }
  const filter = policy.conditions[0]?.conditionMatchedLog?.filter;
  if (typeof filter !== "string" || filter.length === 0) {
    throw new Error("alert policy is missing its log-match filter");
  }
  for (const requiredTerm of [
    'resource.type="cloud_run_revision"',
    `resource.labels.service_name="${CLOUD_RUN_SERVICE_NAME}"`,
    'logName="projects/goodparts-prod/logs/run.googleapis.com%2Frequests"',
    'httpRequest.requestMethod="POST"',
    "httpRequest.status>=500",
    "httpRequest.status<600",
  ]) {
    if (!filter.includes(requiredTerm)) {
      throw new Error(`alert policy filter drifted: missing ${requiredTerm}`);
    }
  }
}

const { notificationChannel, outputPath } = parseArgs(process.argv.slice(2));
const policy = buildPolicy(notificationChannel);
assertPolicyShape(policy, notificationChannel);

const rendered = `${JSON.stringify(policy, null, 2)}\n`;

if (outputPath) {
  writeFileSync(outputPath, rendered, "utf8");
} else {
  process.stdout.write(rendered);
}
