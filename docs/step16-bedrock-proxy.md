# Step 16 split: the edge functions reach Bedrock through the worker (goodparts-2td)

`embed-query`, `suggest-part-names` and `recall-answer` no longer hold a Bedrock key. Each sends
its model call to the worker's LLM proxy with the caller's own Supabase token and its own HMAC
signature over that call (below). The proxy signs the call to Bedrock with the EC2 instance
role, which already serves the pipeline. Once all three run the
new code, `BEDROCK_API_KEY` can be deleted from Supabase. That makes the GOO-1141 rotation
(due before 2026-11-16, planned 11-08) unnecessary.

The app changes nothing. It keeps calling the three edge functions.

## The route

`POST https://worker.goodparts.ai/llm/v1/invoke/<modelId>`, with the body as the edge built it.

Order per request, all before a byte of the body is read:

1. Transport bucket, keyed on the connecting address: 600, refilling 1200 a minute. Every real
   call comes from Supabase's edge egress, so all users share it; it is sized for all the edges'
   traffic together (about 40 accounts at their own ceiling at once), and exists so a flood of
   bad tokens from one address cannot make the worker fetch keys or verify. Raise it with the
   user count, and before a public launch.
2. Route match. Any other `/llm/` path gets the bare 404.
3. `POST` only (405).
4. A bearer token (401 `not_authenticated`).
5. The edge's authorization header, `x-goodparts-edge-auth` (below): present (401
   `edge_auth_required`), well formed and not expired (401 `edge_auth_invalid`).
6. The caller's Supabase JWT, verified exactly as the vault verifies it: ES256 against the
   project's JWKS, then the amr allowlist (401, 403, or 503 when the key set cannot be fetched).
7. The token's `app` must be null or `goodparts` (403 `app_not_allowed`). There must be no
   `client_id`, which marks the ChatGPT connector (403 `oauth_client_refused`; see "The
   connector" below).
8. Per-account bucket, keyed on the verified token's `sub`, which the edge's signature is bound
   to as well: 30, refilling 30 a minute (429 with `retry-after`).
9. A model on the allowlist (404 `unknown_model`).

Then the body. It is reserved against a body budget before a byte is read (8 MB across all
requests, 1 MB per account: 503 `busy` or 429), read with an idle timeout of 10 s, an 8 KB/s
floor after a 5 s grace and a 35 s ceiling (408), and released on every exit once the response
has left. Then the edge's signature is checked against the exact bytes read (401
`edge_auth_invalid`), and the body: a JSON object no larger than the model's cap (413), holding
only the fields below (400). The body Bedrock receives is rebuilt from those fields alone. Bedrock's status, body
and `x-amzn-errortype` come back verbatim, so each edge keeps its own retry, truncation and
failure handling. A network failure or the 60-second timeout answers 502, which every edge
retries as transient. A stale-credential 403 refreshes the role's credentials and resends once.

| Model | Edge | Bedrock path | Body cap | Fields | Clamp |
|---|---|---|---|---|---|
| `amazon.titan-embed-text-v2:0` | embed-query | InvokeModel | 16 KB | `inputText`, `dimensions`, `normalize` | text 1 to 2000 chars; `dimensions` 1024 and `normalize` true only |
| `deepseek.v3.2` | suggest-part-names, recall-answer | OpenAI-compatible chat | 256 KB | `model`, `messages` (role and text), `temperature`, `max_tokens` | `max_tokens` capped at 2000, set to 2000 when absent; `stream`, `tools` and any other field refused |

The instance role's IAM policy (`GoodPartsBedrockInvoke`, `aws/infrastructure.yaml`) already
allows both models. They are two of the four in `BEDROCK_MODEL_SPECS`.

If the caller goes away (recall-answer gives up at its 22-second deadline), the proxy aborts the
Bedrock call with it instead of waiting up to 60 s for nobody, and logs status 499
`client_closed`.

The proxy writes no `llm_calls` row: each edge still records its own call through
`record_edge_llm_call`. It logs exactly one line per request to stdout, whichever exit it takes,
the early refusals included: route, model (when allowlisted), status, duration and, unless
Bedrock's own answer was returned, a code. Never a body, a prompt or an answer.

`LLM_PROXY_ENABLED` must be exactly `"true"` for the route to exist. `aws/runtime.json` sets it,
and `aws/deploy.mjs` refuses any other value, refuses the proxy without the vault, and refuses it
without `LLM_PROXY_EDGE_SECRET` in `secrets`. The worker refuses to boot without that secret.

## The edge's authorization (review of #1207)

