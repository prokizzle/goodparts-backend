# Merge-snapshot backfill runbook (decision 031 step 15, GOO-1036 blocker c)

`part_merge_history.snapshot` holds whole rows as they were before a merge: the two parts, their
`entry_parts` and `relationships`. Merges taken since dual-write hold each nested row's sealed
values beside its plaintext. Older merges hold plaintext only, and their only sealed copy is
`snapshot_enc`, which step 15 retires (GOO-1031). After step 15 a snapshot keeps ids, non-content
fields and the nested sealed values only.

This runbook takes every snapshot there in two passes. Running either pass in prod is an ops step
that Nick approves. Nothing here runs on its own.

Prod on 2026-10-24 (counts only): 14 rows, one user, all with `snapshot_enc`, 1 undone. 2 rows
already have nested sealed parts; 12 are the old shape, with 12 holding old-shape `entry_parts` and
11 old-shape `relationships`.

## What the job does

- **Endpoint.** `POST /admin/backfill-merge-snapshots` on the worker, behind `ADMIN_SECRET` like the
  other admin backfills (`backend/worker/src/sealing/merge-snapshot-http.ts`).
- **`seal`.** Every nested row that holds plaintext with no sealed copy beside it is resealed whole
  under the user's current key: each content column's `_enc`, `name_bidx` and `alias_bidx` from the
  nested canonical name and aliases, and `key_version`. That is the shape a merge writes today. The
  plaintext stays, so `undo_merge` as it is today restores exactly what it did, and now restores the
  sealed forms beside it. **Safe now.**
