# backend/firebase: the `simplerituals` Firebase codebase

This directory is where two pieces of the Firebase project `goodparts-prod` are kept:

- **`simpleRitualsAppleRevoke`**, the only Cloud Function Simple Rituals calls. Account deletion
  for a person who linked Sign in with Apple POSTs to it to revoke their Apple grant, as App
  Store guideline 5.1.1(v) requires.
- **`firestore.rules`**, the project's Firestore security rules, and their emulator tests. They
  are a single ruleset for the whole project, so they cover Simple Rituals, BecomingOne and the
  legacy GoodParts Firebase path together.

It was trimmed out of `feeling-mindful/feeling-mindful-backend` (SIM-212). That repository's
other 23 functions (the GoodParts IFS pipeline, its RevenueCat webhook and the ritual-reminder
pair) are not here and are not deployed. `firestore.indexes.json` and `storage.rules` are here
only so the project is described in one place; they are never deployed from here (see
[Custody files](#custody-files)).

## The contract with shipped apps

The URL `https://us-central1-goodparts-prod.cloudfunctions.net/simpleRitualsAppleRevoke` is
compiled into Simple Rituals 1.0.0 (build 24) and every later Firebase build. No over-the-air
update can change it. If the function is renamed, moved to another region or project, or
deleted, Apple-account deletion fails in every installed build. It fails closed: nothing is
deleted and the app reports "Deletion incomplete".
`src/__tests__/deploy-contract.test.ts` reads the endpoint the real SDK builds, and pins the
export name, the region, the HTTPS trigger, the secrets and the instance cap.

- **Request:** `POST` with `Authorization: Bearer <Firebase ID token>` and the JSON body
  `{ "authorizationCode": "<Apple authorization code>" }`, where the code is 1 to 4096
  characters.
- **Responses:**

  | Status | Meaning |
  |---|---|
  | 204 | Revoked |
  | 405 | The method is not `POST` |
  | 401 | No bearer token |
  | 400 | The authorization code is missing, not a string, or too long |
  | 403 | The caller has no `apple.com` provider, or the code belongs to a different Apple account |
  | 502 | Apple refused the code exchange or the revocation |
  | 503 | Anything else, including an invalid or revoked ID token |

  The app aborts deletion on any non-2xx response, before it deletes any data.
- **Invoker:** public, by design, because the bearer token is the authentication.
  `maxInstances: 5` caps what abuse of the endpoint can cost.
- **Codebase:** `simplerituals`. A functions deploy deletes only functions of its own codebase
  that are missing from the source, so a deploy from any other codebase in this project cannot
  remove this function.

## Secrets

Three Secret Manager secrets in `goodparts-prod`, bound with `defineSecret`:

| Secret | Value |
|---|---|
| `SIMPLE_RITUALS_APPLE_TEAM_ID` | The Apple Developer team ID |
| `SIMPLE_RITUALS_APPLE_KEY_ID` | The Key ID of a key with Sign in with Apple enabled for the App ID `com.feelingmindful.simplerituals` |
| `SIMPLE_RITUALS_APPLE_PRIVATE_KEY` | That key's `.p8` PEM; `\n` escapes are accepted |

Never echo, log or commit their values. A deploy pins the current version of each secret, so
redeploy the function after rotating one. With the wrong key Apple answers `invalid_client` and
the function returns 502.

## Local development

```bash
cd backend/firebase/functions
npm ci
npm run build
npm test                 # unit tests; the rules suite is skipped without an emulator
npm run test:coverage    # at least 90% lines, branches, functions and statements
npx --yes firebase-tools@15.30.2 emulators:exec --only firestore --project demo-goodparts 'npm run test:rules'
```

The rules suite needs the Firestore emulator, which needs a JDK. A `demo-` project id exists
only in the emulator, so the suite cannot reach `goodparts-prod`. `npm run test:rules` fails
when no emulator is running rather than skipping every case: a skipped suite used to pass CI
while testing nothing (finding F3 in `apps/simplerituals/docs/security/firestore-rules-audit.md`).

`.github/workflows/backend-firebase.yml` runs the same steps for every pull request and every
push to `main` that touches this directory. It is not a required check. Dependencies are
updated by hand, as `backend/worker`'s are: Dependabot has no entry for this directory.

## Deploy

There is no deploy npm script and no CI deploy job, on purpose. A deploy is one of the two
commands below, each naming exactly what it deploys. Run them interactively from
`backend/firebase` on an up-to-date `main`, logged in with `firebase login`:

```bash
cd backend/firebase
(cd functions && npm ci && npm run build && npm test)
# 1) The rules, project-wide.
npx --yes firebase-tools@15.30.2 deploy --only firestore:rules --project goodparts-prod
# 2) Then the one function, named by codebase and function id.
npx --yes firebase-tools@15.30.2 deploy --only functions:simplerituals:simpleRitualsAppleRevoke --project goodparts-prod
```

**Rules first.** Account deletion deletes `users/{uid}/profile/*` from the client, and only
this ruleset lets the owner do that. With the function live and older rules in place, an
Apple-linked person with a profile document is only partly deleted: the Apple grant is
revoked and their rituals are gone, but the profile and the auth user remain.

- **Never pass `--force`.** It auto-confirms function deletions and policy changes.
- **Never run a bare `firebase deploy`.** Never run `--only functions` without the
  codebase and function id, and never deploy `firestore:indexes` or `storage` from here. Those
  two files are custody copies (see below).
- **Always pass `--project goodparts-prod`.** There is deliberately no `.firebaserc`, so no
  command has a default project.
- The CLI may ask for an Artifact Registry cleanup policy. Accept the default (1 day), or set
  one first with `npx --yes firebase-tools@15.30.2 functions:artifacts:setpolicy --project goodparts-prod`.
- `firebase.json` runs `npm run build` before every functions deploy, so `lib/` is never stale.
- **Never deploy from `feeling-mindful/feeling-mindful-backend`.** Its revoke function lacks
  the check that the Apple code belongs to the caller, its rules lack profile delete, and it
  claims the same function name from another codebase.

## Verify a deploy

```bash
U=https://us-central1-goodparts-prod.cloudfunctions.net/simpleRitualsAppleRevoke
curl -s -o /dev/null -w '%{http_code}\n' "$U"            # 405 from the function; 404 means it is not deployed
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$U"    # 401
npx --yes firebase-tools@15.30.2 functions:list --project goodparts-prod   # exactly one function
```

After a rules deploy, record the new ruleset id and sha256 in
`apps/simplerituals/docs/security/firestore-rules-audit.md`. Then delete an Apple-linked account
in the shipped app, and read the result in
`npx --yes firebase-tools@15.30.2 functions:log --only simpleRitualsAppleRevoke --project goodparts-prod`.

## Rollback

- **Function:** `npx --yes firebase-tools@15.30.2 functions:delete simpleRitualsAppleRevoke --region us-central1 --project goodparts-prod`
  returns the URL to 404. Deletion then fails closed again, with no data lost. Alternatively,
  redeploy an earlier commit. Redeploy from source rather than pinning an old revision: the
  cleanup policy deletes old images after about a day.
- **Rules:** re-release ruleset `9170d047-12da-4d4d-933b-890dd1560e3d`, the one live before
  this codebase existed. Use Console → Firestore → Rules → History → Publish, or a REST
  `PATCH` of `releases/cloud.firestore` with that `rulesetName`. Simple Rituals then loses
  profile delete.
- **Secrets:** `gcloud secrets versions disable <version> --secret <name> --project goodparts-prod`.
  Revoke the Apple key if it was exposed.

## Custody files

`firebase.json` lists `firestore.indexes.json` and `storage.rules` so it describes the whole
project, but they are never deployed from here:

- **`firestore.indexes.json`** was copied verbatim from `feeling-mindful-backend`, where it has
  not changed since the repository split on 2026-06-07. On 2026-09-23 its six composite indexes
  and two field overrides matched `gcloud firestore indexes composite list` and
  `gcloud firestore indexes fields list` for `goodparts-prod`. Its `vectorIndexes` block has no
  live counterpart: firebase-tools reads only `indexes` and `fieldOverrides`, and the project
  has no vector index.
- **`storage.rules`** is the source of the live Storage release
  (`firebase.storage/goodparts-prod.firebasestorage.app` → ruleset
  `2a552559-4951-4887-a40e-c50ec4af0093`, created 2026-06-11), read from the Firebase Rules
  API on 2026-09-23, sha256 `46f5180a07b2f9b935a2cfdc58e1a14df4203f3130e39b52a72eaeb9c80cc13a`.
  It is BecomingOne's meditation-audio ruleset. `feeling-mindful-backend`'s own `storage.rules`
  (any signed-in user reads everything, admins write) is not what is live, so it was not
  copied.