A GoodParts session alone, which every signed-in user holds, must not reach Bedrock with an
arbitrary prompt. Without more, a user could call the proxy directly and go around the edges'
collection and withdrawal gates, recall-answer's 30-a-day quota and their `llm_calls` records.
So each edge, once its own gates and quota have passed, signs the call:

    x-goodparts-edge-auth: v1.<expiry>.<signature>
    signature = hex(HMAC-SHA256(LLM_PROXY_EDGE_SECRET,
                  "v1.<sub>.<modelId>.<hex SHA-256 of the body's UTF-8 bytes>.<expiry>"))

`expiry` is unix seconds, 30 s ahead when the edge signs. The worker accepts at most 60 s ahead
and nothing past, binds `sub` to the token it verified and `modelId` to the path, hashes the
body it read, and compares in constant time. A captured header is good for that body, model and
token only, for a minute at most. The JWT is still verified as well.

**Why an HMAC and not the gates at the proxy.** The gates, the quota and the usage records are
the edges', tested there. Re-implementing them in the worker would be a second copy that drifts
from the first. The HMAC adds one fact the worker can check: an edge decided this call may go.

**Why a shared secret in Supabase is acceptable when the Bedrock key was not.** `BEDROCK_API_KEY`
is an AWS credential: whoever holds it calls Bedrock directly, any model the key allows, at any
volume, outside every control here. `LLM_PROXY_EDGE_SECRET` is not a credential anywhere else.
With it, and a valid GoodParts session of their own, someone can reach only this route: two
allowlisted models, the rebuilt and clamped bodies, the per-account and transport buckets and
the body budget. It cannot touch AWS, cannot be used without the worker, and rotating it is a
two-place config change with no AWS step.

**Where it lives, and who provisions it (Nick; Hermes may hold the console steps).** One value,
32 bytes of entropy (`openssl rand -hex 32`), in exactly two places:

- Supabase secret `LLM_PROXY_EDGE_SECRET`: `supabase secrets set LLM_PROXY_EDGE_SECRET=... --project-ref leedktubqleobkmejral`.
- SSM parameter `/goodparts-worker/LLM_PROXY_EDGE_SECRET` (SecureString). The worker release reads
  every name in `runtime.json` `secrets` from that path and **fails before stopping the running
  worker** if one is missing. So this parameter must exist before the first worker release
  after this change merges, or every release (not only this one) stops at that check.

Never paste the value into a chat, a commit, a log or a ticket. Read it into a shell variable
(`read -rs S`) when a step needs it.

**Rotation.** A rotation with no failed calls would need the worker to accept two keys, which it
does not, so rotate in a quiet minute:
1. Generate a new value.
2. Set the SSM parameter, and release the worker (it reads secrets at start).
3. Set the Supabase secret at once after. Edge functions pick up secrets on their next cold start,
   so redeploy the three functions to force it.
4. Between steps 2 and 3, edge calls answer 401 `edge_auth_invalid`, which the edges treat as a
   permanent failure for that request. Keep the window to the minutes it takes.

## The connector

The ChatGPT connector's tokens carry a `client_id`, and the proxy refuses them (403
`oauth_client_refused`). That also refuses connector search through `embed-query`. It is
deliberate: the connector is shelved (2026-10-13) and hard-refused by the P3 guard
(`apps/goodparts-web` `connector-flag.ts`, `CONNECTOR_READS_PLAINTEXT`). Reviving connector search
needs a narrowly authorized embed path, decided with the connector's vault port.

## Latency budget

The new hop is edge function → `worker.goodparts.ai` (Caddy, then the worker), then worker →
Bedrock in us-east-1. Bedrock answers in seconds; the hop should cost tens of milliseconds.
JWKS verification is cached after the first token.

- Budget: at most 100 ms added at p50, and at most 250 ms at p95, per call.
- recall-answer's 22-second deadline and the edges' retry backoffs are unchanged, and the
  proxy's timeout (60 s) sits above all of them, so the edge always gives up first.
- Measure it in step (c): ten calls per model straight to the proxy, timed with
  `curl -w '%{time_total}'`. Compare them with `latency_ms` on the edges' `llm_calls` rows from
  the week before the cutover, and the same rows for the 24 hours after each edge moves.

## Cutover

Each step waits until the one before it is verified.

a. **Merge.** No migration and no automatic deploy: the worker and the edge functions are both
   deployed by hand.

a2. **Provision the edge key, before the next worker release.** Create the SSM parameter and
   the Supabase secret `LLM_PROXY_EDGE_SECRET` (above). The worker release fails without the
   parameter. The old edge code ignores the Supabase secret, so setting it early is harmless.

b. **Worker deploy.** This waits for the GOO-1143 watch (until about 2026-10-26 03:05Z) and the
   SSM drift read (Nick approves both, and the release). Use `backend/worker/deploy.sh`, as
   `backend/worker/aws/README.md` describes. Check from any machine:
   - `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://worker.goodparts.ai/llm/v1/invoke/deepseek.v3.2`
     answers `401`.
   - The same for `/llm/v1/elsewhere` answers `404`.
   - A request with a valid session but no `x-goodparts-edge-auth` answers `401
     edge_auth_required` (step c has the token).