- **`strip`.** The plaintext content keys (each sealed column's plaintext twin, and `canonical_name`
  on the parts) are removed from every nested row whose sealed copies are complete and open to that
  same plaintext. A row short of that refuses the whole snapshot as `not_sealed`; a part whose
  stored `canonical_name` is not `canonicalizeName(name)` refuses as `canonical_mismatch`, because
  once stripped the claim rekey derives its blind index from the opened name. A json value sealed
  in another encoding (`["A","B"]` against Postgres's `["A", "B"]`) is compared as jsonb, not
  refused. **Refused (409 `strip_disabled`) unless the worker runs with
  `MERGE_SNAPSHOT_STRIP_ENABLED=true`**, which a release sets only once M2b's `undo_merge` is live
  and Nick gives the go. Today's `undo_merge` cannot restore a stripped snapshot. #1202
  (20261025000150) dropped the names' NOT NULL, but restoring the survivor sets `canonical_name`
  null while its `name_bidx` is byte for byte the survivor's, so seal-guard rule A nulls the index
  and `parts_name_present` refuses the row (23514, held by
  `merge-snapshot-backfill.integration.test.ts`).
- **Checks.** The plaintext's bytes come from Postgres, rendered from the snapshot's own jsonb as the
  sealer reads a live column (`convert_to`, `jsonb::text`, `halfvec_send`). Every sealed value is
  opened again before it is written (`sealVerified`). Where `snapshot_enc` is set, it is opened and
  its nested content must equal the snapshot's, or the row is refused as `snapshot_enc_mismatch`.
- **Writes.** Each nested row's change (sealed values added, plaintext keys removed) is applied in
  place with jsonb operators, never by rewriting the document, so every value it does not touch keeps
  its exact jsonb: a `-0.50` sentiment stays `-0.50`. The row is locked at the `xmin` it was read at
  (raced otherwise), under `lock_account_for_write` and the delete gate, in short transactions. A user with a claim rekey outstanding is skipped (`claimPending`): its source
  keys belong to the claim rekey (`claim-snapshots.ts`).
- **`snapshot_enc`.** Never written here. A rewritten snapshot makes the seal guard (rule A) null it,
  and the sealer reseals it from the new snapshot on its next sweep. Run the encrypt backfill's dry
  run afterwards (`backend/docs/encryption-backfill.md`) and a page if anything is pending.
- **Idempotent.** A row with nothing to do is not written. Output is counts and codes only, and the
  `next` cursor.

| Body | Effect |
|---|---|
| `{"dry_run": true}` | `rows`, `needSeal`, `holdPlaintext`, `users`. Fetches no key. Answers whether or not sealing is on. |
| `{"mode": "seal" \| "strip", "after": "<uuid>", "users": 1..100}` | One page of users (default 10) through that mode, in user id order after `after`. `409 sealing_disabled` unless `CONTENT_SEALING_ENABLED` is `true`; `strip` also `409 strip_disabled` unless `MERGE_SNAPSHOT_STRIP_ENABLED` is `true`. |

## Steps

1. Nick approves the run. The worker running in prod includes this change.
2. `{"dry_run": true}`. On 2026-10-24 that is `rows` 14 and `holdPlaintext` 14, and `needSeal` about 12
   (the old-shape rows; the dry run is the authority).
3. `{"mode": "seal"}` until `next` is null. Every `refused` and `keyFailures` count must be 0; a
   nonzero one stops the run for a look (codes only, never content).
4. `{"dry_run": true}`: `needSeal` 0.
5. Encrypt backfill dry run, then a page if `part_merge_history` is pending: every `snapshot_enc` is
   resealed from the sealed-form snapshot.
6. **After M2b's `undo_merge` is live and Nick gives the go**: release the worker with
   `MERGE_SNAPSHOT_STRIP_ENABLED=true` in `aws/runtime.json` (deploy.mjs refuses any other value),
   then `{"mode": "strip"}` until `next` is null, refusals 0. Release again without the flag after.
7. `{"dry_run": true}`: `holdPlaintext` 0, and the count below returns 0.

## The count M3 waits for

M3 drops `snapshot_enc` only when this returns 0 on prod (any plaintext content key present in any
nested row, whatever its value):

```sql
select count(*) from public.part_merge_history h
 where jsonb_typeof(h.snapshot) = 'object' and (
       h.snapshot -> 'primary'   ?| array['name','name_aliases','description','summary','triggers','beliefs','embedding_1024','canonical_name']
    or h.snapshot -> 'secondary' ?| array['name','name_aliases','description','summary','triggers','beliefs','embedding_1024','canonical_name']
    or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(h.snapshot -> 'entry_parts') = 'array'
                                                       then h.snapshot -> 'entry_parts' else '[]'::jsonb end) e
                where e ?| array['name','quote','sentiment'])
    or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(h.snapshot -> 'relationships') = 'array'
                                                       then h.snapshot -> 'relationships' else '[]'::jsonb end) e
                where e ?| array['evidence']));
```

The key lists are `plaintextKeys()` in `merge-snapshot-backfill.ts`, from `SEALED_TABLES`. If a
sealed column is added to `parts`, `entry_parts` or `part_relationships`, update this query with it.

## What M2b must change in `undo_merge`

A stripped snapshot has no `name`, `canonical_name`, `description`, `name_aliases`, `triggers` or
`beliefs` in plaintext. Since 20261025000150 the name columns are nullable (a CHECK requires a name
in some form), but `undo_merge` today still cannot restore one:

- step 1 sets the survivor's `name = s.name` and `canonical_name = s.canonical_name`, both null.
  The snapshot's `name_bidx` equals the survivor's byte for byte (deterministic under one key), so
  under `app.sealed_write` seal-guard rule A sees `canonical_name` changed with no dependent
  rewritten and nulls `name_bidx`. The row then holds no name form: `parts_name_present`, 23514;
- step 2 re-inserts the secondary with `select *`, which restores its sealed forms as they are;
- steps 3 and 4 re-insert `entry_parts` and `relationships` the same way (their content columns are
  nullable, so those restore sealed-only).

M2b's `undo_merge` must restore the sealed name forms without that plaintext link reading as
changed (for instance, by not assigning `canonical_name` and `name` when the snapshot has no
plaintext keys, or by setting them with the sealed forms under a marker rule A honours). The vault
route (`POST /vault/v1/part-merges/:id/undo`, GOO-1136 PR4 with `p_name_bidxs`) calls the same SQL.
Strip stays switched off until then.
