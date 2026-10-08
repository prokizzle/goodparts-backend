# apple-revoke

Revokes a user's Sign in with Apple grant before their account is deleted (GOO-837). App Store
Guideline 5.1.1(v) requires it, and Supabase Auth has no Apple revocation of its own. The function
ports the Firebase `simpleRitualsAppleRevoke` and takes a `client_id`, so each app signs with its
own `.p8` key (ADR 021, D14d).

## Contract

`POST /functions/v1/apple-revoke` with `Authorization: Bearer <caller's Supabase access token>`
and body `{ "client_id": "...", "authorization_code": "..." }`. The code must be fresh, from a
Sign in with Apple prompt shown at deletion time.

1. GoTrue verifies the caller (`auth.getUser`). The caller must hold an `apple` identity.
2. A session bound to another app (`app` claim) is refused. A session with no claim continues.
3. The function signs an ES256 client secret with the client's key and redeems the code at
   `https://appleid.apple.com/auth/token`. No `redirect_uri` is sent.
4. The `id_token` Apple returns must name the caller's Apple `sub` and this `client_id` as `aud`.
   Otherwise the answer is 403 `apple_account_mismatch` and nothing is revoked.
5. It revokes the refresh token, or the access token if there is no refresh token, at
   `https://appleid.apple.com/auth/revoke`.

It answers 204 on success. Any other answer is `{ "error": "<code>" }`, and the app must abort
the deletion. `handler.ts` lists every code. Every answer carries `Cache-Control: no-store`.
Both Apple calls time out after 10 seconds.

## Clients

| `client_id` | app | key id secret | private key secret |
| --- | --- | --- | --- |
| `com.feelingmindful.goodparts` | `goodparts` | `APPLE_REVOKE_GOODPARTS_KEY_ID` | `APPLE_REVOKE_GOODPARTS_PRIVATE_KEY` |

Every client also needs `APPLE_REVOKE_TEAM_ID`, the Apple developer team id. The private key is
the `.p8` file's PEM text; literal `\n` escapes are accepted. A missing or blank secret answers
503 `apple_revoke_not_configured` before any call to Apple, and the log names the missing
secret, never its value. BecomingOne, Shanks and Simple Rituals are added by their own tickets,
each with its own key and secret names.

`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform.

## Deploy

The owner deploys after merge, once the secrets above are set on the project:

```bash
supabase functions deploy apple-revoke
```

JWT verification stays on (the default): the function needs a signed-in caller.

## Test

```bash
deno test -A --config=deno.json --lock=deno.lock --frozen index.test.ts
deno check --config=deno.json --lock=deno.lock --frozen index.ts
```

The tests use no network: `getUser` and Apple's endpoints are fakes, and the signing key is
generated in the test.
