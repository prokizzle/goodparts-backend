# 032 — Delete a single entry everywhere, and check that it is gone

**Status: Accepted 2026-10-08 (GOO-1040 v1). PR 1 of 3: backend SQL. PR 2 is the worker's epoch
fence and resynthesis handler; PR 3 is the app and web.**

## Context

Until GOO-1040 GoodParts could only delete all of its data (`delete_app_data`) or the whole
account. An entry leaves copies of itself in places its foreign keys do not reach: insight text
(`[entry:<id>]` tokens), part suggestion evidence, prompt payloads (`quote_back` snippets), part
merge snapshots, relationship text, and the user-keyed synthesis (part and person summaries,
memory, the forecast), none of which records which entries it read. A plain `delete from
entries` would leave all of that, and the insight floor trigger only expires insights, which keep
their text.

## Decision

Two phases, so the audio is never removed under an entry that then stays for a reason a check
could have caught first:

1. **`begin_entry_delete(id)`** takes the account lock and refuses `entry_not_found` (another
   account's entry reads the same), `entry_already_deleted` and `entry_in_flight` (a running job;
   for a terminal entry a pending job or a live queue message; any other non-terminal status). A
   take parked by a GoodParts collection withdrawal (`received`, or `transcribing` and never
   submitted to the provider, its job released to `pending`) is not in flight: no worker runs it
   while the withdrawal stands, and the delete purges any message still queued for it. Once begun it
   stays deletable after a reinstatement (see *Parked takes*). Otherwise it stamps
   `entries.deleting_at` and registers the entry's provider transcript in `deletion_register`,
   and commits. It returns the audio object key, or `audio_path` for a take admitted before
   `audio_object_key` existed (20260724000008, not backfilled). The stamp blocks every status change (trigger), and the named refusal
   `entry_deleting` comes first from `submit_entry`, `submit_audio_entry` and `reanalyze_entry`.
   The registration is the one write that outlives a later refusal or a cancel: the drain erases
   the vendor copy either way.
2. **The app removes the `entry-audio` object** under the owner's RLS. Restrictive policies
   refuse a token carrying `client_id` (GOO-629) any delete or update of an `entry-audio` object,
   so the connector can neither delete nor move nor overwrite a recording. A take recorded under an
   anonymous session and re-owned by `claim_anonymous_data` keeps its recording under the
   anonymous uid's prefix, which the owner's RLS cannot delete. `delete_entry` cannot delete it in
   SQL either: Storage refuses a direct delete from `storage.objects` (`storage.protect_delete`,
   42501), and forcing one would orphan the blob. So `delete_entry` registers that object (and
   only an object under another prefix) in `deletion_register`, anchored to the entry, inside its
   transaction; the drain erases it through the Storage API. The re-read does not count it, and the
   answer reports the audio `requested_unconfirmed` until the drain confirms, `removed` after. A
   `kept` answer rolls the registration back with everything else.
