-- GOO-1026: decision 031 step 5, the EXPAND migration (encryption 5/17).
--
-- Adds storage for sealed content and makes it writable, without changing what any current
-- client, old OTA bundle or the deployed worker sees or does. Nothing writes a sealed value yet:
-- the worker's dual-write is step 6, the backfill step 8.
--
-- WHAT IT ADDS
--   1. Sealed siblings. Every content column gets `<col>_enc bytea`, nullable, no default: 53
--      columns on 13 tables. The name is fixed by the vault codec (worker/src/vault/codec.ts reads
--      `${column}_enc`). jsonb and array columns are sealed WHOLE, as UTF-8 JSON, in one sibling:
--      prompts.payload_enc is the whole payload, part_suggestions.evidence_enc the whole evidence
--      array, part_merge_history.snapshot_enc the whole snapshot. An empty array seals as '[]';
--      `<col>_enc IS NULL` always means "not sealed yet", never "empty".
--      mood_score and predicted_mood are sealed too (owner decision 4, 2026-10-08).
--   2. key_version integer, one per row, on each of the 13 tables. Null means nothing on the row
--      is sealed. The field header already carries the version (worker/src/crypto/field.ts); the
--      column is for the rekey sweep, which needs (user_id, key_version) without parsing bytea.
--   3. name_bidx bytea (16 bytes, worker/src/crypto/blind-index.ts) on parts, persons and
--      part_suggestions; alias_bidx bytea[] on parts and persons, with a GIN index each (query
--      with `alias_bidx @> array[$1]`; `= any()` does not use GIN). A unique index on parts
--      (user_id, name_bidx), and on persons (user_id, name_bidx, kind): persons are unique by
--      (user_id, canonical_name, kind) today, so a person and a pet may share a name, and their
--      blind indexes (both in the `persons.name` domain) are then equal. part_suggestions'
--      (run_id, name_bidx) uniqueness waits for step 10 with the rest of the suggestion logic.
--      Every bidx is NULL until the backfill, and NULLs never collide.
--   4. CHECKs, each added NOT VALID in its table's one ALTER and validated in its own statement
--      (every new column is NULL, so the scan is trivial):
--        <t>_key_version_range   key_version between 1 and 65535 (u16; version 0 is never issued)
--        <t>_<c>_enc_sealed      NULL, or: at least 31 bytes (header 15 + tag 16, MIN_FIELD_BYTES),
--                                format byte 1, key_version present and equal to the header's
--                                big-endian u16. The CASE orders the length test first, so a short
--                                value fails the CHECK instead of raising from get_byte.
--                                No upper bound and no exact embedding length: a size cap that real
--                                plaintext can exceed would turn a step-6 dual write into a lost
--                                entry, and no float16 encoder exists yet.
--        <t>_name_bidx_length    16 bytes, and key_version present: k_bidx is derived per version, so
--                                the row's key_version names the key that made the index (the
--                                step-10 lookups and the step-14 rekey recompute against it).
--        <t>_alias_bidx_length   every element present and 16 bytes (private.bidx_array_ok: a CHECK
--                                cannot hold a subquery; EXECUTE granted to anon, authenticated
--                                and service_role, because a CHECK's function runs as the writing
--                                role), and key_version present unless the array
--                                is empty. An empty array is valid (no aliases) and holds no key
--                                material: it is '{}' under every key version.
--   5. The seal guard: private.seal_guard(), one shared plpgsql trigger function, attached to each
--      of the 13 tables as `zz_seal_guard`, BEFORE INSERT OR UPDATE FOR EACH ROW. Its arguments
--      name each plaintext column and the sealed values that depend on it, as
--      'plain:dependent[:dependent]'; parts, persons and part_suggestions also link
--      'canonical_name:name_bidx', and parts and persons 'name_aliases:name_aliases_enc:alias_bidx'.
--      On UPDATE, in this order:
--        B. Re-own. user_id changed: every sealed value, blind index and key_version is nulled (the
--           AAD and the blind-index key are the owner's). The plaintext stays; the backfill reseals.
--        A. Stale ciphertext. A plaintext column changed (IS DISTINCT FROM old) while a dependent
--           did not: that dependent is nulled. Covers every plaintext-only writer, RPCs, old OTA
--           bundles and the deployed worker, including writes that null the plaintext.
--        C. Partial reseal. key_version changed while a sealed value or blind index that was
--           non-null did not change (and rule A did not null it): RAISE seal_guard_partial_reseal.
--           A writer that changes the version reseals the whole row; nulling silently would hide
--           the bug now and lose data after contract. An empty alias_bidx is exempt: it is
--           byte-identical under every version, so "rewritten" and "kept" cannot differ.
--        D. When A nulled something and nothing sealed is left on the row (an empty alias_bidx
--           does not count, as in C), key_version is nulled.
--      A row whose listed columns did not change (a status-only update, a bump of counters or
--      timestamps) gets no patch and no work beyond the comparison. On INSERT the guard does
--      nothing: there is no old row, and the CHECKs validate what is written.
--      The name sorts after every existing BEFORE trigger (they fire in name order), in
--      particular after parts_preserve_user_corrections, so the guard sees the row that will be
--      written. SECURITY INVOKER, empty search_path, no grants: trigger functions are not
--      EXECUTE-checked when they fire.
--      END OF LIFE: the guard is an expand/dual-write device. After contract (step 15) there is no
--      plaintext to compare, rules A and D go, and rules B and C are restated against the sealed
--      columns alone.
--   6. parts_preserve_user_corrections() also keeps the sealed copy of what it keeps: when it puts
--      back a user's description, it puts back description_enc; when it puts back name_aliases
--      (always, outside the RPCs), it puts back name_aliases_enc and alias_bidx too, NULL
--      included. Otherwise a step-6 dual write would leave the model's ciphertext beside the
--      user's restored plaintext, and the user's correction would vanish when reads flip. The
--      sealer (step 8) fills those values under the existing bypass, app.part_corrections = 'rpc'.
--      When the write changes key_version (a step-6 dual write after a key rotation, or a rekey
--      outside the bypass), OLD's sealed copies are under the old version and cannot stand beside
--      the new one (rule C would refuse the row), so they are set to NULL instead: the user's
--      plaintext is still kept, and the sealer reseals it under the bypass.
--   7. entries_letter_shape is widened so an addressed letter is valid with letter_addressee_name
--      OR letter_addressee_name_enc (the vault's letter writes, step 11, are sealed-only), and an
--      unaddressed one carries neither. Swapped in the entries ALTER (drop and add in one
--      statement, so there is no window without it), then validated. Nothing else in it changes.
--   8. The seal_backfill pgmq queue, created only if absent, with the same ACL as the existing
--      queues (owner and pg_monitor; no client role, no service_role). It has NO producer: no
--      trigger or RPC enqueues on it until the consumer ships (steps 6/8), and the step-8
--      per-user backfill sweep is the safety net either way. Retention needs no new code: the
--      account purge, the auth.users delete trigger and the hourly archive and orphan purges all
--      iterate pgmq.list_queues(). Messages will carry {table, id (the row's primary key: user_id
--      for memory and forecasts), user_id}, never content. The withdrawal readiness check
--      (worker/src/withdrawalGate.ts) stays on its four queues: sealing calls no vendor, and it
--      continues for a user who has withdrawn processing (owner decision 8). The worker's
--      config.queues and worker_job_runs_queue_check gain seal_backfill with the consumer.
--   9. export_account_data drops every new column from every row it exports, and from every
--      object in a merge snapshot, so the export is byte-for-byte the plaintext copy it was. A
--      snapshot that is not an object (no writer makes one) is exported as stored rather than
--      failing the export; the previous body tolerated an array the same way. Its
--      body is restated from pg_get_functiondef on a freshly reset database (after
--      20261008000130's app guard and 20261008000400), with only c_dropped and the `- c_dropped`
--      on each sealed table changed: private.require_app stays the first declaration.
--
-- WHAT IT DOES NOT CHANGE
--   * No RPC signature (owner decision 2). Every RPC keeps writing plaintext; "both shapes" in
--     step 5 is storage plus the guard. reconcile_part / reconcile_person are untouched: the
--     step-6 worker calls them as today, then seals the returned rows by compare-and-set in the
--     same transaction.
--   * No plaintext NOT NULL and no other constraint. Expand and dual-write always write the
--     plaintext; the NOT NULLs and plaintext CHECKs that a sealed-only write would violate go at
--     contract, or earlier with the writer that needs it: entry_parts.name, entry_persons.name,
--     parts.name/canonical_name, persons.name/canonical_name, insights.title/body, prompts.text,
--     part_suggestions.name/canonical_name/evidence (and their length and shape CHECKs),
--     part_merge_history.snapshot, part_visits' label/note length CHECKs (they pass on NULL), and
--     entries_letter_name_length (passes on NULL). part_visits_kind_shape requires only that a
--     part visit has no label; it needs no widening.
--   * parts_knowledge_base (shared corpus, plaintext by decision; its user-row CHECK is a
--     separate ticket), BecomingOne/Meditation reflections, app_simplerituals, profiles.display_name.
--
-- CONSTRAINTS ON LATER STEPS (also in the data map, backend/context/decisions/031-data-map.md)
--   * Step 14: rule B nulls every sealed value when claim_anonymous_data re-owns a row, so
--     claim_rekey must reseal AFTER the re-own (or the claim must bypass the guard explicitly).
--     Resealing first and then re-owning loses the new ciphertext, and after contract the data.
--     Snapshots: the claim rewrites part_merge_history ids but cannot reseal the sealed values
--     nested inside a snapshot; claim_rekey must reseal or strip them.
--   * Step 6: part_merge_history's BEFORE INSERT trigger rewrites the snapshot, so a sealed
--     snapshot must be written after the row exists (an UPDATE that sets snapshot_enc), never in
--     the INSERT.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction. Every
-- statement is safe to re-run: add column if not exists, drop-if-exists before every add in the
-- same ALTER, if-not-exists indexes, CREATE OR REPLACE, drop-and-create triggers, and a guarded
-- queue create. The CHECKs are written out per column (generated offline, committed as plain SQL)
-- so squawk and review see each one.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The alias-index element check ----------------------------------------------------------------

-- Every element present and 16 bytes. A CHECK cannot hold a subquery, hence a function. It can be
-- CREATE OR REPLACEd later (existing rows are not re-validated); it cannot be dropped while a
-- CHECK uses it.
create or replace function private.bidx_array_ok(p_bidx bytea[])
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select coalesce(bool_and(e is not null and octet_length(e) = 16), true)
    from unnest(p_bidx) e
$$;

revoke all on function private.bidx_array_ok(bytea[]) from public;
-- Postgres checks EXECUTE on a CHECK's function for the role doing the write, before any
-- short-circuit, and this one cannot be inlined (FROM unnest, an aggregate, a proconfig
-- search_path). Every role that can write parts or persons, directly or not, therefore needs it:
-- without the grant every service_role insert or update of either table fails with 42501, even
-- with alias_bidx NULL. It takes a bytea[] and returns a boolean, so it discloses nothing.
grant execute on function private.bidx_array_ok(bytea[]) to anon, authenticated, service_role;

-- 2. Columns and CHECKs, one ALTER per table --------------------------------------------------------
-- Each table takes ACCESS EXCLUSIVE once. Nullable columns with no default are metadata-only.

alter table public.entries
  add column if not exists transcript_enc bytea,
  add column if not exists cleaned_transcript_enc bytea,
  add column if not exists summary_enc bytea,
  add column if not exists title_enc bytea,
  add column if not exists reflection_enc bytea,
  add column if not exists themes_enc bytea,
  add column if not exists mood_primary_enc bytea,
  add column if not exists mood_score_enc bytea,
  add column if not exists letter_addressee_name_enc bytea,
  add column if not exists embedding_1024_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists entries_letter_shape,
  drop constraint if exists entries_key_version_range,
  drop constraint if exists entries_transcript_enc_sealed,
  drop constraint if exists entries_cleaned_transcript_enc_sealed,
  drop constraint if exists entries_summary_enc_sealed,
  drop constraint if exists entries_title_enc_sealed,
  drop constraint if exists entries_reflection_enc_sealed,
  drop constraint if exists entries_themes_enc_sealed,
  drop constraint if exists entries_mood_primary_enc_sealed,
  drop constraint if exists entries_mood_score_enc_sealed,
  drop constraint if exists entries_letter_addressee_name_enc_sealed,
  drop constraint if exists entries_embedding_1024_enc_sealed,
  -- The letter shape (header item 7): an addressed letter names its addressee in either shape
  -- (sealed-only from step 11); an unaddressed one in neither. The id rules are unchanged.
  add constraint entries_letter_shape check (
    case
      when letter_kind is null then
        letter_part_id is null and letter_person_id is null
        and letter_addressee_name is null and letter_addressee_name_enc is null
      when letter_kind in ('to_part', 'from_part') then
        letter_person_id is null
        and (letter_addressee_name is not null or letter_addressee_name_enc is not null)
      when letter_kind = 'to_person' then
        letter_part_id is null
        and (letter_addressee_name is not null or letter_addressee_name_enc is not null)
      else
        letter_part_id is null and letter_person_id is null
        and letter_addressee_name is null and letter_addressee_name_enc is null
    end) not valid,
  add constraint entries_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint entries_transcript_enc_sealed check (
    transcript_enc is null or case when octet_length(transcript_enc) >= 31
      then get_byte(transcript_enc, 0) = 1 and key_version is not null
           and get_byte(transcript_enc, 1) * 256 + get_byte(transcript_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_cleaned_transcript_enc_sealed check (
    cleaned_transcript_enc is null or case when octet_length(cleaned_transcript_enc) >= 31
      then get_byte(cleaned_transcript_enc, 0) = 1 and key_version is not null
           and get_byte(cleaned_transcript_enc, 1) * 256 + get_byte(cleaned_transcript_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_summary_enc_sealed check (
    summary_enc is null or case when octet_length(summary_enc) >= 31
      then get_byte(summary_enc, 0) = 1 and key_version is not null
           and get_byte(summary_enc, 1) * 256 + get_byte(summary_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_title_enc_sealed check (
    title_enc is null or case when octet_length(title_enc) >= 31
      then get_byte(title_enc, 0) = 1 and key_version is not null
           and get_byte(title_enc, 1) * 256 + get_byte(title_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_reflection_enc_sealed check (
    reflection_enc is null or case when octet_length(reflection_enc) >= 31
      then get_byte(reflection_enc, 0) = 1 and key_version is not null
           and get_byte(reflection_enc, 1) * 256 + get_byte(reflection_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_themes_enc_sealed check (
    themes_enc is null or case when octet_length(themes_enc) >= 31
      then get_byte(themes_enc, 0) = 1 and key_version is not null
           and get_byte(themes_enc, 1) * 256 + get_byte(themes_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_mood_primary_enc_sealed check (
    mood_primary_enc is null or case when octet_length(mood_primary_enc) >= 31
      then get_byte(mood_primary_enc, 0) = 1 and key_version is not null
           and get_byte(mood_primary_enc, 1) * 256 + get_byte(mood_primary_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_mood_score_enc_sealed check (
    mood_score_enc is null or case when octet_length(mood_score_enc) >= 31
      then get_byte(mood_score_enc, 0) = 1 and key_version is not null
           and get_byte(mood_score_enc, 1) * 256 + get_byte(mood_score_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_letter_addressee_name_enc_sealed check (
    letter_addressee_name_enc is null or case when octet_length(letter_addressee_name_enc) >= 31
      then get_byte(letter_addressee_name_enc, 0) = 1 and key_version is not null
           and get_byte(letter_addressee_name_enc, 1) * 256 + get_byte(letter_addressee_name_enc, 2) = key_version
      else false end) not valid,
  add constraint entries_embedding_1024_enc_sealed check (
    embedding_1024_enc is null or case when octet_length(embedding_1024_enc) >= 31
      then get_byte(embedding_1024_enc, 0) = 1 and key_version is not null
           and get_byte(embedding_1024_enc, 1) * 256 + get_byte(embedding_1024_enc, 2) = key_version
      else false end) not valid;

alter table public.entry_parts
  add column if not exists name_enc bytea,
  add column if not exists quote_enc bytea,
  add column if not exists sentiment_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists entry_parts_key_version_range,
  drop constraint if exists entry_parts_name_enc_sealed,
  drop constraint if exists entry_parts_quote_enc_sealed,
  drop constraint if exists entry_parts_sentiment_enc_sealed,
  add constraint entry_parts_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint entry_parts_name_enc_sealed check (
    name_enc is null or case when octet_length(name_enc) >= 31
      then get_byte(name_enc, 0) = 1 and key_version is not null
           and get_byte(name_enc, 1) * 256 + get_byte(name_enc, 2) = key_version
      else false end) not valid,
  add constraint entry_parts_quote_enc_sealed check (
    quote_enc is null or case when octet_length(quote_enc) >= 31
      then get_byte(quote_enc, 0) = 1 and key_version is not null
           and get_byte(quote_enc, 1) * 256 + get_byte(quote_enc, 2) = key_version
      else false end) not valid,
  add constraint entry_parts_sentiment_enc_sealed check (
    sentiment_enc is null or case when octet_length(sentiment_enc) >= 31
      then get_byte(sentiment_enc, 0) = 1 and key_version is not null
           and get_byte(sentiment_enc, 1) * 256 + get_byte(sentiment_enc, 2) = key_version
      else false end) not valid;

alter table public.entry_persons
  add column if not exists name_enc bytea,
  add column if not exists context_enc bytea,
  add column if not exists triggered_parts_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists entry_persons_key_version_range,
  drop constraint if exists entry_persons_name_enc_sealed,
  drop constraint if exists entry_persons_context_enc_sealed,
  drop constraint if exists entry_persons_triggered_parts_enc_sealed,
  add constraint entry_persons_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint entry_persons_name_enc_sealed check (
    name_enc is null or case when octet_length(name_enc) >= 31
      then get_byte(name_enc, 0) = 1 and key_version is not null
           and get_byte(name_enc, 1) * 256 + get_byte(name_enc, 2) = key_version
      else false end) not valid,
  add constraint entry_persons_context_enc_sealed check (
    context_enc is null or case when octet_length(context_enc) >= 31
      then get_byte(context_enc, 0) = 1 and key_version is not null
           and get_byte(context_enc, 1) * 256 + get_byte(context_enc, 2) = key_version
      else false end) not valid,
  add constraint entry_persons_triggered_parts_enc_sealed check (
    triggered_parts_enc is null or case when octet_length(triggered_parts_enc) >= 31
      then get_byte(triggered_parts_enc, 0) = 1 and key_version is not null
           and get_byte(triggered_parts_enc, 1) * 256 + get_byte(triggered_parts_enc, 2) = key_version
      else false end) not valid;

alter table public.parts
  add column if not exists name_enc bytea,
  add column if not exists name_aliases_enc bytea,
  add column if not exists description_enc bytea,
  add column if not exists summary_enc bytea,
  add column if not exists triggers_enc bytea,
  add column if not exists beliefs_enc bytea,
  add column if not exists embedding_1024_enc bytea,
  add column if not exists name_bidx bytea,
  add column if not exists alias_bidx bytea[],
  add column if not exists key_version integer,
  drop constraint if exists parts_key_version_range,
  drop constraint if exists parts_name_enc_sealed,
  drop constraint if exists parts_name_aliases_enc_sealed,
  drop constraint if exists parts_description_enc_sealed,
  drop constraint if exists parts_summary_enc_sealed,
  drop constraint if exists parts_triggers_enc_sealed,
  drop constraint if exists parts_beliefs_enc_sealed,
  drop constraint if exists parts_embedding_1024_enc_sealed,
  drop constraint if exists parts_name_bidx_length,
  drop constraint if exists parts_alias_bidx_length,
  add constraint parts_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint parts_name_enc_sealed check (
    name_enc is null or case when octet_length(name_enc) >= 31
      then get_byte(name_enc, 0) = 1 and key_version is not null
           and get_byte(name_enc, 1) * 256 + get_byte(name_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_name_aliases_enc_sealed check (
    name_aliases_enc is null or case when octet_length(name_aliases_enc) >= 31
      then get_byte(name_aliases_enc, 0) = 1 and key_version is not null
           and get_byte(name_aliases_enc, 1) * 256 + get_byte(name_aliases_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_description_enc_sealed check (
    description_enc is null or case when octet_length(description_enc) >= 31
      then get_byte(description_enc, 0) = 1 and key_version is not null
           and get_byte(description_enc, 1) * 256 + get_byte(description_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_summary_enc_sealed check (
    summary_enc is null or case when octet_length(summary_enc) >= 31
      then get_byte(summary_enc, 0) = 1 and key_version is not null
           and get_byte(summary_enc, 1) * 256 + get_byte(summary_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_triggers_enc_sealed check (
    triggers_enc is null or case when octet_length(triggers_enc) >= 31
      then get_byte(triggers_enc, 0) = 1 and key_version is not null
           and get_byte(triggers_enc, 1) * 256 + get_byte(triggers_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_beliefs_enc_sealed check (
    beliefs_enc is null or case when octet_length(beliefs_enc) >= 31
      then get_byte(beliefs_enc, 0) = 1 and key_version is not null
           and get_byte(beliefs_enc, 1) * 256 + get_byte(beliefs_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_embedding_1024_enc_sealed check (
    embedding_1024_enc is null or case when octet_length(embedding_1024_enc) >= 31
      then get_byte(embedding_1024_enc, 0) = 1 and key_version is not null
           and get_byte(embedding_1024_enc, 1) * 256 + get_byte(embedding_1024_enc, 2) = key_version
      else false end) not valid,
  add constraint parts_name_bidx_length check (
    name_bidx is null or (octet_length(name_bidx) = 16 and key_version is not null)) not valid,
  add constraint parts_alias_bidx_length check (
    alias_bidx is null or (private.bidx_array_ok(alias_bidx)
                           and (cardinality(alias_bidx) = 0 or key_version is not null))) not valid;

alter table public.persons
  add column if not exists name_enc bytea,
  add column if not exists name_aliases_enc bytea,
  add column if not exists relationship_enc bytea,
  add column if not exists summary_enc bytea,
  add column if not exists valence_enc bytea,
  add column if not exists embedding_1024_enc bytea,
  add column if not exists name_bidx bytea,
  add column if not exists alias_bidx bytea[],
  add column if not exists key_version integer,
  drop constraint if exists persons_key_version_range,
  drop constraint if exists persons_name_enc_sealed,
  drop constraint if exists persons_name_aliases_enc_sealed,
  drop constraint if exists persons_relationship_enc_sealed,
  drop constraint if exists persons_valence_enc_sealed,
  drop constraint if exists persons_summary_enc_sealed,
  drop constraint if exists persons_embedding_1024_enc_sealed,
  drop constraint if exists persons_name_bidx_length,
  drop constraint if exists persons_alias_bidx_length,
  add constraint persons_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint persons_name_enc_sealed check (
    name_enc is null or case when octet_length(name_enc) >= 31
      then get_byte(name_enc, 0) = 1 and key_version is not null
           and get_byte(name_enc, 1) * 256 + get_byte(name_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_name_aliases_enc_sealed check (
    name_aliases_enc is null or case when octet_length(name_aliases_enc) >= 31
      then get_byte(name_aliases_enc, 0) = 1 and key_version is not null
           and get_byte(name_aliases_enc, 1) * 256 + get_byte(name_aliases_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_valence_enc_sealed check (
    valence_enc is null or case when octet_length(valence_enc) >= 31
      then get_byte(valence_enc, 0) = 1 and key_version is not null
           and get_byte(valence_enc, 1) * 256 + get_byte(valence_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_relationship_enc_sealed check (
    relationship_enc is null or case when octet_length(relationship_enc) >= 31
      then get_byte(relationship_enc, 0) = 1 and key_version is not null
           and get_byte(relationship_enc, 1) * 256 + get_byte(relationship_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_summary_enc_sealed check (
    summary_enc is null or case when octet_length(summary_enc) >= 31
      then get_byte(summary_enc, 0) = 1 and key_version is not null
           and get_byte(summary_enc, 1) * 256 + get_byte(summary_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_embedding_1024_enc_sealed check (
    embedding_1024_enc is null or case when octet_length(embedding_1024_enc) >= 31
      then get_byte(embedding_1024_enc, 0) = 1 and key_version is not null
           and get_byte(embedding_1024_enc, 1) * 256 + get_byte(embedding_1024_enc, 2) = key_version
      else false end) not valid,
  add constraint persons_name_bidx_length check (
    name_bidx is null or (octet_length(name_bidx) = 16 and key_version is not null)) not valid,
  add constraint persons_alias_bidx_length check (
    alias_bidx is null or (private.bidx_array_ok(alias_bidx)
                           and (cardinality(alias_bidx) = 0 or key_version is not null))) not valid;

alter table public.insights
  add column if not exists title_enc bytea,
  add column if not exists body_enc bytea,
  add column if not exists detail_body_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists insights_key_version_range,
  drop constraint if exists insights_title_enc_sealed,
  drop constraint if exists insights_body_enc_sealed,
  drop constraint if exists insights_detail_body_enc_sealed,
  add constraint insights_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint insights_title_enc_sealed check (
    title_enc is null or case when octet_length(title_enc) >= 31
      then get_byte(title_enc, 0) = 1 and key_version is not null
           and get_byte(title_enc, 1) * 256 + get_byte(title_enc, 2) = key_version
      else false end) not valid,
  add constraint insights_body_enc_sealed check (
    body_enc is null or case when octet_length(body_enc) >= 31
      then get_byte(body_enc, 0) = 1 and key_version is not null
           and get_byte(body_enc, 1) * 256 + get_byte(body_enc, 2) = key_version
      else false end) not valid,
  add constraint insights_detail_body_enc_sealed check (
    detail_body_enc is null or case when octet_length(detail_body_enc) >= 31
      then get_byte(detail_body_enc, 0) = 1 and key_version is not null
           and get_byte(detail_body_enc, 1) * 256 + get_byte(detail_body_enc, 2) = key_version
      else false end) not valid;

alter table public.memory
  add column if not exists summary_enc bytea,
  add column if not exists key_insights_enc bytea,
  add column if not exists active_parts_enc bytea,
  add column if not exists recurring_themes_enc bytea,
  add column if not exists trigger_patterns_enc bytea,
  add column if not exists growth_areas_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists memory_key_version_range,
  drop constraint if exists memory_summary_enc_sealed,
  drop constraint if exists memory_key_insights_enc_sealed,
  drop constraint if exists memory_active_parts_enc_sealed,
  drop constraint if exists memory_recurring_themes_enc_sealed,
  drop constraint if exists memory_trigger_patterns_enc_sealed,
  drop constraint if exists memory_growth_areas_enc_sealed,
  add constraint memory_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint memory_summary_enc_sealed check (
    summary_enc is null or case when octet_length(summary_enc) >= 31
      then get_byte(summary_enc, 0) = 1 and key_version is not null
           and get_byte(summary_enc, 1) * 256 + get_byte(summary_enc, 2) = key_version
      else false end) not valid,
  add constraint memory_key_insights_enc_sealed check (
    key_insights_enc is null or case when octet_length(key_insights_enc) >= 31
      then get_byte(key_insights_enc, 0) = 1 and key_version is not null
           and get_byte(key_insights_enc, 1) * 256 + get_byte(key_insights_enc, 2) = key_version
      else false end) not valid,
  add constraint memory_active_parts_enc_sealed check (
    active_parts_enc is null or case when octet_length(active_parts_enc) >= 31
      then get_byte(active_parts_enc, 0) = 1 and key_version is not null
           and get_byte(active_parts_enc, 1) * 256 + get_byte(active_parts_enc, 2) = key_version
      else false end) not valid,
  add constraint memory_recurring_themes_enc_sealed check (
    recurring_themes_enc is null or case when octet_length(recurring_themes_enc) >= 31
      then get_byte(recurring_themes_enc, 0) = 1 and key_version is not null
           and get_byte(recurring_themes_enc, 1) * 256 + get_byte(recurring_themes_enc, 2) = key_version
      else false end) not valid,
  add constraint memory_trigger_patterns_enc_sealed check (
    trigger_patterns_enc is null or case when octet_length(trigger_patterns_enc) >= 31
      then get_byte(trigger_patterns_enc, 0) = 1 and key_version is not null
           and get_byte(trigger_patterns_enc, 1) * 256 + get_byte(trigger_patterns_enc, 2) = key_version
      else false end) not valid,
  add constraint memory_growth_areas_enc_sealed check (
    growth_areas_enc is null or case when octet_length(growth_areas_enc) >= 31
      then get_byte(growth_areas_enc, 0) = 1 and key_version is not null
           and get_byte(growth_areas_enc, 1) * 256 + get_byte(growth_areas_enc, 2) = key_version
      else false end) not valid;

alter table public.forecasts
  add column if not exists mood_trajectory_enc bytea,
  add column if not exists predicted_mood_enc bytea,
  add column if not exists risk_factors_enc bytea,
  add column if not exists protective_factors_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists forecasts_key_version_range,
  drop constraint if exists forecasts_mood_trajectory_enc_sealed,
  drop constraint if exists forecasts_predicted_mood_enc_sealed,
  drop constraint if exists forecasts_risk_factors_enc_sealed,
  drop constraint if exists forecasts_protective_factors_enc_sealed,
  add constraint forecasts_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint forecasts_mood_trajectory_enc_sealed check (
    mood_trajectory_enc is null or case when octet_length(mood_trajectory_enc) >= 31
      then get_byte(mood_trajectory_enc, 0) = 1 and key_version is not null
           and get_byte(mood_trajectory_enc, 1) * 256 + get_byte(mood_trajectory_enc, 2) = key_version
      else false end) not valid,
  add constraint forecasts_predicted_mood_enc_sealed check (
    predicted_mood_enc is null or case when octet_length(predicted_mood_enc) >= 31
      then get_byte(predicted_mood_enc, 0) = 1 and key_version is not null
           and get_byte(predicted_mood_enc, 1) * 256 + get_byte(predicted_mood_enc, 2) = key_version
      else false end) not valid,
  add constraint forecasts_risk_factors_enc_sealed check (
    risk_factors_enc is null or case when octet_length(risk_factors_enc) >= 31
      then get_byte(risk_factors_enc, 0) = 1 and key_version is not null
           and get_byte(risk_factors_enc, 1) * 256 + get_byte(risk_factors_enc, 2) = key_version
      else false end) not valid,
  add constraint forecasts_protective_factors_enc_sealed check (
    protective_factors_enc is null or case when octet_length(protective_factors_enc) >= 31
      then get_byte(protective_factors_enc, 0) = 1 and key_version is not null
           and get_byte(protective_factors_enc, 1) * 256 + get_byte(protective_factors_enc, 2) = key_version
      else false end) not valid;

alter table public.prompts
  add column if not exists text_enc bytea,
  add column if not exists payload_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists prompts_key_version_range,
  drop constraint if exists prompts_text_enc_sealed,
  drop constraint if exists prompts_payload_enc_sealed,
  add constraint prompts_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint prompts_text_enc_sealed check (
    text_enc is null or case when octet_length(text_enc) >= 31
      then get_byte(text_enc, 0) = 1 and key_version is not null
           and get_byte(text_enc, 1) * 256 + get_byte(text_enc, 2) = key_version
      else false end) not valid,
  add constraint prompts_payload_enc_sealed check (
    payload_enc is null or case when octet_length(payload_enc) >= 31
      then get_byte(payload_enc, 0) = 1 and key_version is not null
           and get_byte(payload_enc, 1) * 256 + get_byte(payload_enc, 2) = key_version
      else false end) not valid;

alter table public.part_suggestions
  add column if not exists name_enc bytea,
  add column if not exists description_enc bytea,
  add column if not exists triggers_enc bytea,
  add column if not exists beliefs_enc bytea,
  add column if not exists evidence_enc bytea,
  add column if not exists name_bidx bytea,
  add column if not exists key_version integer,
  drop constraint if exists part_suggestions_key_version_range,
  drop constraint if exists part_suggestions_name_enc_sealed,
  drop constraint if exists part_suggestions_description_enc_sealed,
  drop constraint if exists part_suggestions_triggers_enc_sealed,
  drop constraint if exists part_suggestions_beliefs_enc_sealed,
  drop constraint if exists part_suggestions_evidence_enc_sealed,
  drop constraint if exists part_suggestions_name_bidx_length,
  add constraint part_suggestions_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint part_suggestions_name_enc_sealed check (
    name_enc is null or case when octet_length(name_enc) >= 31
      then get_byte(name_enc, 0) = 1 and key_version is not null
           and get_byte(name_enc, 1) * 256 + get_byte(name_enc, 2) = key_version
      else false end) not valid,
  add constraint part_suggestions_description_enc_sealed check (
    description_enc is null or case when octet_length(description_enc) >= 31
      then get_byte(description_enc, 0) = 1 and key_version is not null
           and get_byte(description_enc, 1) * 256 + get_byte(description_enc, 2) = key_version
      else false end) not valid,
  add constraint part_suggestions_triggers_enc_sealed check (
    triggers_enc is null or case when octet_length(triggers_enc) >= 31
      then get_byte(triggers_enc, 0) = 1 and key_version is not null
           and get_byte(triggers_enc, 1) * 256 + get_byte(triggers_enc, 2) = key_version
      else false end) not valid,
  add constraint part_suggestions_beliefs_enc_sealed check (
    beliefs_enc is null or case when octet_length(beliefs_enc) >= 31
      then get_byte(beliefs_enc, 0) = 1 and key_version is not null
           and get_byte(beliefs_enc, 1) * 256 + get_byte(beliefs_enc, 2) = key_version
      else false end) not valid,
  add constraint part_suggestions_evidence_enc_sealed check (
    evidence_enc is null or case when octet_length(evidence_enc) >= 31
      then get_byte(evidence_enc, 0) = 1 and key_version is not null
           and get_byte(evidence_enc, 1) * 256 + get_byte(evidence_enc, 2) = key_version
      else false end) not valid,
  add constraint part_suggestions_name_bidx_length check (
    name_bidx is null or (octet_length(name_bidx) = 16 and key_version is not null)) not valid;

alter table public.part_relationships
  add column if not exists evidence_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists part_relationships_key_version_range,
  drop constraint if exists part_relationships_evidence_enc_sealed,
  add constraint part_relationships_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint part_relationships_evidence_enc_sealed check (
    evidence_enc is null or case when octet_length(evidence_enc) >= 31
      then get_byte(evidence_enc, 0) = 1 and key_version is not null
           and get_byte(evidence_enc, 1) * 256 + get_byte(evidence_enc, 2) = key_version
      else false end) not valid;

alter table public.part_visits
  add column if not exists label_enc bytea,
  add column if not exists note_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists part_visits_key_version_range,
  drop constraint if exists part_visits_label_enc_sealed,
  drop constraint if exists part_visits_note_enc_sealed,
  add constraint part_visits_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint part_visits_label_enc_sealed check (
    label_enc is null or case when octet_length(label_enc) >= 31
      then get_byte(label_enc, 0) = 1 and key_version is not null
           and get_byte(label_enc, 1) * 256 + get_byte(label_enc, 2) = key_version
      else false end) not valid,
  add constraint part_visits_note_enc_sealed check (
    note_enc is null or case when octet_length(note_enc) >= 31
      then get_byte(note_enc, 0) = 1 and key_version is not null
           and get_byte(note_enc, 1) * 256 + get_byte(note_enc, 2) = key_version
      else false end) not valid;

alter table public.part_merge_history
  add column if not exists snapshot_enc bytea,
  add column if not exists key_version integer,
  drop constraint if exists part_merge_history_key_version_range,
  drop constraint if exists part_merge_history_snapshot_enc_sealed,
  add constraint part_merge_history_key_version_range check (
    key_version between 1 and 65535) not valid,
  add constraint part_merge_history_snapshot_enc_sealed check (
    snapshot_enc is null or case when octet_length(snapshot_enc) >= 31
      then get_byte(snapshot_enc, 0) = 1 and key_version is not null
           and get_byte(snapshot_enc, 1) * 256 + get_byte(snapshot_enc, 2) = key_version
      else false end) not valid;

-- 3. Blind-index indexes --------------------------------------------------------------------------
-- Not CONCURRENTLY: .squawk.toml assumes a transaction, where it is banned, so one of the two rules
-- is suppressed either way (20260724000008, 20260812000005). parts and persons hold tens of rows,
-- so each build is milliseconds under its SHARE lock. Every bidx is NULL until the backfill.

-- squawk-ignore require-concurrent-index-creation
create unique index if not exists parts_user_name_bidx_key
  on public.parts (user_id, name_bidx);

-- squawk-ignore require-concurrent-index-creation
create unique index if not exists persons_user_name_bidx_kind_key
  on public.persons (user_id, name_bidx, kind);

-- squawk-ignore require-concurrent-index-creation
create index if not exists parts_alias_bidx_gin
  on public.parts using gin (alias_bidx);

-- squawk-ignore require-concurrent-index-creation
create index if not exists persons_alias_bidx_gin
  on public.persons using gin (alias_bidx);

-- 4. The seal guard -------------------------------------------------------------------------------

create or replace function private.seal_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_new jsonb;
  v_old jsonb;
  v_patch jsonb := '{}'::jsonb;
  v_sealed text[] := '{}';
  v_link text[];
  v_dep text;
  i int;
begin
  -- Every sealed value and blind index on this table, from the 'plain:dep[:dep]' arguments.
  for i in 0 .. tg_nargs - 1 loop
    v_sealed := v_sealed || (string_to_array(tg_argv[i], ':'))[2:];
  end loop;

  v_new := to_jsonb(new);

  -- D on INSERT: a new row with nothing sealed names no version. The per-column CHECKs require a
  -- version only beside a sealed value, so without this an unsealed row could arrive versioned and
  -- be picked up by the (user_id, key_version) rekey sweep. An empty alias index does not count.
  if tg_op = 'INSERT' then
    if jsonb_typeof(v_new -> 'key_version') <> 'null'
       and not exists (select 1 from unnest(v_sealed) c
                        where jsonb_typeof(v_new -> c) <> 'null' and (v_new -> c) <> '[]'::jsonb) then
      return jsonb_populate_record(new, jsonb_build_object('key_version', null));
    end if;
    return new;
  end if;

  v_old := to_jsonb(old);

  -- B. Re-own: the owner's key sealed every value, so none survives a new owner.
  if (v_new -> 'user_id') is distinct from (v_old -> 'user_id') then
    select jsonb_object_agg(c, null) into v_patch from unnest(v_sealed || array['key_version']) c;
    return jsonb_populate_record(new, v_patch);
  end if;

  -- A. A changed plaintext takes down each dependent the same statement did not rewrite.
  for i in 0 .. tg_nargs - 1 loop
    v_link := string_to_array(tg_argv[i], ':');
    if (v_new -> v_link[1]) is distinct from (v_old -> v_link[1]) then
      foreach v_dep in array v_link[2:] loop
        if jsonb_typeof(v_old -> v_dep) <> 'null' and (v_new -> v_dep) is not distinct from (v_old -> v_dep) then
          v_patch := v_patch || jsonb_build_object(v_dep, null);
        end if;
      end loop;
    end if;
  end loop;

  -- C. A version change reseals the whole row or nothing. An empty alias index ('{}', jsonb '[]')
  -- is the same under every key version, so it is no sealed value to rewrite.
  if (v_new -> 'key_version') is distinct from (v_old -> 'key_version') then
    foreach v_dep in array v_sealed loop
      if jsonb_typeof(v_old -> v_dep) <> 'null' and (v_old -> v_dep) <> '[]'::jsonb
         and (v_new -> v_dep) is not distinct from (v_old -> v_dep)
         and not (v_patch ? v_dep) then
        raise exception 'seal_guard_partial_reseal'
          using errcode = 'P0001',
                detail = format('%I.%I kept its sealed value across a key_version change', tg_table_name, v_dep);
      end if;
    end loop;
  end if;

  -- D. Nothing sealed left: no version to name, whatever the statement set. An empty alias index
  -- does not count (rule C).
  if jsonb_typeof(v_new -> 'key_version') <> 'null'
     and not exists (select 1 from unnest(v_sealed) c
                      where not (v_patch ? c) and jsonb_typeof(v_new -> c) <> 'null'
                        and (v_new -> c) <> '[]'::jsonb) then
    v_patch := v_patch || jsonb_build_object('key_version', null);
  end if;

  if v_patch = '{}'::jsonb then
    return new;
  end if;

  return jsonb_populate_record(new, v_patch);
end;
$$;

revoke all on function private.seal_guard() from public, anon, authenticated, service_role;

comment on function private.seal_guard() is
  'GOO-1026 (decision 031 step 5): keeps sealed values consistent with plaintext-only writers. '
  'B: re-own nulls every sealed value, blind index and key_version. A: a plaintext change nulls each '
  'dependent the statement did not rewrite. C: a key_version change that keeps a sealed value raises '
  'seal_guard_partial_reseal. D: a row with nothing sealed never keeps a key_version, on INSERT or UPDATE. '
  'Arguments: ''plain:dep[:dep]''.';

-- 5. parts_preserve_user_corrections keeps the sealed copy of what it keeps -------------------------
-- Restated from 20260920000019 with three assignments added; same signature, owner, search_path
-- and ACL (CREATE OR REPLACE keeps them; the revoke is restated unchanged).
create or replace function public.parts_preserve_user_corrections()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  -- GOO-1026: a write that changes key_version (a step-6 dual write after a key rotation) cannot
  -- keep OLD's sealed copies: they are under the old version, and the guard's rule C would refuse
  -- the row. The restored plaintext stays; its sealed copies are dropped for the sealer to refill.
  v_same_version constant boolean := new.key_version is not distinct from old.key_version;
begin
  if coalesce(current_setting('app.part_corrections', true), '') = 'rpc' then
    return new;
  end if;
  if old.role_category_set_by = 'user' then
    new.role_category        := old.role_category;
    new.role_category_set_by := old.role_category_set_by;
  end if;
  if old.description_set_by = 'user' then
    new.description        := old.description;
    new.description_set_by := old.description_set_by;
    -- GOO-1026: the user's text and its sealed copy travel together, NULL included. A worker's
    -- dual write must not leave the model's ciphertext beside the user's plaintext.
    new.description_enc    := case when v_same_version then old.description_enc end;
  end if;
  -- name_aliases is the other half of the same hazard: an old worker does not read it, so
  -- it cannot redirect an appearance onto a renamed part, but neither can it damage the
  -- list. Only the RPCs below write it, and they run with the bypass set.
  new.name_aliases     := old.name_aliases;
  -- GOO-1026: and its sealed copy and blind indexes with it, NULL included (dropped across a
  -- key_version change, as above).
  new.name_aliases_enc := case when v_same_version then old.name_aliases_enc end;
  new.alias_bidx       := case when v_same_version then old.alias_bidx end;
  return new;
end;
$$;

revoke all on function public.parts_preserve_user_corrections() from public, anon, authenticated;

-- 6. One guard per table --------------------------------------------------------------------------

drop trigger if exists zz_seal_guard on public.entries;
create trigger zz_seal_guard before insert or update on public.entries
  for each row execute function private.seal_guard(
    'transcript:transcript_enc',
    'cleaned_transcript:cleaned_transcript_enc',
    'summary:summary_enc',
    'title:title_enc',
    'reflection:reflection_enc',
    'themes:themes_enc',
    'mood_primary:mood_primary_enc',
    'mood_score:mood_score_enc',
    'letter_addressee_name:letter_addressee_name_enc',
    'embedding_1024:embedding_1024_enc');

drop trigger if exists zz_seal_guard on public.entry_parts;
create trigger zz_seal_guard before insert or update on public.entry_parts
  for each row execute function private.seal_guard(
    'name:name_enc',
    'quote:quote_enc',
    'sentiment:sentiment_enc');

drop trigger if exists zz_seal_guard on public.entry_persons;
create trigger zz_seal_guard before insert or update on public.entry_persons
  for each row execute function private.seal_guard(
    'name:name_enc',
    'context:context_enc',
    'triggered_parts:triggered_parts_enc');

drop trigger if exists zz_seal_guard on public.parts;
create trigger zz_seal_guard before insert or update on public.parts
  for each row execute function private.seal_guard(
    'name:name_enc',
    'canonical_name:name_bidx',
    'name_aliases:name_aliases_enc:alias_bidx',
    'description:description_enc',
    'summary:summary_enc',
    'triggers:triggers_enc',
    'beliefs:beliefs_enc',
    'embedding_1024:embedding_1024_enc');

drop trigger if exists zz_seal_guard on public.persons;
create trigger zz_seal_guard before insert or update on public.persons
  for each row execute function private.seal_guard(
    'name:name_enc',
    'canonical_name:name_bidx',
    'name_aliases:name_aliases_enc:alias_bidx',
    'relationship:relationship_enc',
    'summary:summary_enc',
    'valence:valence_enc',
    'embedding_1024:embedding_1024_enc');

drop trigger if exists zz_seal_guard on public.insights;
create trigger zz_seal_guard before insert or update on public.insights
  for each row execute function private.seal_guard(
    'title:title_enc',
    'body:body_enc',
    'detail_body:detail_body_enc');

drop trigger if exists zz_seal_guard on public.memory;
create trigger zz_seal_guard before insert or update on public.memory
  for each row execute function private.seal_guard(
    'summary:summary_enc',
    'key_insights:key_insights_enc',
    'active_parts:active_parts_enc',
    'recurring_themes:recurring_themes_enc',
    'trigger_patterns:trigger_patterns_enc',
    'growth_areas:growth_areas_enc');

drop trigger if exists zz_seal_guard on public.forecasts;
create trigger zz_seal_guard before insert or update on public.forecasts
  for each row execute function private.seal_guard(
    'mood_trajectory:mood_trajectory_enc',
    'predicted_mood:predicted_mood_enc',
    'risk_factors:risk_factors_enc',
    'protective_factors:protective_factors_enc');

drop trigger if exists zz_seal_guard on public.prompts;
create trigger zz_seal_guard before insert or update on public.prompts
  for each row execute function private.seal_guard(
    'text:text_enc',
    'payload:payload_enc');

drop trigger if exists zz_seal_guard on public.part_suggestions;
create trigger zz_seal_guard before insert or update on public.part_suggestions
  for each row execute function private.seal_guard(
    'name:name_enc',
    'canonical_name:name_bidx',
    'description:description_enc',
    'triggers:triggers_enc',
    'beliefs:beliefs_enc',
    'evidence:evidence_enc');

drop trigger if exists zz_seal_guard on public.part_relationships;
create trigger zz_seal_guard before insert or update on public.part_relationships
  for each row execute function private.seal_guard(
    'evidence:evidence_enc');

drop trigger if exists zz_seal_guard on public.part_visits;
create trigger zz_seal_guard before insert or update on public.part_visits
  for each row execute function private.seal_guard(
    'label:label_enc',
    'note:note_enc');

drop trigger if exists zz_seal_guard on public.part_merge_history;
create trigger zz_seal_guard before insert or update on public.part_merge_history
  for each row execute function private.seal_guard(
    'snapshot:snapshot_enc');

-- 7. The seal_backfill queue ----------------------------------------------------------------------
-- Guarded so a retry succeeds; the existing queues used a bare create (init, 20260702000001,
-- 20260724000001). pgmq.create grants nothing beyond the owner and pg_monitor, which is the ACL of
-- every other queue; no producer exists until steps 6/8.
do $$
begin
  if not exists (select 1 from pgmq.list_queues() where queue_name = 'seal_backfill') then
    perform pgmq.create('seal_backfill');
  end if;
end
$$;

-- 8. export_account_data drops every new column -----------------------------------------------------
-- Restated from pg_get_functiondef on a freshly reset database; only c_dropped, the `- c_dropped`
-- on each sealed table and the merge-snapshot walk differ. CREATE OR REPLACE keeps the oid, owner,
-- SECURITY DEFINER, STABLE, search_path, statement_timeout and ACL.
create or replace function public.export_account_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET statement_timeout TO '30s'
AS $function$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_account jsonb;
  -- Removed from every row. A new vector column on an exported table must be named here:
  -- export_covers_every_account_table_test.sql fails until it is. So must every sealed sibling
  -- (`<col>_enc`), blind index (`*_bidx`) and `key_version` (GOO-1026, decision 031 step 5): the
  -- export stays the plaintext copy it was until the vault decrypts it (step 13).
  c_dropped constant text[] := array['embedding', 'embedding_hash', 'embedding_1024',
                                     'embedding_1024_hash', 'fcm_token', 'key_version',
                                     'name_bidx', 'alias_bidx', 'active_parts_enc', 'beliefs_enc',
                                     'body_enc', 'cleaned_transcript_enc', 'context_enc',
                                     'description_enc', 'detail_body_enc', 'embedding_1024_enc',
                                     'evidence_enc', 'growth_areas_enc', 'key_insights_enc',
                                     'label_enc', 'letter_addressee_name_enc', 'mood_primary_enc',
                                     'mood_score_enc', 'mood_trajectory_enc', 'name_aliases_enc',
                                     'name_enc', 'note_enc', 'payload_enc', 'predicted_mood_enc',
                                     'protective_factors_enc', 'quote_enc', 'recurring_themes_enc',
                                     'reflection_enc', 'relationship_enc', 'risk_factors_enc',
                                     'snapshot_enc', 'summary_enc', 'text_enc', 'themes_enc',
                                     'title_enc', 'transcript_enc', 'trigger_patterns_enc',
                                     'triggered_parts_enc', 'triggers_enc', 'sentiment_enc',
                                     'valence_enc'];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'export_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);

  select jsonb_build_object('id', u.id, 'created_at', u.created_at,
                            'is_anonymous', u.is_anonymous, 'email', u.email, 'phone', u.phone)
    into v_account
    from auth.users u
   where u.id = v_uid;
  if v_account is null then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  return jsonb_build_object(
    'format', 'goodparts-account-export',
    'format_version', 1,
    'exported_at', now(),
    'account', v_account,
    'profile', (select to_jsonb(t) - c_dropped from public.profiles t where t.user_id = v_uid),
    'entries', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entries t where t.user_id = v_uid), '[]'::jsonb),
    'entry_imports', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_imports t where t.user_id = v_uid), '[]'::jsonb),
    'entry_parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entry_parts t where t.user_id = v_uid), '[]'::jsonb),
    'entry_persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entry_persons t where t.user_id = v_uid), '[]'::jsonb),
    'parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts t where t.user_id = v_uid), '[]'::jsonb),
    'persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.persons t where t.user_id = v_uid), '[]'::jsonb),
    'part_relationships', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.part_relationships t where t.user_id = v_uid), '[]'::jsonb),
    -- The snapshot holds whole rows as they were before a merge: the two parts (embeddings
    -- included), their entry_parts and relationships. Since GOO-1026 those rows carry sealed
    -- siblings, blind indexes and key_version too. Each object in the snapshot, and each object
    -- in an array in it, drops c_dropped, so a snapshot reads as one taken before expand.
    'part_merge_history', coalesce((
      select jsonb_agg(
               (to_jsonb(t) - 'snapshot' - c_dropped)
               || jsonb_build_object('snapshot', case when jsonb_typeof(t.snapshot) <> 'object'
                    -- No writer makes one; such a snapshot is exported as stored, never failing
                    -- the export (GOO-1023's scrub skips the same case).
                    then t.snapshot else (
                    select coalesce(jsonb_object_agg(s.key,
                             case jsonb_typeof(s.value)
                               when 'object' then s.value - c_dropped
                               when 'array' then (
                                 select coalesce(jsonb_agg(
                                          case when jsonb_typeof(e.value) = 'object'
                                               then e.value - c_dropped else e.value end
                                          order by e.ordinality), '[]'::jsonb)
                                   from jsonb_array_elements(s.value) with ordinality e(value, ordinality))
                               else s.value
                             end), '{}'::jsonb)
                      from jsonb_each(t.snapshot) s) end)
               order by t.created_at, t.id)
        from public.part_merge_history t where t.user_id = v_uid), '[]'::jsonb),
    'part_depth_consents', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.updated_at, t.part_id)
        from public.part_depth_consents t where t.user_id = v_uid), '[]'::jsonb),
    'part_visits', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.started_at, t.id)
        from public.part_visits t where t.user_id = v_uid), '[]'::jsonb),
    'part_suggestions', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.part_suggestions t where t.user_id = v_uid), '[]'::jsonb),
    'insights', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.insights t where t.user_id = v_uid), '[]'::jsonb),
    'insight_entries', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.entry_id)
        from public.insight_entries t where t.user_id = v_uid), '[]'::jsonb),
    -- No user_id of its own: keyed through the caller's insights.
    'insight_parts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.part_id)
        from public.insight_parts t
        join public.insights i on i.id = t.insight_id
       where i.user_id = v_uid), '[]'::jsonb),
    'prompts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.prompts t where t.user_id = v_uid), '[]'::jsonb),
    'forecast', (select to_jsonb(t) - c_dropped from public.forecasts t where t.user_id = v_uid),
    'memory', (select to_jsonb(t) - c_dropped from public.memory t where t.user_id = v_uid),
    -- The account's learned parts only: rows with no user_id are the shared corpus.
    'parts_knowledge_base', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts_knowledge_base t where t.user_id = v_uid), '[]'::jsonb),
    'reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'processing_withdrawals', coalesce((
      select jsonb_agg(to_jsonb(t) - 'note' order by t.requested_at, t.id)
        from public.processing_withdrawals t where t.user_id = v_uid), '[]'::jsonb),
    -- The account's own privacy requests, from any channel, with exactly the fields
    -- my_rights_requests() returns: never the note, the reasons, handled_by, auth_method or the
    -- account id, which are the operator's record. No cap (my_rights_requests stops at 50).
    'rights_requests', coalesce((
      select jsonb_agg(jsonb_build_object(
               'ref', t.ref, 'kind', t.kind, 'channel', t.channel,
               'received_at', t.received_at, 'acknowledged_at', t.acknowledged_at,
               'ack_due_at', t.ack_due_at, 'due_at', coalesce(t.extended_due_at, t.due_at),
               'extended', t.extended_at is not null, 'responded_at', t.responded_at,
               'outcome', t.outcome, 'appeal_received_at', t.appeal_received_at,
               'appeal_due_at', t.appeal_due_at, 'appeal_decided_at', t.appeal_decided_at,
               'appeal_outcome', t.appeal_outcome)
             order by t.received_at, t.id)
        from public.rights_requests t where t.account_uid = v_uid), '[]'::jsonb),
    -- Which security notices the account acknowledged, and when, with the notice's app and the
    -- title it was shown. notice_id is the version: published text is never edited, a correction
    -- is a new notice. Never the operator's fields (created_by, published_by, ...) or account ids.
    -- Acks carried from a claimed anonymous journal are included and flagged, as consents are.
    'security_notice_acks', coalesce((
      select jsonb_agg(jsonb_build_object(
               'notice_id', t.notice_id, 'app', n.app, 'title', n.title,
               'acked_at', t.acked_at, 'carried', t.user_id <> v_uid)
             order by t.acked_at, t.id)
        from public.security_notice_acks t
        join public.security_notices n on n.id = t.notice_id
       where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb),
    -- Simple Rituals, from its app-owned schema when this database has it (see the function above).
    'part_relationship_evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
               'relationship_id', e.relationship_id, 'entry_id', e.entry_id,
               'source_kind', e.source_kind, 'first_seen_at', e.first_seen_at, 'type', e.type)
             order by e.first_seen_at, e.relationship_id, e.entry_id)
        from public.part_relationship_evidence e where e.user_id = v_uid), '[]'::jsonb),
    'simplerituals', public.export_account_data_simplerituals(v_uid),
    -- Live rows first, then newest, as my_consents orders them; no cap.
    'consents', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'kind', t.kind, 'app', t.app, 'version', t.version,
               'disclosure_sha256', t.disclosure_sha256, 'channel', t.channel,
               'granted_at', t.granted_at, 'recorded_at', t.recorded_at,
               'revoked_at', t.revoked_at, 'revoked_by', t.revoked_by,
               'carried', t.user_id <> v_uid)
             order by (t.revoked_at is null) desc, t.recorded_at desc, t.id desc)
        from public.consents t where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb)
  );
end;
$function$;

-- 9. Validate the CHECKs, one statement per constraint -------------------------------------------
-- squawk assumes one transaction (.squawk.toml), where VALIDATE would hold the ADD's lock. The CLI
-- runs these as separate statements, so it does not. One constraint per statement, because the
-- lint exemption covers a single subcommand. Every new column is NULL, so each scan is trivial.
alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_letter_shape;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_key_version_range;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_transcript_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_cleaned_transcript_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_summary_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_title_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_reflection_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_themes_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_mood_primary_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_mood_score_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_letter_addressee_name_enc_sealed;

alter table public.entries
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entries_embedding_1024_enc_sealed;

alter table public.entry_parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_parts_key_version_range;

alter table public.entry_parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_parts_name_enc_sealed;

alter table public.entry_parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_parts_quote_enc_sealed;

alter table public.entry_parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_parts_sentiment_enc_sealed;

alter table public.entry_persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_persons_key_version_range;

alter table public.entry_persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_persons_name_enc_sealed;

alter table public.entry_persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_persons_context_enc_sealed;

alter table public.entry_persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint entry_persons_triggered_parts_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_key_version_range;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_name_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_name_aliases_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_description_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_summary_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_triggers_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_beliefs_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_embedding_1024_enc_sealed;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_name_bidx_length;

alter table public.parts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint parts_alias_bidx_length;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_key_version_range;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_name_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_name_aliases_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_relationship_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_valence_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_summary_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_embedding_1024_enc_sealed;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_name_bidx_length;

alter table public.persons
  -- squawk-ignore constraint-missing-not-valid
  validate constraint persons_alias_bidx_length;

alter table public.insights
  -- squawk-ignore constraint-missing-not-valid
  validate constraint insights_key_version_range;

alter table public.insights
  -- squawk-ignore constraint-missing-not-valid
  validate constraint insights_title_enc_sealed;

alter table public.insights
  -- squawk-ignore constraint-missing-not-valid
  validate constraint insights_body_enc_sealed;

alter table public.insights
  -- squawk-ignore constraint-missing-not-valid
  validate constraint insights_detail_body_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_key_version_range;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_summary_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_key_insights_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_active_parts_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_recurring_themes_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_trigger_patterns_enc_sealed;

alter table public.memory
  -- squawk-ignore constraint-missing-not-valid
  validate constraint memory_growth_areas_enc_sealed;

alter table public.forecasts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint forecasts_key_version_range;

alter table public.forecasts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint forecasts_mood_trajectory_enc_sealed;

alter table public.forecasts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint forecasts_predicted_mood_enc_sealed;

alter table public.forecasts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint forecasts_risk_factors_enc_sealed;

alter table public.forecasts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint forecasts_protective_factors_enc_sealed;

alter table public.prompts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint prompts_key_version_range;

alter table public.prompts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint prompts_text_enc_sealed;

alter table public.prompts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint prompts_payload_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_key_version_range;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_name_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_description_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_triggers_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_beliefs_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_evidence_enc_sealed;

alter table public.part_suggestions
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_suggestions_name_bidx_length;

alter table public.part_relationships
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_relationships_key_version_range;

alter table public.part_relationships
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_relationships_evidence_enc_sealed;

alter table public.part_visits
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_visits_key_version_range;

alter table public.part_visits
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_visits_label_enc_sealed;

alter table public.part_visits
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_visits_note_enc_sealed;

alter table public.part_merge_history
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_merge_history_key_version_range;

alter table public.part_merge_history
  -- squawk-ignore constraint-missing-not-valid
  validate constraint part_merge_history_snapshot_enc_sealed;

reset lock_timeout;
reset statement_timeout;