c. **Synthetic checks against the proxy.** Use a synthetic test account's access token (an
   account Nick approves for it, as for GOO-1143; never a real one). Set `T` to that token, `U`
   to its user id, and `S` to the edge key (`read -rs S`, never echoed). Sign each body as an
   edge does:

       sign() { # model body -> the x-goodparts-edge-auth value
         local exp=$(( $(date +%s) + 30 ))
         local dig=$(printf %s "$2" | shasum -a 256 | cut -d' ' -f1)
         local sig=$(printf %s "v1.$U.$1.$dig.$exp" | openssl dgst -sha256 -hmac "$S" -hex | sed 's/^.* //')
         echo "v1.$exp.$sig"
       }

   - `B='{"inputText":"a synthetic test phrase","dimensions":1024,"normalize":true}'`, then
     `curl -s -X POST -H "authorization: Bearer $T" -H "x-goodparts-edge-auth: $(sign amazon.titan-embed-text-v2:0 "$B")" -H 'content-type: application/json' --data "$B" https://worker.goodparts.ai/llm/v1/invoke/amazon.titan-embed-text-v2%3A0`
     returns an `embedding` of 1024 numbers.
   - `B='{"model":"deepseek.v3.2","messages":[{"role":"user","content":"Reply with the word ok."}],"max_tokens":5}'`, then
     the same with `$(sign deepseek.v3.2 "$B")` to `.../invoke/deepseek.v3.2` returns a
     `choices` array.
   - The same chat call with one character of `$B` changed after signing answers `401
     edge_auth_invalid`.
   - `.../invoke/anthropic.other` with the same token answers `404 unknown_model`.
   - The latency sample (above).
   - Before any edge moves, check `supabase secrets list` (names only) for `BEDROCK_CHAT_MODEL`.
     If it is set to anything but `deepseek.v3.2`, the proxy refuses it (404); unset it, or add
     the model to the proxy first.
     Checked 2026-10-25: UNSET (12 secrets, `BEDROCK_API_KEY` the only Bedrock one), so both chat
     edges use their default, `deepseek.v3.2` (suggest-part-names `handler.ts`, recall-answer
     `compose.ts`), which the allowlist holds. Re-check at cutover in case it has been set since.

d. **Canary: embed-query.** Deploy only this function, from a clean origin/main worktree with
   `--use-api`, as the edge-function deploy notes describe. Verify:
   - The deployed source, through the Supabase MCP `get_edge_function`: `bedrock.ts` names
     `worker.goodparts.ai` and not `BEDROCK_API_KEY`.
   - A search in the app on a test account returns results.
   - The worker log shows `llm proxy call` with `status: 200` for the Titan model.
   - New `llm_calls` rows for `embed-query` keep their usual latency.

e. **suggest-part-names, then recall-answer.** Same deploy and checks, one function at a time.
   For recall, check a grounded answer on a test account with enough entries.

f. **Watch for 24 hours.**
   - No rise in the edges' 5xx or `lookup_failed` replies.
   - No 429 or 502 from the proxy in its log beyond single retries.
   - `llm_calls` latency within the budget.

g. **Delete the key.** These need Nick's approval; Hermes may hold the console steps.
   - Delete the `BEDROCK_API_KEY` secret from the Supabase project.
   - Delete the Bedrock API key itself (the service-specific credential) in IAM, so it works
     nowhere.
   - Confirm `supabase secrets list` no longer names it, and repeat one call through each
     function.
   - Close GOO-1141 as made moot. Note it on GOO-1037 (step 16), whose compliance record still
     needs the backup age-out from step 15.

## Rollback

- **Before (g):** redeploy the previous version of any edge function that misbehaves. Use the
  origin/main commit before this change, the same `--use-api` route, and the MCP check. The old
  code still finds `BEDROCK_API_KEY` in Supabase. The worker can stay; an unused route costs
  nothing.
- **Worker:** redeploy the previous ECR image as `backend/worker/aws/README.md` describes. Roll
  back the edges first, or they will get 404 from a worker without the route and fail their
  model calls.
- **After (g):** create a new Bedrock API key, set it as `BEDROCK_API_KEY` in Supabase, then
  redeploy the previous edge versions. That is the GOO-1141 rotation, done as a recovery.
- **The edge key:** a wrong or missing `LLM_PROXY_EDGE_SECRET` on either side shows as 401
  `edge_auth_invalid` (or `edge_auth_required`) in the proxy log and failed model calls at the
  edges. Set the same value in both places (rotation above); it needs no code rollback.