3. **`delete_entry(id)`** runs one transaction: captures the part, person and relationship ids;
   deletes the insights that cite the entry (by evidence row or token, active or expired), the
   prompts built from it and every open enrich/gap_fill prompt, clears the prompts written from the
   parts it fed (see *Prompts*), its part suggestion evidence, its
   merge snapshot paths (and the snapshots' copies of the cleared text), its `llm_calls` rows and
   its queue messages; charges an enriched take the worker never charged; deletes the row (the
   link tables cascade); clears the relationship text, part and person summaries, part triggers
   and beliefs, and proven model-written part descriptions (with their embeddings) it may have
   fed; deletes the forecast, clears memory and stamps
   `memory.stale_since`, bumps `profiles.content_epoch`, and sends `{user_id, part_ids,
   person_ids, epoch}` to the `resynthesis` queue. Then it **re-reads every store in the same
   transaction**, `storage.objects` included. Any residue raises inside a `BEGIN … EXCEPTION`
   block: everything rolls back, the entry stays, and the answer is `outcome: 'kept'` naming what
   blocked it. Otherwise it writes the `entry_deletions` tombstone with `completed_at`. Provider
   copies never block it (amendment 4, below). For an entry already gone under a completed
   tombstone it runs the entry-scoped scrub alone (a late writer's residue): it does not sweep the
   account's open enrich/gap_fill prompts again, and it clears and requeues the synthesis only
   when it removed something that cites the entry (insights, prompts, part suggestions, merge
   snapshots), so a retried call cannot wipe synthesis rebuilt since.
4. **`verify_entry_deleted(id)`** re-reads after commit. It answers `deleted` only when a completed
   tombstone exists for the caller and the entry; an unknown id, or another account's, is
   `refused`, never removed. Residue then is `deleted_with_residue`, never `kept`: the entry row is
   already gone. The app runs `delete_entry` once more (the scrub) and verifies again.

The tombstone holds the keys the take was submitted under (`client_submit_key`,
`audio_object_key`). `submit_entry` and `submit_audio_entry` refuse a replay with `entry_deleted`
under the key lock, **before** the failed, MCP and OAuth re-admit branches; without it the replay
lookup finds no row and admits the deleted take again as a new entry. For an old take the audio
key is its `audio_path`. The tombstone's report holds
per-artifact statuses and counts, never content. It has no client grant; `delete_app_data_goodparts`
deletes it, the `auth.users` cascade deletes it, and a claim re-owns it with the entries. The
claim also re-sends the anonymous account's queued `resynthesis` messages under the destination's
uid and content epoch, since the parts and persons they rebuild move with it.

Every RPC is GoodParts-only (`require_app('goodparts')`), refuses a disconnected and a live
connector token (`refuse_dead_connector`, `refuse_connector`), asserts the expected caller and takes
`lock_account_for_write`. `merge_persons` now takes the account lock too (rewritten in place), so
it cannot move an entry's person mentions, and copy a summary written from the entry onto another
person, while `delete_entry` runs.

### Owner decisions applied

- **Q1, reflections on later entries:** a reflection may paraphrase an earlier entry and records
  nothing that says which. A documented v1 gap, not cleared; the copy says "insights that cite it".
- **Q2 and amendment 2, `parts.description`:** kept unless provenance proves the model wrote it.
  `description_set_by` is not proof: 20260920000019 added it `NOT NULL DEFAULT 'model'`, labelling
  every older description 'model', and `merge_parts` had let the user write one before that. The
  proof is the new `parts.description_model_written_at`, stamped by the trigger
  `parts_track_description_provenance` when a description is written outside the correction, merge
  and claim RPCs (the worker's writes) and cleared by any other write. It is null for every row
  that existed before this migration, so those descriptions are kept. `propagate_person_rename`
  (a definer, so its writes would otherwise read as the model's) marks its parts update
  `app.description_provenance = 'carry'`, and a renamed person leaves each description's
  provenance as it was. `merge_parts`, `undo_merge` and the claim's fold move a description from
  one row to another; they mark their parts update `'inherit'` and set the marker of the row the
  text came from (the secondary's, the snapshot's, the folded part's), so a description the model
  wrote from the entry still reads as the model's after a merge, an undo or a sign-in. A user
  override or a user-owned side still clears it. The live update, the residue re-read and the merge-snapshot scrub use the
  same predicate. `frequency`, `first_seen`
  and `last_seen` are counters, not text, and are not recomputed.
- **Amendment 4, provider copies:** AssemblyAI residue never blocks or refuses the delete. A
  failed take's transcript is registered at begin for the `deletion_register` drain, and a begin
  on a row already registered and not yet erased resets its attempts, so the drain re-sends the
  idempotent DELETE even past its attempts ceiling; an upload stays registered as the worker
  wrote it. Each is reported `removed` once the drain confirmed its
  erase and `requested_unconfirmed` until then; `verify_entry_deleted` and the rescrub re-read
  that live, so the status turns `removed` without another delete. Never "cannot be erased".

- **Amendment 7, GOO-1026 compatibility:** the merge-snapshot scrub nulls the `<key>_enc`
  sibling of every key it nulls (a captured part's `summary` and proven `description`, a captured
  edge's `evidence`) when the sibling is present, and matches a snapshot that holds that text only
  as ciphertext, so it works before and after the columns are sealed. Whole `entry_parts` and
  `relationship_evidence` elements are removed, siblings included. `purge_pgmq_for_entry` and the
  queue re-reads walk `pgmq.list_queues()` (each queue's `q_` and `a_` table, quoted with `%I`), so
  a queue added later is covered with no change here **only if its messages name the entry by an
  `entry_id` key**. `seal_backfill` messages are `{table, id, user_id}`, so the purge and the
  queue re-read also match `{table: 'entries', id: <entry>}` (sixth review). Such a message is
  residue but holds no begin: sealing calls no vendor and writes nothing the delete reads. A
  message naming one of the entry's child rows (`entry_parts`, say) carries that row's id, not the
  entry's, and names nothing once the cascade removes the row; a producer that needs it purged with
  the entry must add `entry_id` to it.

- **Review findings (2026-10-08), what the entry fed beyond its live links:**
  - *Merge snapshots.* After `merge_parts`, the absorbed part and any edge the merge deleted exist
    only in `part_merge_history.snapshot`, and the entry's live links point at the survivor. So
    `delete_entry` reads the snapshots' own `entry_parts` and `relationship_evidence` elements for
    the entry **before** the scrub strips them, and adds the parts and edges they name to the ids it
    scrubs. A captured part loses its summary, its lists, and its proven description with the
    embedding computed from it (each `_enc` sibling too); a captured edge the entry fed loses its
    text. The residue re-read checks the same snapshot text (shared predicates
    `entry_delete_snapshot_part_has_text`, `entry_delete_snapshot_edge_fed`), so `undo_merge` after
    a delete restores none of it.
  - *Edges with no provenance.* `part_relationship_evidence` (GOO-952, 20261005000001) shipped with
    no backfill, so an edge whose text a mapping run wrote before 2026-10-05 has no evidence rows
    and nothing says which entries it read. **Choice:** on every such edge touching a part the entry
    mentioned, the text is cleared and the edge kept (with any user verdict). Clearing is the
    conservative side for content the entry may have written; keeping the edge keeps structure the
    user may have acted on; mapping and resynthesis write the text again from what is left. An edge
    whose evidence rows name only other entries keeps its text.
  - *Part suggestions and part lists.* A suggestion's description, triggers and beliefs are the
    model's merged reading of every entry it drew on (suggest-parts `mergeDraft`), so the text one
    entry fed cannot be separated. An **open** suggestion that drew on the entry is deleted
    whatever else it drew on (a batch still running writes it again from its other pages; a
    settled one does not, and the next import suggests the part afresh). A **dismissed** one is
    deleted too: its name is the model's reading as well ("Rusher" may come from this entry alone),
    and its "no" is read only inside its own run, where a batch still going may offer the part
    again. A **confirmed** one is kept, for the part it made, without the entry's evidence and with
    its model text cleared; its name is the one the user accepted, and the part carries it anyway. A part's `triggers` and `beliefs` are cleared on the parts the entry
    mentioned. Same provenance rule as the description, but the lists need no marker: no client
    role holds INSERT or UPDATE on them, and every definer that writes them carries model-extracted
    lists (`confirm_part_suggestion`, the worker's `linkToConfirmed`, merge, claim, undo). The
    review test pins both facts, so a user-authored path cannot appear unnoticed.
  - *Embeddings.* When the description is cleared, `embedding_1024` and `embedding_1024_hash` go
    with it: they were computed from name and description.
  - *Parked takes.* See step 1. `reinstate_account_processing` skips a take under a begun delete
    (its status is frozen, so a re-driven run would fail on its first write) and retires the
    messages still queued for it, and `cancel_entry_delete` re-drives it if the delete is called
    off after the reinstatement. A worker that leased a delivery before the reinstatement retired
    it is refused the claim (`pipeline_jobs_refuse_claim_while_deleting` skips a job's move into
    `running` while its entry is stamped; the worker reports `skipped` and retires the message).
    With no running job and its status frozen, a stamped parked take is not in flight whether or
    not the withdrawal still stands, so `delete_entry` takes it after a reinstatement too.
    `claimJob`'s `UPDATE ... FROM entries` takes no lock on the entry row, so `begin_entry_delete`
    also locks the job row (entries, then jobs) before it reads the blocker: a racing claim either
    commits first and the blocker refuses it as in flight, or waits and its trigger reads the
    stamp. The recovery sweeps never write the status of an entry under a begun delete: that write
    would raise `entry_deleting` and abort the whole pass for every account it locked. So the
    statements that fail a take (the cap in `reconcile_abandoned_pipeline_jobs` and
    `recover_unsubmitted_transcriptions`, and `reconcile_stuck_transcriptions`) skip
    `entries.deleting_at`, while their requeues keep their reach, past the cap too: a job left
    `running` under a begun delete is released to `pending`, after which `delete_entry` takes the
    take or `cancel_entry_delete` re-drives it.
  - *Worker writes outside a claim (PR2).* `failEntryAndJob` on the withdrawn `unrecoverable`
    transcription path and on both delivery-ceiling paths, and a late provider completion for a
    take the stuck sweep timed out, still write the status of a stamped entry and are refused with
    `entry_deleting`; the message or webhook is redelivered until `delete_entry` purges the entry.
    The worker change that reads a begun delete as a stale delivery, and keeps
    `reserveTranscriptionSubmission` from sending a stamped take to the provider, ships with PR2.
  - *Edge text and the re-read.* The live edges whose text is cleared are the same set the residue
    re-read checks: those with the entry's evidence, those with no provenance touching its parts,
    and those a merge snapshot names with its evidence. A narrower clear would leave an edge the
    re-read counts, and the delete would answer `kept` forever.
  - *Lock order.* `rename_person` locked the person row and then the entries naming the person;
    `delete_entry` locks the entry and then the persons it mentions. It now takes the account lock
    first, as `merge_persons` does, and a structural test holds each of them to lock the account
    before any row.

- **Prompts (fifth review, 2026-10-09).** A prompt's text can come from an entry it is not keyed
  to. detect-rename-candidates writes `suggestedName` and `reason` (and the suggestion into the
  text) from a part's newest quotes in any entry; detect-duplicates writes `reason` from both
  parts' descriptions, summaries, beliefs and triggers; each stores `entryId` = the entry whose run
  asked. suggest-prompts writes enrich and gap_fill text from the part and person summaries.
  - *Part rename and disambiguate prompts* naming a part the delete scrubs, in either slot: the
    open ones are deleted, and the next pass asks again from what is left. A settled one
    (answered, dismissed, expired) is the user's answer, which GOO-939 reads as a marker
    (`loadSettledRenameTargets`, `loadSettledPairKeys`), so it is kept with its text replaced by
    `private.entry_delete_cleared_prompt_text()` and `reason` and `suggestedName` removed. A
    settled rename or disambiguate prompt keyed to the entry itself is kept the same way and loses
    the key (it was deleted before, which dropped the marker and let the question come back). The
    residue re-read counts one still open or still holding that text.
  - *Settled enrich and gap_fill prompts* keep their row and status with the neutral text and no
    payload (strictest reading: suggest-prompts reads answered and dismissed ones back into its
    ALREADY ASKED block, and they go out in exports). Two are left as they are: the prompt the
    entry answered (below), and a role-category gap question, whose text is a fixed sentence from
    the pool (`roleCategoryGap.ts`) and whose payload names only the category; suggest-prompts
    reads both to avoid repeating it. Cost: the ALREADY ASKED history loses its wording, so
    suggest-prompts may ask a question like a cleared one again. Inside the delete the re-read
    counts one still holding its text; `delete_entry` names the prompts the entry answered, since
    their `answered_entry_id` is already null when it reads.
  - *Person disambiguate prompts* are not touched: detect-person-duplicates writes `reason` from
    the two names and relationships, which the persons keep anyway (GOO-1041).

- **Sixth review (2026-10-09).**
  - *Person valence.* `persons.valence` is the model's reading of how the speaker felt about the
    person in one entry (detect-persons), and `reconcile_person` keeps the newest non-null reading
    with nothing recording which entry gave it. `delete_entry` nulls `valence` and `valence_enc` on
    every person the entry mentioned, and the residue re-read counts one left
    (`person_summaries`). Resynthesis does not rewrite it; the next mention carrying one sets it
    again, so the Warm or Tense label is absent until then. Recomputing it from the remaining
    mentions would need a valence stored per mention, which there is not.
  - *Snapshot edges only the entry backed.* The live rule deletes an edge left with no evidence
    when the entry's evidence was what it had, unless the user gave it a verdict. A merge snapshot
    kept such an edge with its text cleared, and `undo_merge` re-inserts every snapshot edge, so the
    edge came back with no provenance and every later delete read it as an edge written before
    GOO-952. The scrub now drops from the snapshot an edge with no user verdict whose only
    `relationship_evidence` elements there are the entry's (`entry_delete_snapshot_edge_unbacked`),
    and the residue re-read counts one left. The ids it tests are the edges those elements named,
    read before the strip; the test reads the other elements only, so the scrub and the re-read
    agree. An edge with other evidence, a verdict, or no evidence elements at all stays, text
    cleared.
  - *Open prompts at the re-read.* Inside the delete, the re-read also counts an open enrich or
    gap_fill prompt other than a role-category gap question: the scrub deleted every one, so one
    present then was written by a concurrent suggest-prompts run (it takes no account lock) from
    the summaries the entry fed. The delete answers `kept` and can be retried. `verify_entry_deleted`
    does not count them: after commit they are the next run's.
  - *Failed takes the provider never saw.* A failed take with no transcript and no transcript id is
    deletable, so begin hands the app its recording too. If the delete is then called off,
    `cancel_entry_delete` clears its `audio_path` when the object is gone, leaving its status and
    job, and `reanalyze_entry` sends an untranscribed take back to transcription only while the
    object at `audio_path` is in `storage.objects`; otherwise Retry starts at `entry_pipeline`,
    which fails a take with no transcript at once. Either closes the 3 h 20 min loop; the second
    covers every Retry, whatever removed the object.

- **Seventh review (2026-10-09).**
  - *Links removed while the entry stays.* analyze's crisis branch deletes the entry's
    `entry_parts` rows on a later generation (GOO-659) after an earlier generation wrote a part's
    summary, triggers, beliefs and description from it; a re-run that no longer names the part, a
    merge and a user unlinking it remove a link the same way. The part kept that text and nothing
    linked it to the entry, so the delete never scrubbed it, and a part the entry alone created
    survived whole. `entry_part_unlinks` now keeps each removed (entry, part) pair (a statement
    trigger on `entry_parts`; a link removed with its entry or its part records nothing), and
    `delete_entry` scrubs those parts with the linked ones. The pairs go with their entry by
    cascade. Not covered: links removed before this migration (nothing recorded them).
  - *Sealed-only prompts at the re-read.* The residue re-read counts a settled rename or
    disambiguate prompt on a scrubbed part, and a settled enrich or gap_fill prompt, that still
    holds `text_enc` or `payload_enc`, the same predicates the scrub matches.

- **Eighth review (2026-10-09).**
  - *An unlinked part merged or folded away.* The pair used to cascade with its part. When the
    unlinked part was then the secondary of `merge_parts`, the survivor took its model
    description, triggers and beliefs, the snapshot kept it whole, the pair went with it, and the
    delete scrubbed neither yet answered `deleted`; an undo brought the part back with the
    entry's text. A claim's fold lost the pair the same way. The pair now outlives its part (no
    foreign key to `parts`; it goes with its entry), so the snapshot's secondary and a part an
    undo restores under the same id stay named, and `merge_parts` and the claim's fold record the
    same pair for the survivor before the absorbed row goes. An undo leaves the survivor's pair,
    so a later delete also clears the survivor's own text, which resynthesis writes again.

- **Ninth review (2026-10-09).**
  - *A settled prompt another entry answered.* The neutralising of settled enrich and gap_fill
    prompts reached every one in the account, so deleting X cleared the prompt a kept entry Y
    answered, and Y's analyze or reanalyze (`loadPromptContext`, through `entries.prompt_id`) then
    told the model "This question was cleared...". A prompt any other entry points at through
    `entries.prompt_id` is now left as it is, and the re-read inside the delete spares it the same
    way. Settled rename and disambiguate prompts can be pointed at too: `submit_entry` and
    `submit_audio_entry` take any open prompt of the caller's, and bundles before
    `RECORD_ANSWERABLE_PROMPT_TYPES` offered rename prompts for recording. One a live entry
    answered keeps only its text (and the sealed copy of it), which is all `loadPromptContext`
    reads besides `target_kind` and `target_id`; its `reason` and `suggestedName` are removed like
    any other's, and one keyed to the deleted entry also loses that key, so the plain re-read and
    `verify_entry_deleted` still find nothing. The prompt the deleted entry itself points at is not
    "another entry's" and is cleared as usual. Cost: a rename prompt keyed to the deleted entry
    came from that entry's own detect run (`entryId` is the entry whose run asked), so its text,
    which carries the suggested name, may be drawn from the deleted entry's quotes, and a
    disambiguate prompt's text may draw on summaries it fed. What remains of either is that text
    alone; the model's `reason` and `suggestedName` are gone. The kept entry's own context wins.
  - *The post-enrichment re-send before PR 2.* See *Post-enrichment after a cancel*: until the
    PR 2 worker deploys, the delivery a cancel re-sends has already run once.

- **Tenth review (2026-10-09).**
  - *Unlinked parts on a cancel.* `cancel_entry_delete` queued a rebuild of the parts the entry
    still linked only, so a part whose link was removed while the entry stayed (the
    `entry_part_unlinks` pairs `delete_entry` already reads) kept a summary built without the
    entry. It now passes the union of both, and queues whenever either is non-empty, so a failed
    take whose only trace is an unlink gets its rebuild too. Persons keep no unlink record, so their
    set is unchanged.
  - *Search under a begun delete.* `search_entries_1024` (20261001000002) is redefined with
    `e.deleting_at is null`, signature, invoker security and grant unchanged: an entry under a
    begun delete is never ranked or returned, and comes back after a cancel.
  - *Hiding stamped rows from every client read: considered, left out of PR 1.* An RLS predicate
    on `entries` (or a view in front of it) would hide `deleting_at` rows from all client reads at
    once. The known readers get explicit `deleting_at is null` filters instead:
    - PR 1 (here): `search_entries_1024`.
    - PR 2: the `recall-answer` evidence read, the `suggest-part-names` quotes read (through its
      `entries!inner` embed), and in goodparts-web `journalEntries` (the connector's one door into
      `entries`, so `nonLetterIdsAmong` too) and `readPersonHistory`. The text derived from such an
      entry, outside the worker (twelfth review): `recall-answer` drops an inline entry under a
      begun delete by an id-only read, and on both paths sends no part summary while any delete is
      begun on the account; `suggest-part-names` sends no model-proven description then; and the
      connector drops an insight citing such an entry and, while any is begun, withholds part
      summaries, model-proven descriptions and targeted prompts. These readers cannot see which
      parts the entry fed (`entry_part_unlinks` has no client grant), so they withhold under any
      begun delete, as the worker does for the memory text.
    - PR 3, in goodparts-web's `letter-privacy.ts`: `letterAppearances`' ordinary-appearances read
      (`entries!inner(created_at)`) filters `entries.deleting_at`, so a roster row's first or last
      date is never that of an entry under a begun delete, and a row it alone shares with a letter
      is letter-only. Its letter read keeps such a letter, which only withholds more. A second
      read finds a row's appearances in such entries (letters excluded, so none counts twice) and
      withholds the row as it would a letter's: its description and summary, its count and dates
      from the rest, and targeted prompts about it. Insights need no per-entry lookup: PR 2's
      `deleteBegun` already withholds every insight while any delete is begun. A `kept` stamp has
      no end until the owner retries, so these reads cannot wait for the delete to finish.
    - Unfiltered on purpose, in goodparts-web: `letterIdsAmong` and `earliestLetterAt` read
      letters only and return ids or a date that widen what the connector withholds, so a letter
      under a begun delete only withholds more.
    - Unfiltered on purpose, PR 3: the app's own reads (`loadEntries`, `loadMoreEntries`, the
      entry screen's reads and the realtime seed). The app keeps showing an entry under a begun
      delete: a `kept` answer leaves the stamp so the delete can be retried, and an owed cancel is
      lost on a relaunch, so a hidden stamped entry could not be reached, retried or cancelled
      from the app. The app's search filters what it loaded and never calls
      `search_entries_1024`; Ask your journal goes through `recall-answer`, which PR 2 filters
      (app decision 038).

    A blanket RLS change would affect every client read path at once, and wants its own review.

### What stays, on purpose

- Trial and entry accounting: `profiles.trial_entries_used`, `rate_limits` and
  `entry_imports.entry_count` are never handed back. An enriched take the worker never charged
  (`chargeTrialOnce` failed and is not retried, or an older claim merged it uncharged) is charged
  by `delete_entry` under the account lock, exactly as `chargeTrialOnce` would, rather than
  refused: a refusal there would hold the entry forever.
- The parts and people the entry mentioned (GOO-1041 is the review step), relationship edges a
  user gave a verdict to and edges with no provenance (their evidence text is cleared), and
  confirmed part suggestions (their model text is cleared).
- A person's relationship label and name (GOO-1041), but not its valence (*Sixth review*).
- The prompt the entry answered: it was written before the entry and quotes nothing; its
  `answered_entry_id` is set null by its own key. A settled prompt another entry answered
  (`entries.prompt_id`) also stays as it is, as that entry's context (*Ninth review*; a rename or
  disambiguate one keeps only its text). Settled rename and disambiguate prompts stay as
  GOO-939 markers, with neutral text (*Prompts*); role-category gap questions stay as written.
- A completed take's provider transcript: its id is cleared and the copy erased when the
  transcript is written, so nothing is left to re-check (`erased_at_processing`).

### 24h stamp backstop

PR 2's worker defers all model work for an account while any of its entries is stamped, so a stamp
nobody finishes or cancels (the app killed between `begin_entry_delete` and `delete_entry`, a
`kept` answer never retried, a user who never opens the app again to let its launch sweep run)
would hold the account's processing indefinitely. `*_entry_delete_stamp_backstop.sql` bounds that.

- **Path.** `cancel_entry_delete`'s body moved, unchanged, into `private.cancel_entry_delete_for(uid,
  entry)`; the RPC keeps its checks, signature, grants and answers and calls it. The sweep
  `private.expire_entry_delete_stamps(p_limit default 50)` cancels each stamp older than
  `private.entry_delete_stamp_backstop_age()` (24 hours, the one place it is written) through that
  same body, so a backstop cancel and a user's cancel cannot diverge: epoch bump, memory stale,
  resynthesis of the entry's parts and persons, the held post-enrichment re-sent, a parked take
  failed or re-driven.
- **Locking.** Each account is taken with `try_lock_account_for_write` (GOO-685), never waited on:
  an account `begin_entry_delete`, `delete_entry` or a claim holds is skipped this run, so the sweep
  cannot deadlock with them or cancel under a running `delete_entry`. Under the lock it reads the
  stamp again and skips an entry deleted or cancelled meanwhile. Account, then entry row, as
  begin takes them. Each cancel runs in its own subtransaction: one that fails rolls back alone.
  The account lock is taken outside that subtransaction (a rolled-back subtransaction releases the
  locks taken inside it), so it is still held when the failure is recorded and no `delete_entry`
  can remove the entry in between; the failure marker
  (`private.record_entry_delete_backstop_failure`) records nothing for a gone entry and never raises,
  so one entry cannot abort the run and roll back the cancels before it.
- **Grace after a re-begin.** `begin_entry_delete` keeps the first stamp, so a user who begins
  again on a stamp already past 24 hours would be cancelled while the app removes the audio and
  calls `delete_entry`. The trigger `entries_record_delete_begin` (AFTER UPDATE OF `deleting_at`;
  begin and cancel are the only statements that set it, and begin's SET names it even when it keeps
  the stamp) records each begin in `private.entry_delete_begins`, and the sweep also waits until
  an hour after the latest begin (`private.entry_delete_stamp_backstop_grace()`). The 24 hours
  still count from the first begin.
- **Absolute cap.** The grace alone would let repeated begins hold the account forever: the app's
  launch sweep re-begins on every launch, so an app relaunched hourly would never be swept. 48 hours
  after the first begin (`private.entry_delete_stamp_backstop_cap()`, defined beside the 24 h age)
  the stamp is cancelled whatever later begins came; the grace holds only before the cap. One
  predicate, `private.entry_delete_stamp_due`, decides for the scan and for the re-read under the
  lock. **An account is held at most 48 hours plus one sweep interval (15 minutes)**, longer only
  while its account stays busy at every run or its cancel keeps failing.
- **Bound.** Oldest stamps first, at most 50 cancels attempted a run, every 15 minutes
  (`expire-entry-delete-stamps`,
  its own pg_cron job rather than a step of `reconcile-abandoned-pipeline-jobs`: a cron command is
  one transaction, and pipeline recovery for every account must not roll back with it). A stamp is
  cancelled 24 h to 24 h 15 min after begin, later only when its account stays busy or the user
  began again within the hour (before the cap). A cancel that fails is recorded against the entry,
  which then waits an hour before it is tried again, so it cannot hold newer stamps back run after
  run. The deferral applies past the cap too: it paces retries of a failing cancel, and does not
  move the bound for a cancel that works. `p_limit` caps the cancels attempted, not the candidates
  read: the scan goes on past busy accounts and gone entries in due order, up to `p_limit * 40`
  candidates (2000 at the default), so a busy head cannot starve the stamps behind it. 40 because
  an account is busy only while a writer holds it (milliseconds to seconds), so 2000 due stamps of
  busy accounts at one instant would need that many accounts writing at once, each with a stamp
  over a day old, while a busy or gone candidate costs one try-lock or one indexed read. The
  account locks a run takes are held until it commits (each cancel milliseconds; a row wait is
  capped by the function's 5 s `lock_timeout`).
- **Counter.** A run that cleared, failed or found gone a stamp writes one
  `entry_delete_backstop_runs` row: `cleared`, `skipped_busy`, `skipped_gone`, `failed`,
  `invoked_by`; a run that only met busy accounts writes none. Every run, logged or not, drops rows
  older than 90 days. Never an entry or account id; RLS on, `service_role` reads. A failed cancel logs its
  SQLSTATE only.
- **Cost.** A user who leaves a begun delete for more than 24 hours and an hour finds it cancelled
  (`delete_entry` answers `delete_not_begun`) and begins again; past 48 hours that happens even to a
  user who began again within the hour.
- **Tests.** The steps after the scan are their own function, `private.expire_entry_delete_stamp`,
  so the test deletes an entry, or clears its stamp, after the scan and before the step, and sees
  `gone` (counted as `skipped_gone`) without error. An advisory lock is re-entrant within one
  session, so busy accounts are staged through the sweep's test-only `p_treat_as_busy` argument
  (no API role may execute the sweep; pg_cron passes nothing): 60 busy accounts ahead of one free
  due stamp, the scan cap, and the failed cancel that keeps its account lock are pinned
  (`delete_entry_stamp_backstop_review_test.sql`). The try-lock itself was checked by hand from a
  second session.
- **Ordering.** Ships after #961 (PR 1, whose migrations it follows) and before PR 3's migration
  granting `begin_entry_delete` to `authenticated`. Until that grant no client can stamp an entry,
  so the backstop has nothing to act on in production.

### Stamp ownership (GOO-1050, 2026-10-10)

App decision 038 accepted a race for v1: two phones delete one entry, and when either delete
fails, its `cancel_entry_delete` clears the stamp the other phone's delete still relies on.
`20261010000000_entry_delete_stamp_ownership.sql` makes the latest begin the stamp's owner.

- **The token.** `private.entry_delete_begins.stamp`, beside `begun_at`: the latest begin's token,
  gone with the row when the stamp is cleared. `record_entry_delete_begin` writes a fresh one on
  every begin, so every begin takes the stamp over, the one-argument begin included, whose token no
  caller holds. `deleting_at` keeps the first begin's time, so the backstop's 24 h and 48 h still
  count from it. Private: a phone holds only its own token.
- **Two overloads.** `begin_entry_delete(id, stamp)` runs the one-argument begin, then records
  the caller's token over the fresh one and answers it as `stamp`. A refusal records nothing.
  `cancel_entry_delete(id, stamp)` clears the stamp only while the token is the latest begin's;
  under another it answers `{outcome: 'cancelled', superseded: true}` and changes nothing, since the
  caller's stamp is gone either way. A stamp with no token (begun before GOO-1050) has no owner to
  protect, so any token cancels it.
- **`delete_entry` takes no token.** The first build refused a superseded delete as
  `delete_superseded`; PR #978's review showed that regresses on v1. The phone removes the
  recording from Storage before it calls `delete_entry`: A removes, B begins and takes the stamp
  over, A's delete is refused, then B cancels or fails, and a live entry is left without its
  recording. Every begin's intent is the delete, so whichever phone sends it first finishes it;
  the other's `delete_entry` re-scrubs, and its cancel finds nothing to keep. Blocking takeover
  once an owner is in its destructive phase was the alternative, at the cost of a phase marker set
  before Storage removal and one more round trip per delete. Ownership guards only the cancel, which
  is what the v1 race was: a stale cancel clearing a live delete's stamp.
- **The app makes the token.** It is a uuid the app creates before begin, so a begin whose answer
  was lost can still be cancelled under it. The server does not need to trust it: it orders one
  account's own attempts at one entry, and that account can clear its own stamp anyway.
- **Wrappers, not copies.** Each overload repeats the checks (app, connector, expected caller, the
  account lock), reads the token under the lock (`private.entry_delete_stamp_owner`, which also
  locks the entry row), then calls the one-argument form. The checks are re-entrant in one call.
  begin, cancel, `delete_entry` and the backstop all hold the account lock while they write the
  stamp, so the token read is the one the call acts under.
- **Compatibility.** A null token acts as the one-argument form. The one-argument forms stay
  unchanged for builds before GOO-1050, which ignore tokens and so keep v1's race and no more.
  The backstop ignores tokens too: a stamp past its age has no live owner. The migration merges
  before the OTA; a build that sends a token before it is applied gets `PGRST202` and sends the
  call again without it.
- **Tests.** `delete_entry_stamp_ownership_test.sql`: takeover, a superseded cancel, A removes, B
  begins, A deletes (the row is gone and B's delete and cancel keep nothing), the owner's cancel,
  the one-argument forms, a null token, a stamp with no token, the backstop's cancel and failure
  marker, the grants, and no `delete_entry` token overload. The surface pins (`app_rpc_matrix`,
  `client_grant_surface`, `definer_require_app_coverage`, `delete_entry_test`) list the two new
  signatures.

### Account delete provider status (GOO-1046, 2026-10-10)

The single-entry delete reports each provider copy's status; `delete_account` returned only the
count of outstanding `deletion_register` rows, so the account receipt could not say whether a
provider copy was still unconfirmed. `20261010002000_account_delete_provider_status.sql` adds:

- `private.account_delete_provider_statuses(uid)`: the account's `assemblyai_transcript` and
  `assemblyai_upload` register rows as `{provider_transcript, provider_upload}`, each
  `{status, count}`, a key only for a kind the account has rows of. `removed` once the drain
  confirmed every erase of that kind, `requested_unconfirmed` until then, as
  `entry_delete_provider_statuses` reads them. Rows a claim registered for an anonymous source sit
  under the destination uid, so they count.
- `public.delete_account(p_with_providers boolean)`: the no-argument form, then `{residue,
  providers}`, read after the delete so it includes what the delete registered. The register has no
  FK to `auth.users`, so the rows outlive the account. A wrapper, not a copy: it repeats the app
  guard (all four apps), the connector refusals, the expected caller and the account lock, which are
  re-entrant, then calls the no-argument form. The argument only selects the overload.
- The no-argument form stays for builds before GOO-1046; a build that sends the new form first
  gets `PGRST202` and falls back. Tests that read `delete_account`'s body by name now name the
  no-argument form (`pronargs = 0`). New pgTAP `delete_account_provider_status_test.sql`; the
  surface pins list `delete_account(boolean)` as account-wide and authenticated-only.

### The latest begin, read by the app (GOO-1052, 2026-10-10)

The app's launch sweep (app decision 038) re-runs a stamped entry's delete once the stamp is past a
10-minute grace, and cancels it if that is kept. It counted from `deleting_at`, the first begin's
time, so a kept delete the user began again on an old stamp was due at once, and the sweep cleared
the stamp the user had left to retry. `20261010004000_entry_delete_latest_begins.sql` adds
`public.entry_delete_latest_begins()`: `(entry_id, begun_at)` for each stamped entry of the caller's
account, from `private.entry_delete_begins`. The sweep's grace counts from the later of the two.

- **Why not re-stamp `deleting_at` on every begin.** The issue's first idea. `deleting_at` keeps
  the first begin on purpose (*Stamp ownership*): the 24-hour backstop and its 48-hour cap count
  from it, and an app relaunched hourly re-begins on every launch, so a moving `deleting_at` would
  never reach the cap. `begun_at` is already the latest begin's time, and the backstop's own
  one-hour grace counts from it; the app now reads the same column. Nothing about the backstop
  changes.
- **Why not on the phone alone.** A record of this phone's own begins would miss a relaunch within
  the grace and another phone's begin. The server has the time already.
- **Shape.** Ids and times only, no content. GoodParts only, never a connector, the expected
  caller asserted, authenticated only, as begin and cancel. A read, so no account lock.
- **Compatibility.** The migration merges before the OTA. A build that calls it first gets
  `PGRST202` and counts from `deleting_at`, as before.
- **Tests.** `delete_entry_latest_begins_test.sql`: an old stamp's latest begin, a re-begin moving
  it to now while `deleting_at` stays, another account's stamps and unstamped entries left out, a
  cancel dropping the entry, the grants. The surface pins (`app_rpc_matrix`,
  `client_grant_surface`, `definer_require_app_coverage`) list the new signature.

## PR 2: the worker (2026-10-08)

- **The fence.** A run reads `profiles.content_epoch` before it reads the journal; each write of
  text built from more than its own entry re-reads it under the account lock and throws
  `ContentEpochMovedError` (rolled back, nothing written) when it moved. The epoch checked is the
  one for the account whose lock the write holds: an epoch read for another account (the anonymous
  one, before a claim re-owned the entry) counts as moved. A post-enrichment run then stops and
  re-enqueues its entry, carrying `epoch_aborts`, visible at once. It is never dropped: each abort
  needs a delete that committed during the run, so the chain ends when the deletes stop. It is never
  delayed either: `begin_entry_delete` counts a delayed `q_post_enrichment` row as live, so a
  backoff kept the entry undeletable for the whole delay, restarted by each further delete
  elsewhere. An entry-pipeline stage is run again under the new epoch, read for the entry's current
  owner, for as long as the epoch really advanced, because the take being analysed is alive and
  must not fail for another entry's delete.
- **Resynthesis** has no triggering entry, so it fences on the account lock and the epoch alone.
  A moved epoch re-sends its message after a delay that doubles per abort (30 s to a 300 s cap),
  never retiring it unrun: nothing else re-derives a cleared description, triggers or beliefs. Its
  delay blocks no delete, since the message is account-level. Past the read_ct ceiling (which a
  redeploy or a lost lease raises too) it is re-sent as a fresh copy up to three times before it is
  retired with a Sentry warning naming the parts and persons left cleared.
  It re-derives a named part's cleared description only while it is still empty and the model's,
  and the part's triggers and beliefs only on a part a confirmed suggestion made (no other part
  ever had lists to lose). Its memory step uses the newest surviving take with no crisis signal as
  the latest entry (the newest take when every recent one has it), read after the rebuild, and
  synthesis skips a run whose entry is under a begun delete (begin moves no epoch, so only a fresh
  read keeps that take from the model). In the resynthesis that skip, and a crisis latest entry,
  throw instead of returning, so the rebuild is re-sent rather than retired with the memory blank. Person summaries are written in one
  fenced transaction per stage, not one per person. Each part is built on its own, and a step
  failure other than a moved epoch re-sends a copy naming only what failed, up to five times, held
  5, 10, 20, 40 and 60 minutes (over two hours, so a provider outage passes), before it is retired
  with a Sentry warning: a transient model error must not retire the only rebuild as done. A memory
  run due as `content_removed` whose reply has nothing usable records no run, so the cleared memory
  stays due rather than blank until the ordinary cadence; a reply with no summary counts as unusable
  whatever insights it kept when the memory has no text left to fall back on. A person with
  surviving mentions whose reply has no usable summary is re-sent the same way. A part step
  whose reply gives nothing for a needed field (no description where one is due, nothing at all, or
  no summary) throws the same way, so the part is re-sent rather than retired as done; empty lists
  in a reply that parsed are a usable reply, also for a part that needs only its lists (the quotes
  showed none); only a reply that did not parse is unusable there. The step infers "cleared" from an empty field with
  model provenance, so it also fills a model-owned description that was never written, or empty
  lists on a suggestion-linked part, on any delete or cancel that names the part.
  A run the gate drops while a collection withdrawal stands is retired with its part and person ids
  owed to the account, and re-sent once the withdrawal is lifted (*Owed resyntheses*, GOO-1048).
- **Insight evidence.** A new insight never cites an entry under a begun delete; re-validating an
  existing one still counts it, so a delete the user cancels expires no insight. `delete_entry`
  removes the insights that cite the entry it deletes.
- **Derived text under a begun delete.** What `delete_entry` would clear for the entry stays out of
  every model prompt while the delete is begun: a part's model-proven description and its summary,
  and a person's summary, for the parts and persons the entry links to (delete_entry's predicate:
  `entry_parts`, `entry_part_unlinks`, `entry_persons`), and the stored memory text under any begun
  delete. Every query that reads a part's description or summary into a prompt or an embedding
  reads it through `PROMPT_PART_DESCRIPTION` / `PROMPT_PART_SUMMARY` (begun-delete-text.ts): the
  corrections roster (so every stage that prepends it), detect-duplicates and its embedding text,
  detect-rename-candidates and its archetype embedding, reflect-entry and the reclassify pass
  (twelfth review); summarize-parts and suggest-prompts withhold the same text in code. A
  description withheld from detect-duplicates embeds the name alone, and the cache write (description
  unchanged) skips it. Only the prompt changes; nothing stored does. The memory prompt is a rolling
  update, so a run whose stored text is withheld is deferred, not sent: it records nothing and the
  account stays due (a rebuild throws `MemoryRebuildUnusableError` and is re-sent), and the finish
  or the cancel stamps `stale_since` and queues the rebuild. So a cancel loses nothing. The readers
  outside the worker that PR 2 filters, and those neither PR covers, are listed once, in the tenth
  review's *Hiding stamped rows from every client read*. The worker's `readRecallEvidence` has no runtime caller (its evals
  only); the live recall reader is the edge function.
- **Begun deletes in the worker.** Every status write that holds no claim adds `deleting_at is
  null` and reads a non-match as a stale delivery, retired or acked `ignored`. Except the withdrawn
  `unrecoverable` transcription path, whose message stays for redelivery: `delete_entry` purges it,
  and after a cancel (which fails a parked take with no audio key itself) the next delivery finds
  the take failed and retires it. Only up to the delivery ceiling: a begun delete never finished
  nor cancelled would bring it back every visibility timeout, so past `config.maxAttempts` it is
  retired.
- **Withdrawal confirmation and delayed resynthesis.** A resynthesis re-send can wait up to an
  hour under a pgmq delay, where the drain cannot drop it for a withdrawn account. The confirming
  pass deletes the account's copies no delivery has read (`read_ct = 0`) under the account lock,
  with the drain's Sentry warning, before its readiness check; a leased copy still holds the
  episode until its drain retires it.
- **Post-enrichment held under a begun delete.** The send stamped `post_enrichment_held_at` and
  `cancel_entry_delete` re-sends from it, so the worker skips the delivery and Sentry gets an
  `info` event, not a loss warning. The skip retires it only under the account lock, re-checking
  `deleting_at` (`retireUnderBegunDelete`): a cancel that commits between the worker's read and
  the retire counts the leased delivery as queued and sends none, so the worker then leaves it for
  redelivery, which runs it. A failed retire leaves it too. The entry-pipeline poison-age path
  retires a parked take's message the same way (twelfth review): the cancel's re-drive skips a take
  whose message is still queued, so a plain retire after a cancel left it `received` with nothing
  queued, and no sweep re-drives that state.
- **Admin passes.** The rename candidates' quotes and the reclassify-part-categories pass skip an
  entry under a begun delete like every other read; the part summary backfill writes through the
  account-scoped fence, re-reads each part after reading the epoch, and skips a part whose epoch
  moved.
- **Cancel.** `cancel_entry_delete` moves the epoch, stamps `memory.stale_since` with its text kept
  and queues a resynthesis for the entry's parts and persons, possibly none. The parts are
  `delete_entry`'s set (tenth review): the live links and the `entry_part_unlinks` pairs, so a part
  unlinked while the entry stayed is re-summarised with the entry back, as after a delete. The handler runs it as
  after a delete: no field is cleared, so nothing the delete would have cleared is re-derived (a
  model-owned field that was already empty is filled, as above), and the summaries, forecast and
  memory are rebuilt with the entry back. A run that read the journal while the delete was begun
  aborts its write and re-sends.
- **Seal guard (GOO-1026).** The worker writes plaintext only and never `key_version`, so
  `seal_guard_partial_reseal` cannot fire; rule A nulls a sealed copy its plaintext write replaces,
  as for every other expand writer. The re-derivation treats a field with a sealed copy as filled,
  in the read and in the write predicate, so rule A never discards one. The worker reads plaintext
  only, as main's does: no expand writer leaves a row sealed-only for the columns it reads.

### Option (b): one account-wide gate (2026-10-09)

Withholding derived text entry by entry, reader by reader, kept leaking: review rounds found 4, 7,
6 and 11 new paths. It is replaced by one rule: **while any entry on an account has `deleting_at`
set, nothing model-derived is made or shown for that account.** This supersedes *Derived text
under a begun delete* above, and the memory deferral it describes.

- **Worker: defer, never process, never drop.** `entry_pipeline`, `post_enrichment`,
  `seed_prompts` and `resynthesis` check the account when a message starts
  (`account-delete-gate.ts`). Under a begun delete the message is re-sent unchanged, held 60 s,
  in the transaction that retires it (`handOffMessage`), so its `read_ct` starts again and no
  delivery ceiling or poison path counts the wait. A failed check or re-send leaves the lease for
  redelivery. A message for the stamped entry itself is not deferred: its own handling already does
  no model work for it (the held `post_enrichment` is retired for the cancel to re-send, a claim of
  its job is refused), and a deferred copy would be the live message `delete_entry` refuses as in
  flight. Transcription is not gated: the provider gets that take's own audio, nothing derived from
  another entry, and its `entry_pipeline` message is gated. The admin reclassify and part-summary
  backfill passes skip every part of an account with a begun delete.
- **A begin during a run.** Begin moves no epoch, so the write fence now also refuses under any
  begun delete (`DeleteBegunError`, a moved-epoch subclass, checked in the same read as the epoch
  and ahead of it). Post-enrichment re-enqueues its entry and resynthesis re-sends, as for a moved
  epoch, and the next delivery meets the gate. The entry pipeline does not run the stage again: it
  releases the claimed job to `pending`, puts the entry back at `received` and re-sends, through
  the withdrawal park (`parkWithdrawnMessage`), so the live take is neither failed nor reaped by the
  recovery sweeps, which only read `running` jobs.
- **Every model call.** A run that passed the gate keeps calling the model until its next fenced
  write, so `chat()` and `embed()` made for an account (llmContext's user) re-check it first and
  throw `DeleteBegunError` (`model-gate.ts`), failing closed on a failed read. The admin reclassify
  pass re-reads each part with the account check, makes its call for the part's account, and both
  its writes refuse under a begun delete. A resynthesis memory step whose latest take came under a
  begun delete throws `DeleteBegunError` too, so it is re-sent without spending a step retry.
  Left as is: seed prompts write without the fence (they read no journal), and cleanup's own write
  is unfenced (its model call is gated, and the re-run overwrites it).
- **Ceiling and alert.** A message deferred for 30 minutes (`DELETE_GATE_ALERT_AFTER_MS`) sends one
  Sentry warning per message chain (`account-delete-gate-stuck`, queue and message id only; the
  re-send carries `deferred_since` and `delete_gate_alerted`), and is still deferred: the alert
  never lets work through. The clock starts at the later of the chain's first deferral and the
  account's earliest current stamp, so a chain held by an earlier, resolved delete starts again.
  A healthy delete takes seconds; 30 minutes is far past that and still
  surfaces a held account the same day. The account is found from the stamp
  (`entries.deleting_at < now() - interval '30 minutes'`).
- **Readers outside the worker.** While a delete is begun on the account, recall-answer sends
  nothing and answers `thin` (inline and legacy, checked before any content read);
  suggest-part-names sends no part description (quotes are raw and stay); the ChatGPT connector
  returns no part description or summary, no insight and no targeted prompt. Each reply has the
  shape it has when there is nothing; no copy changed. A failed check fails closed. Entries under
  a begun delete stay out of every entries read, as before. The connector checks after its read,
  so a begin that commits meanwhile is seen; an edge function's check can still miss a begin that
  lands during its model call (milliseconds). Part names, role categories and relationship labels
  are not withheld: `delete_entry` keeps them too (see *What stays*). An inline suggest-part-names
  quote carries no entry id, so the app must leave out a stamped entry's quotes (GOO-1033).
- **Cost.** All model work for the account waits for the delete to finish or be cancelled. A
  deferred `post_enrichment` is a live message for its own entry, so that entry is refused
  `entry_in_flight` by `begin_entry_delete` until the first delete resolves. If the entry
  pipeline's release fails (a throw, or a claim re-owned the entry mid-run), the job stays
  `running` and the sweep recovers it after 15 minutes, using one of its three recoveries, as on
  the withdrawn path.
- **A kept stamp holds the account.** `kept` keeps the stamp for a retry, and the gate holds the
  account's model work for as long as it stands. The app (PR 3, as of `024ec31a`) does not
  guarantee that a stamp is retried or cancelled: owed cancels live in memory only
  (`entryDeleteOwedCancels.ts`) and are lost on relaunch; nothing at launch lists the account's
  stamped entries; `kept` is left until the user deletes again by hand. A stamp left by `kept`, by
  an app killed between begin and delete, or on another device holds the account indefinitely
  (the 30-minute alert fires). PR 3 must resolve stamps at launch, or the backend must time them
  out, before begin gets its client grant.
- **Follow-ups.** GOO-1048 (done, *Owed resyntheses*): re-send a resynthesis dropped while a
  collection withdrawal stands. GOO-1049 (done, *Cleared fields*): `delete_entry` records the fields
  it cleared, as an audit trail; withholding stays account-wide (Nick, 2026-10-11).

### Cleared fields (GOO-1049, 2026-10-11)

`delete_entry` recorded only counts of what it cleared, so nothing could say which part lost which
field. `20261011000000_entry_delete_cleared_fields.sql` restates its body (unchanged otherwise; no
later migration had rewritten it) so the tombstone's report carries `cleared`: ids and field names,
never content.

- `parts`: `[{id, fields}]`, fields from `summary`, `description` (model-written only),
  `triggers`, `beliefs`. `persons`: `[{id, fields}]` from `summary`, `valence`. `relationships`:
  the ids whose evidence text was cleared. `memory` and `forecast`: whether a row was cleared.
- Each part's and person's fields are read under the account lock just before the update that
  clears them, by that update's own tests, so a field is listed only when it held text. The
  relationship ids come from the update's `returning`.
- The client's answer is unchanged. **The record is an audit trail only** (Nick, 2026-10-11): it
  is not used for per-field withholding, and *Option (b)*, the account-wide hold while any delete
  is begun, stays. (b) replaced per-field withholding after review rounds kept finding leaks, and a
  narrower rule would reopen that.
- Tests: `delete_entry_cleared_fields_test.sql` (listed fields, an empty part and person left out,
  the user's description never listed, no content in the report, the answer unchanged).

### Owed resyntheses (GOO-1048, 2026-10-11)

A resynthesis the worker drops under a GoodParts collection withdrawal (rebuilding is new
collection) was gone for good: a cleared part's description, triggers and beliefs, and the
summaries, stayed empty until a later entry named them. It cannot wait in its queue instead, since
confirming a withdrawal waits until the account has nothing queued. So the drop now records what it
drops, and the worker re-sends it once the withdrawal is lifted.

- **The record.** `public.resynthesis_owed` (`20261010005000_resynthesis_owed.sql`): one row per
  account with the part and person ids owed. Ids only. Worker-only: RLS on, no policy, no client
  grant. It goes with the account (`on delete cascade`).
- **Both drops owe.** The drain's drop (`processResynthesis`, outcome `parked`) deletes the message
  and upserts the ids in one transaction (`parkResynthesis`), so a crash loses neither. The
  withdrawal confirming pass, which deletes an unread delayed copy under the account lock, owes its
  ids in the same transaction. The upsert merges in one statement, so two drops at once keep both.
- **The re-send.** `sweepOwedResynthesis`, on the poll loop once a minute, takes up to 25 accounts
  with no standing GoodParts collection withdrawal, oldest drop first, `for update skip locked`,
  and in one transaction deletes each row and sends one resynthesis with its ids. The handler then
  runs as for any delete: ids that no longer exist are skipped, and a withdrawal made again before
  the run is read drops it into a new row.
- **Bounded.** At most 200 part ids and 200 person ids a row. A row at the cap is reported to
  Sentry (`resynthesisOwedAtCap`), and ids past it are left to a later entry, as before.
- **Not carried by a claim.** A claimed anonymous source is deleted, and its row with it; the
  destination rebuilds those parts only when a later entry names them. `claim_covers_every_account_fk`
  lists the column as excluded with that reason. The export, per-app delete and retention guards
  list the table as operational.
- **Tests.** `resynthesis-owed.integration.test.ts` (the drain's park, the merge, the cap, the
  confirming pass's owe, release only after reinstatement, the cascade), `resynthesis_owed_test.sql`
  (RLS, grants, cascade), and the unit tests for the handler, the drain and the sweep's pacing.

### Delete a person (GOO-1041 PR A, 2026-10-11)

People could only be renamed, re-related or merged; a privacy request was the only way to remove
one. `20261011001000_delete_person.sql` adds `public.delete_person(id)`, which the app's v2 review
after a single-entry delete and the person screen call (Nick's decisions of 2026-10-11).

- **What goes.** The person row (name, aliases, relationship, summary, valence, their sealed
  copies); every `entry_persons` row naming it, deleted outright rather than left by the
  `ON DELETE SET NULL` foreign key with its name and context snippet; and open prompts that target
  it as either target, which would otherwise point at nothing.
- **What stays.** The entries' text, which keeps the name as typed or transcribed; insights and
  reflections that name the person (Nick: deleting a person does not delete insights that cite
  them; the copy says they may still mention them); prompts no longer open. A later mention of the
  name in an entry the fence does not cover creates a person again (see the fence below), and a
  queued resynthesis skips the gone id.
- **Guards.** GoodParts only, never a connector, the expected caller, the account lock (the worker
  writes people and mentions under it). `person_not_found` (P0002) for another account's or no
  person, as `delete_part`. The app confirms first and re-reads to verify.
- **Tests.** `delete_person_test.sql`; the surface pins list the new signature.

### The person-delete fence (GOO-1041 PR A, Nick, 2026-10-11; narrowed to entries the same day)

detect-persons reads the roster and calls the model before it takes the account lock to write
(`writeUnderEntryOwner`), so a `delete_person` that committed while the model was answering was
undone: `reconcile_person` found no row and created the person again from the entry it was reading.

- **The fence.** `delete_person` writes `public.person_delete_fences` in its transaction, keyed
  (user_id, entry_id, name_key): each name the person answered to (the canonical name and each
  alias's canonical form) on each fenced entry, with the kind, `deleted_at` and `reason`
  (`linked` or `in_flight`, below). `name_key` is
  `private.person_fence_key`, sha256 of the account id and the canonical name: `reconcile_person`
  matches on `canonical_name` in plaintext (the GOO-1026 expand left it so), so the fence keys on
  the same thing, and a digest rather than the name, because the person is gone. RLS on, no
  policy, no client grant; cascades with the account and with the entry.
- **Which entries (Nick, 2026-10-11, `20261011002000`).** (a) Every entry linked to the person in
  `entry_persons` at the delete; (b) every entry of the account still being analysed:
  `entries.status` in `private.person_fence_in_flight()`, the statuses up to and including
  `detecting_persons`. The pipeline sets an entry's status to a stage's name as the stage starts
  (`pipeline.ts`), so a status past `detecting_persons` means the persons stage has committed and
  one before it means the stage is still to run. Both writers take the account lock, so the fence
  is either committed before the run's write or the run's write is removed by the delete. An entry
  that is both is fenced `linked`.
- **What it stops.** `reconcile_person` neither creates nor links a name fenced on the entry it is
  reading, as detected and again as the alias redirect or the relationship guard resolves it; it
  returns no row and writes no mention. Kind is not compared (the model's reading of a kind is not
  what the user deleted). A linked entry re-analysed later stays fenced.
- **What it allows.** Every other entry, older or newer, may create the name: a name is not a
  person, and a "Sam" in an unrelated entry may be someone else. The first version
  (`20261011001000`) fenced the name account-wide for any entry written before the delete; it
  over-blocked exactly that case and was withdrawn the same day, before any fence was written in
  production (count 0). Telling two people of one name apart is its own problem, filed for Nick.
- **Retention (Nick, 2026-10-11).** A `linked` fence lasts as long as its entry: it goes when the
  entry does (the foreign key cascade) or with the account, never by age, so re-analysing an entry
  that mentioned the person never brings them back. It costs no privacy: the entry's own text still
  holds the name. An `in_flight` fence lasts a day, which the run it guards finishes within (queue
  messages do not outlive the day, GOO-859; abandoned jobs are reclaimed after 15 minutes).
  `private.purge_person_delete_fences()`, hourly by pg_cron (`purge-person-delete-fences`), deletes
  only `in_flight` rows older than a day. (The first version purged every fence after 30 days.)
- **Cutover.** Migrations apply statement by statement, so `20261011002000` expands (nullable
  `entry_id` and `reason`, the new key's unique index, an `entry_id` index for the cascade, a
  partial index on `deleted_at` where `in_flight` for the purge; the old `deleted_at` index goes),
  switches in one DO block (lock the table, drop the old key, install the new `delete_person`) and
  then `reconcile_person`, and contracts (delete rows with no entry, set NOT NULL, promote the
  index to the primary key). No call sees a function without the key it needs.
- **Guards.** The claim (`_excluded`: keys carry the source's uid and go with it; so a claimed
  entry the person was linked to is unfenced under the destination, and re-analysing it after the
  claim may add them back, an accepted edge), export
  (`_excluded`: digests, operational), per-app delete (`account`: a key left after the entries
  it fences are gone fences nothing), retention sweep (not a use signal) and the account-deletion
  manifest classify the table.
- **Tests.** `delete_person_test.sql` (keys for the name and alias on the linked and the in-flight
  entry and no other, digests, no grant; neither creating nor linking from either fenced entry;
  an unrelated older entry and a later one creating the name; an entry both linked and in flight
  fenced `linked`; the purge keeping an in-flight fence under a day and dropping it past one, and
  never dropping a linked fence, which outlives 30 days and goes with its entry; a name the alias
  redirect resolves to a fenced name not linked) and
  `person-delete-fence.integration.test.ts` (the delete inside the model call, the run finishing,
  the person staying gone, a later entry bringing them back; a re-analysed linked entry staying
  fenced while an unrelated older entry creates the name; both fail with fence writes disabled).

## Consequences

- **Order:** this merges before the encryption contract step (GOO-1036). Checklist for GOO-1036's
  expand step: `delete_entry` must also clear the `*_enc` and blind-index columns it clears in
  plaintext today, and `entry_delete_residue` must stop LIKE-scanning text that becomes
  ciphertext (the `[entry:<id>]` token scan of insights). The expand (GOO-1026, #949) landed
  first. Its seal guard (rule A) nulls a sealed sibling only when the statement changes its
  plaintext, so a row whose plaintext was already null or empty kept its ciphertext. Every scrub
  UPDATE therefore names the sealed copies of what it clears (`parts` summary, proven description
  and its embedding, triggers, beliefs; `persons.summary` and `valence`; `part_relationships.evidence`; all six
  `memory` columns; `prompts` text and payload; `part_suggestions` description, triggers, beliefs
  and evidence; `part_merge_history.snapshot`), matches a row that holds only them, and the residue
  re-read counts one left (for `part_suggestions` the re-read finds a row only by the entry's
  evidence, which the same statement removes with the model text and its sealed copies, so no
  sealed copy can outlive the match); the name's sealed copy and blind index stay with the name. No scrub
  changes `key_version`, so `seal_guard_partial_reseal` cannot fire; a row left with nothing sealed
  loses its version (rule D). Inside a snapshot, which no trigger covers, the scrub nulls every
  sealed key a part row carries except `name_enc` and `name_aliases_enc`, and `evidence_enc` on an
  edge; `entry_parts` elements go whole. `delete_entry_seal_guard_test.sql` pins the sealed columns
  of `parts` and `part_relationships`, so a new one is reviewed there. What stays for contract is
  the LIKE scan of insight text and a description sealed with no plaintext and no provenance.
- **Worker (PR 2) before app (PR 3):** a post-enrichment, import or resynthesis run must read
  `profiles.content_epoch` at its start and abort its write under the account lock when it moved,
  re-enqueueing `post_enrichment` for its own entry; the resynthesis handler re-summarises the
  named parts and persons, then the forecast and memory, and treats `memory.stale_since >
  synthesized_at` as due. Until PR 2 deploys, `resynthesis` messages wait in their queue and the
  cleared text is rebuilt by the next ordinary post-enrichment run.
- **Rollout: `begin_entry_delete` has no client grant in PR 1.** It is revoked from `public`, `anon`,
  `authenticated` and `service_role`, so no client, app build or direct RPC call can start a delete
  while the worker still ignores the stamp. `cancel_entry_delete`, `delete_entry` and
  `verify_entry_deleted` keep their `authenticated` grant: each acts only on a delete already begun
  (`delete_entry` refuses `delete_not_begun` without the stamp, or rescrubs under a completed
  tombstone; `cancel_entry_delete` on an unstamped entry changes nothing and answers `cancelled`;
  `verify_entry_deleted` only reads), so with begin closed they have nothing to act on. The
  `authenticated` grant on `begin_entry_delete` ships in a tiny migration of its own with PR 3
  (`*_entry_delete_begin_grant.sql`, a re-runnable `grant execute ... to authenticated` and nothing
  else), merged only after the PR 2 worker is deployed and verified. The same change puts begin
  back in `client_grant_surface_test.sql`, the GOO-856 matrix (`app_rpc_matrix_test.sql`, 34 to
  35), `definer_require_app_coverage_test.sql` (its GoodParts-only class and its
  `refuse_connector()` set), turns `delete_entry_test.sql`'s check into "authenticated can execute
  begin, service_role cannot", and drops the grant the tests that drive begin made inside their own
  rolled-back transaction. PR 3's app build hides the action on the PR 1 refusal (42501 permission
  denied for function begin_entry_delete), so a build that ships before the migration merges shows
  no delete until it does (app decision 038).
- **`entry_deleted` joins the app's discard whitelist in PR 3.** It proves no row references the
  object. PR 3 flips its `provesNoEntryRow` to true and adds it to `PRE_INSERT_SERVER_REJECTIONS`
  in the same change, because the app's manifest test holds the two equal; from then a replayed
  deleted take discards its upload. Between PR 1 and PR 3 the flag is false and such a take keeps
  its upload (one orphaned object). Builds older than PR 3 do not know the code and keep retrying a
  tombstoned take, harmlessly.
- A failed take's provider transcript is usually still `requested_unconfirmed` when
  `delete_entry` answers; the app shows the provider disclosure only then. A register row that
  reached the drain's attempts ceiling stays `requested_unconfirmed` until another begin for its
  entry re-sends it or an operator settles it, but never holds the entry.
- A connector token can no longer update an `entry-audio` object at all (connector_session_liveness
  test 43 changed accordingly). The connector never handles audio; the restriction only narrows.
- `cancel_entry_delete` is meant for before the audio is removed. After a `kept` answer the entry
  stays stamped so the delete can be retried. A cancel after the app removed the audio of a parked
  transcription take does not re-drive it: the cancel reads `storage.objects` under the key begin
  returned and, when the object is gone, fails the take (entry and job) with `audio_missing`,
  whether or not a withdrawal stands, so the card offers Retry or delete at once instead of the
  take looping through `recover_unsubmitted_transcriptions` for about 3 h 20 min. A parked take
  with no key at all (`audio_object_key` and `audio_path` both null, the worker's
  `unrecoverable` case, whose message a reinstatement may retire while the delete is begun) is
  failed the same way. The cancel clears the failed take's `audio_path`, as a take the worker fails
  for a missing upload has none: Retry (`reanalyze_entry`) then starts at `entry_pipeline`, which
  fails a take with no transcript at once, instead of sending it back to transcription and the
  same loop. `audio_object_key` is kept on purpose, although the review asked for both: the worker
  never clears it, and it is the key the take was admitted under, which `submit_audio_entry`'s
  replay lookup and a later delete's tombstone match. Clearing it would let a replay of the
  original submit admit the take again as a new entry.
- **Post-enrichment after a cancel.** `processEntry` completes the job, charges the trial and only
  then sends `post_enrichment`. A `begin_entry_delete` in that gap passes (enriched, job `done`, no
  message yet); the send lands under the stamp and the worker (PR 2) skips and retires it, since a
  live message would refuse `delete_entry`. Detection from existing columns is not reliable: the job
  reads `done` whether or not post-enrichment ran, a finished delivery is `pgmq.delete`d, not
  archived (GOO-859), no post-enrichment stage always writes (a reflection, an `llm_calls` row and a
  prompt are each optional), and a timing window would still lose work when the worker stalls past
  it. So the send is recorded: a trigger on `pgmq.q_post_enrichment` stamps
  `entries.post_enrichment_held_at` when its entry is under a begun delete, and
  `cancel_entry_delete` sends `post_enrichment` again under the job's generation and clears it,
  unless the delivery is still queued or a collection withdrawal stands (the worker drops every
  `post_enrichment` for a withdrawn account). One nullable column; the send holds the account lock,
  as begin and cancel do, so they serialise. PR 2 retires the skipped delivery under that lock
  too, so a cancel between its read and its retire cannot lose it.
  - *Until PR 2 deploys* the worker does not skip that delivery: it runs it (the stamp does not
    stop it), and a cancel after the run sends it again, so post-enrichment runs twice (a second
    reflection, `llm_calls` row or prompt at most). Accepted for that window rather than holding
    PR 1 for the worker: `begin_entry_delete` holds no client grant until PR 3's migration, which
    merges only after PR 2's worker is deployed and verified, and the gap it must land in, between `completeJob` and the
    `post_enrichment` send in one `processEntry` pass, is milliseconds wide. With PR 2's worker
    the held delivery is retired unrun, and the cancel's re-send is its only run.
