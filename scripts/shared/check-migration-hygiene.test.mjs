import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compareToManifest,
  extractRaises,
  extractRejectionCodes,
  findDuplicateVersions,
  findMalformed,
  findAdded,
  findOutOfOrder,
  findUntracked,
  parseBackfilledVersions,
  parseParamTypes,
  parseRefTypes,
  parseVersion,
  resolveEffectiveDefinitions,
  resolveSuffixValues,
  scanFunctionEvents,
  stripSqlComments,
} from './check-migration-hygiene.mjs';

// The four real filenames from the GOO-347 drift, so the cases below are the ones that
// actually happened rather than invented ones.
const TIP = '20260731000001_insight_entries.sql';
const BEHIND_TIP = '20260729140001_idempotent_replay_re_admit_failed.sql';
const ALSO_BEHIND = '20260730000001_cache_entity_embeddings.sql';
const AHEAD = '20260804000001_revoke_client_update_on_parts.sql';

test('parseVersion reads the 14-digit prefix', () => {
  assert.equal(parseVersion(TIP), '20260731000001');
});

test('parseVersion rejects a name that merely contains a timestamp', () => {
  // This sorts by its full string, so it would order nowhere near where its author
  // expected — which is exactly the kind of surprise the anchoring exists to stop.
  assert.equal(parseVersion('copy_of_20260101000000_x.sql'), null);
});

test('parseVersion rejects short, long, and non-numeric prefixes', () => {
  assert.equal(parseVersion('2026073100_short.sql'), null);
  assert.equal(parseVersion('202607310000011_long.sql'), null);
  assert.equal(parseVersion('2026073100000x_bad.sql'), null);
});

test('parseVersion rejects a version with no name', () => {
  assert.equal(parseVersion('20260731000001.sql'), null);
  assert.equal(parseVersion('20260731000001_.sql'), null);
});

test('findMalformed reports every bad name at once', () => {
  const bad = findMalformed([TIP, 'notes.sql', '123_x.sql']);
  assert.deepEqual(bad, ['notes.sql', '123_x.sql']);
});

test('findMalformed passes a clean set', () => {
  assert.deepEqual(findMalformed([TIP, AHEAD]), []);
});

test('findDuplicateVersions catches two files claiming one version', () => {
  const dupes = findDuplicateVersions([
    '20260731000001_insight_entries.sql',
    '20260731000001_insight_entries_v2.sql',
    AHEAD,
  ]);
  assert.equal(dupes.length, 1);
  assert.equal(dupes[0].version, '20260731000001');
  assert.deepEqual(dupes[0].files, [
    '20260731000001_insight_entries.sql',
    '20260731000001_insight_entries_v2.sql',
  ]);
});

test('findDuplicateVersions ignores files it cannot parse', () => {
  // Two unparseable names are the malformed check's problem, not a version collision.
  assert.deepEqual(findDuplicateVersions(['notes.sql', 'other.sql']), []);
});

test('findOutOfOrder flags a migration added before the base tip', () => {
  // The exact GOO-347 case: both of these predate the remote tip, so `db push`
  // refused and applied NOTHING — including the two later ones that were fine.
  const out = findOutOfOrder([TIP], [BEHIND_TIP, ALSO_BEHIND]);
  assert.deepEqual(
    out.map((m) => m.name),
    [BEHIND_TIP, ALSO_BEHIND],
  );
  assert.equal(out[0].tip, '20260731000001');
});

test('findOutOfOrder allows a migration added after the base tip', () => {
  assert.deepEqual(findOutOfOrder([TIP], [AHEAD]), []);
});

test('findOutOfOrder treats a tie with the base tip as out of order', () => {
  // The database cannot hold two rows for one version, so a tie is not "in order".
  const out = findOutOfOrder([TIP], ['20260731000001_something_else.sql']);
  assert.equal(out.length, 1);
});

// GOO-434 — the two incidents, with their real filenames, classified by KIND. The
// numeric <= guard above caught both shapes all along; what failed in practice was the
// reporting (one generic "inserted before the remote tip" message sent incident 2's
// repair the wrong way) and ref freshness at push time (the hook compared against a
// stale origin/master). The kind field is what lets the reporter say the right thing.

test('findOutOfOrder classifies same-version-different-name as a version collision (GOO-434 incident 2)', () => {
  // 2026-08-13: two open branches both minted 20260813000002. The second to merge
  // failed CI with `duplicate key ... schema_migrations_pkey (23505)` — not the
  // behind-tip refusal, so the behind-tip repair text ("rename to after the tip" vs
  // "repair --status applied") did not describe it, and the preview-branch reset both
  // incidents needed was nowhere in the message.
  const out = findOutOfOrder(
    ['20260813000001_role_category_self_note.sql', '20260813000002_entry_parts_stance.sql'],
    ['20260813000002_hot_path_fk_indexes.sql'],
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'version-collision');
});

test('findOutOfOrder classifies behind-the-tip-colliding-with-nothing as behind-tip (GOO-434 incident 1)', () => {
  // 2026-08-12: #118 carried 20260812000001 while #120 merged 20260812000002 first.
  // No version collided — the branch's file was simply older than the new tip, which
  // `db push` refuses wholesale.
  const out = findOutOfOrder(
    ['20260812000002_transcription_timeout_error_code.sql'],
    ['20260812000001_subject_assert_distinguishes_fresh_admit.sql'],
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'behind-tip');
});

test('findOutOfOrder classifies a mid-list version collision below the tip as a collision, not behind-tip', () => {
  // A version can equal a NON-tip base version: it is numerically "behind the tip" but
  // the failure mode is the duplicate-key one, and the repair is the collision repair.
  // Classification must key on set membership, not on equality with the tip alone.
  const out = findOutOfOrder(
    ['20260812000001_a.sql', '20260812000002_b.sql'],
    ['20260812000001_c.sql'],
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].kind, 'version-collision');
});

test('findOutOfOrder passes when the base has no migrations', () => {
  // The first migration in a repo has nothing to be out of order with.
  assert.deepEqual(findOutOfOrder([], [TIP]), []);
});

test('findOutOfOrder compares against the NEWEST base migration, not the last listed', () => {
  // Directory order is not version order, so the tip has to be derived by sorting.
  assert.deepEqual(findOutOfOrder([AHEAD, TIP], [BEHIND_TIP]).length, 1);
  assert.deepEqual(findOutOfOrder([AHEAD, TIP], ['20260805000001_x.sql']), []);
});

test('findOutOfOrder ignores base files it cannot parse', () => {
  // A stray file must not become the tip and reject every legitimate migration.
  assert.deepEqual(findOutOfOrder(['README.sql', TIP], [AHEAD]), []);
});

test('findUntracked reports a migration git does not know about', () => {
  // The live case at the time this was written: 20260805000003_search_entries was
  // applied to production and its file was never committed.
  const untracked = findUntracked([TIP, '20260805000003_search_entries.sql'], [TIP]);
  assert.deepEqual(untracked, ['20260805000003_search_entries.sql']);
});

test('findUntracked passes when every file is tracked', () => {
  assert.deepEqual(findUntracked([TIP, AHEAD], [AHEAD, TIP]), []);
});

test('findUntracked does not care that git tracks a file no longer on disk', () => {
  // A deleted-but-still-tracked migration is a different problem (and migrations are
  // append-only by decision 006). This check is about the disk-ahead direction only.
  assert.deepEqual(findUntracked([TIP], [TIP, AHEAD]), []);
});

// --- the backfill escape ------------------------------------------------------------
// A migration production already applied is not pending, so `db push` will not refuse
// it — but this script has no production access and cannot tell. The escape is an
// explicit assertion rather than a silent exemption, because the alternative fix
// (renaming) is the one thing that must not happen: a rename makes an applied
// migration look pending and the next push re-runs it.

test('parseBackfilledVersions reads bare versions and ignores comments', () => {
  const text = [
    '# a comment',
    '',
    '20260805000003',
    '20260101000000  # trailing comment',
    '   ',
  ].join('\n');
  assert.deepEqual([...parseBackfilledVersions(text)].sort(), ['20260101000000', '20260805000003']);
});

test('parseBackfilledVersions ignores anything that is not a bare version', () => {
  // Ignored rather than guessed at: a filename or a partial version must not silently
  // exempt something adjacent to what its author meant.
  const text = ['20260805000003_search_entries.sql', '2026080500000', 'nonsense', '#20260101000000'].join('\n');
  assert.deepEqual([...parseBackfilledVersions(text)], []);
});

test('parseBackfilledVersions on an empty file asserts nothing', () => {
  assert.equal(parseBackfilledVersions('').size, 0);
});

test('findOutOfOrder skips a version asserted as already applied', () => {
  // The live case: search_entries was applied to production on 2026-08-05 and committed
  // after claim_anonymous_data (20260806000001) had already merged.
  const backfilled = new Set(['20260805000003']);
  assert.deepEqual(
    findOutOfOrder(['20260806000001_claim_anonymous_data.sql'], ['20260805000003_search_entries.sql'], backfilled),
    [],
  );
});

test('findOutOfOrder still flags an unasserted migration alongside an asserted one', () => {
  // The assertion is per-version and must not become a blanket amnesty.
  const backfilled = new Set(['20260805000003']);
  const out = findOutOfOrder(
    ['20260806000001_x.sql'],
    ['20260805000003_search_entries.sql', '20260805000004_other.sql'],
    backfilled,
  );
  assert.deepEqual(out.map((m) => m.name), ['20260805000004_other.sql']);
});

test('findOutOfOrder defaults to asserting nothing', () => {
  // Callers that pass no set get the strict behaviour, not an accidental bypass.
  assert.equal(findOutOfOrder(['20260806000001_x.sql'], ['20260805000003_y.sql']).length, 1);
});

// --- the admit-rejection manifest ----------------------------------------------------
// The client deletes a just-uploaded audio object when the admit RPC's rejection proves
// no entry row references it. That whitelist is a hand-maintained mirror of a server
// fact, and GOO-429 is what happens when the mirror lags: `subject_not_owned` was raised
// on both the fresh path and the re-admit path, the client could not tell them apart, and
// the fix splits the message. Nothing would have failed if the split had been made and
// the client left alone — so these are the tests for the thing that now fails.
//
// The fixtures below are trimmed from the real functions in
// 20260812000003_subject_assert_distinguishes_fresh_admit.sql rather than invented, so a
// change to how those are written breaks these tests too.

const ASSERT_SQL = `
create or replace function public.assert_subject_owned(
  p_kind         text,
  p_id           uuid,
  p_uid          uuid,
  p_entry_exists boolean
) returns void
language plpgsql
security definer
as $$
declare
  v_ok     boolean;
  -- Suffixed when NO entry exists yet, because that is the case the caller may act on.
  v_suffix text := case when p_entry_exists then '' else '_no_entry' end;
begin
  if p_kind is null or p_id is null then
    raise exception using message = 'subject_incomplete' || v_suffix, errcode = '22023';
  end if;
  if not v_ok then
    raise exception using message = 'subject_not_owned' || v_suffix, errcode = '42501';
  end if;
end;
$$;
`;

const ADMIT_SQL = `
create or replace function public.submit_audio_entry(
  p_storage_path   text,
  p_audio_duration numeric default null
) returns uuid
language plpgsql
as $$
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid, v_re_admit);
end;
$$;
`;

/** A manifest that exactly describes ASSERT_SQL + ADMIT_SQL. */
const MANIFEST = {
  codes: {
    not_authenticated: {
      sqlstate: '28000',
      raisedIn: ['submit_audio_entry'],
      provesNoEntryRow: true,
      noEntryRowProof: 'ordering',
      why: 'Checked before any lookup or write.',
    },
    subject_incomplete: {
      sqlstate: '22023',
      raisedIn: ['assert_subject_owned'],
      provesNoEntryRow: false,
      noEntryRowProof: 'none',
      why: 'A failed row committed earlier already points at the object.',
    },
    subject_incomplete_no_entry: {
      sqlstate: '22023',
      raisedIn: ['assert_subject_owned'],
      provesNoEntryRow: true,
      noEntryRowProof: 'ordering',
      why: 'The server states the replay lookup found nothing.',
    },
    subject_not_owned: {
      sqlstate: '42501',
      raisedIn: ['assert_subject_owned'],
      provesNoEntryRow: false,
      noEntryRowProof: 'none',
      why: 'A failed row committed earlier already points at the object.',
    },
    subject_not_owned_no_entry: {
      sqlstate: '42501',
      raisedIn: ['assert_subject_owned'],
      provesNoEntryRow: true,
      noEntryRowProof: 'ordering',
      why: 'The server states the replay lookup found nothing.',
    },
  },
};

const files = (...sql) => sql.map((s, i) => ({ file: `fixture-${i}.sql`, sql: s }));
const codesOf = (...sql) => extractRejectionCodes(resolveEffectiveDefinitions(files(...sql)));

// --- reading the SQL -----------------------------------------------------------------

test('stripSqlComments drops a commented-out definition', () => {
  // These migrations carry long prose, and some of it quotes SQL. A create inside a
  // comment must not register as a definition.
  const clean = stripSqlComments('-- create or replace function public.submit_entry(\nselect 1;');
  assert.equal(clean.includes('create'), false);
});

test('stripSqlComments leaves a double dash inside a string literal alone', () => {
  assert.equal(stripSqlComments("select 'a--b'; -- gone"), "select 'a--b'; ");
});

test('stripSqlComments drops block comments', () => {
  assert.equal(stripSqlComments('select /* why */ 1;'), 'select   1;');
});

test('scanFunctionEvents hands extractRaises a body with no comments in it', () => {
  // The raise extractor is not comment-aware on its own; it relies on this. A body whose
  // prose said "raise exception 'x'" would otherwise invent a code out of a sentence.
  const sql = ADMIT_SQL.replace('begin', "begin\n  -- raise exception 'imaginary' using errcode = '99999';");
  const [define] = scanFunctionEvents(sql, ['submit_audio_entry']);
  assert.deepEqual(
    extractRaises(define.body).flatMap((r) => r.codes),
    ['not_authenticated'],
  );
});

test('parseParamTypes takes the type and ignores the name and the default', () => {
  assert.deepEqual(parseParamTypes('p_storage_path text, p_audio_duration numeric default null'), [
    'text',
    'numeric',
  ]);
});

test('parseParamTypes keeps a multi-word type whole', () => {
  assert.deepEqual(parseParamTypes('p_at timestamp with time zone'), ['timestamp with time zone']);
});

test('parseParamTypes throws on a parameter mode rather than guessing', () => {
  // `out v_id uuid` would otherwise read as a parameter named `out` of type `v_id uuid`,
  // which keys the definition under a signature that no drop will ever match.
  assert.throws(() => parseParamTypes('out v_id uuid'), /parameter modes/);
});

test('parseParamTypes throws on a parameter it cannot split into a name and a type', () => {
  assert.throws(() => parseParamTypes('uuid'), /name and a type/);
});

test('parseRefTypes normalizes the argument list of a drop', () => {
  assert.deepEqual(parseRefTypes(' TEXT ,  uuid,uuid '), ['text', 'uuid', 'uuid']);
});

// --- replaying the migrations --------------------------------------------------------

test('scanFunctionEvents returns a drop and a create in source order', () => {
  // 20260812000003 drops the 3-arg assert and creates the 4-arg one below it. Replaying
  // those two the other way round leaves the dropped form live and the new one gone.
  const events = scanFunctionEvents(
    `drop function if exists public.assert_subject_owned(text, uuid, uuid);\n${ASSERT_SQL}`,
    ['assert_subject_owned'],
  );
  assert.deepEqual(
    events.map((e) => [e.kind, e.key]),
    [
      ['drop', 'assert_subject_owned(text, uuid, uuid)'],
      ['define', 'assert_subject_owned(text, uuid, uuid, boolean)'],
    ],
  );
});

test('resolveEffectiveDefinitions keeps overloads apart instead of keying by name', () => {
  // submit_entry really does have two live forms: the six-argument implementation and a
  // three-argument `language sql` delegator. Keying by name would drop one of them, and
  // the one it drops raises nothing today only by luck.
  const delegator = `
create or replace function public.submit_audio_entry(p_storage_path text) returns uuid
language sql as $$ select public.submit_audio_entry(p_storage_path, null::numeric); $$;
`;
  const live = resolveEffectiveDefinitions(files(ADMIT_SQL, delegator), ['submit_audio_entry']);
  assert.deepEqual(
    [...live.keys()].sort(),
    ['submit_audio_entry(text)', 'submit_audio_entry(text, numeric)'],
  );
});

test('resolveEffectiveDefinitions lets a later drop remove an earlier definition', () => {
  const live = resolveEffectiveDefinitions(
    files(ASSERT_SQL, 'drop function if exists public.assert_subject_owned(text, uuid, uuid, boolean);'),
    ['assert_subject_owned'],
  );
  assert.equal(live.size, 0);
});

test('resolveEffectiveDefinitions takes the LAST definition of a signature', () => {
  const later = ASSERT_SQL.replace('subject_not_owned', 'subject_refused');
  const live = resolveEffectiveDefinitions(files(ASSERT_SQL, later), ['assert_subject_owned']);
  assert.equal([...live.values()][0].body.includes('subject_refused'), true);
});

// --- reading the raises --------------------------------------------------------------

test('resolveSuffixValues reads both branches out of the declare initialiser', () => {
  // Read from the SQL, not hardcoded: changing the suffix in a migration has to change
  // the codes this check demands, or the check would agree with a stale manifest.
  assert.deepEqual(resolveSuffixValues(ASSERT_SQL, 'v_suffix'), ['', '_no_entry']);
});

test('resolveSuffixValues throws when the variable is never declared', () => {
  assert.throws(() => resolveSuffixValues('begin end;', 'v_suffix'), /no "v_suffix .* declaration/);
});

test('extractRaises reads the literal form with its errcode', () => {
  assert.deepEqual(extractRaises("raise exception 'not_authenticated' using errcode = '28000';"), [
    { codes: ['not_authenticated'], sqlstate: '28000', statement: "raise exception 'not_authenticated' using errcode = '28000'" },
  ]);
});

test('extractRaises expands the concatenated form into BOTH concrete codes', () => {
  // This is the GOO-429 shape. One raise, two meanings: `subject_not_owned` says a failed
  // row already references the audio, `subject_not_owned_no_entry` says nothing does. A
  // check that recorded only the stem would classify neither.
  const codes = extractRaises(ASSERT_SQL).flatMap((r) => r.codes);
  assert.deepEqual(codes, [
    'subject_incomplete',
    'subject_incomplete_no_entry',
    'subject_not_owned',
    'subject_not_owned_no_entry',
  ]);
});

test('extractRaises carries the sqlstate of the concatenated form onto both codes', () => {
  const notOwned = extractRaises(ASSERT_SQL).find((r) => r.codes.includes('subject_not_owned'));
  assert.equal(notOwned.sqlstate, '42501');
  assert.deepEqual(notOwned.codes, ['subject_not_owned', 'subject_not_owned_no_entry']);
});

test('extractRaises THROWS on a raise it cannot parse instead of skipping it', () => {
  // The failure mode this whole check exists to avoid. A parser that shrugs at an
  // unfamiliar raise still prints a pass, which is worse than having no parser at all
  // because it looks like a guarantee.
  assert.throws(() => extractRaises("raise exception 'no_errcode_here';"), /cannot read this raise/);
});

test('extractRaises throws on a concatenation whose suffix it cannot resolve', () => {
  assert.throws(
    () => extractRaises("raise exception using message = 'subject_not_owned' || v_mystery, errcode = '42501';"),
    /no "v_mystery .* declaration/,
  );
});

test('extractRejectionCodes merges the same code raised by two functions', () => {
  const both = ADMIT_SQL + ADMIT_SQL.replace('submit_audio_entry', 'submit_entry');
  const codes = extractRejectionCodes(resolveEffectiveDefinitions(files(both)));
  assert.deepEqual([...codes.get('not_authenticated').raisedIn].sort(), ['submit_audio_entry', 'submit_entry']);
});

// --- holding the manifest to it ------------------------------------------------------

test('compareToManifest passes a manifest that matches the SQL', () => {
  assert.deepEqual(compareToManifest(codesOf(ASSERT_SQL, ADMIT_SQL), MANIFEST), {
    missing: [],
    stale: [],
    mismatched: [],
    invalid: [],
  });
});

test('compareToManifest FAILS when a migration adds a raise nobody classified', () => {
  // The entire point. Someone adds a rejection, the client's whitelist stays as it was,
  // and today nothing notices — this is the thing that now goes red in the same PR.
  const withNewRaise = ASSERT_SQL.replace(
    'begin',
    "begin\n  raise exception 'subject_archived' using errcode = '22023';",
  );
  const { missing } = compareToManifest(codesOf(withNewRaise, ADMIT_SQL), MANIFEST);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /^subject_archived \(sqlstate 22023, raised in assert_subject_owned\)$/);
});

test('compareToManifest FAILS when a new suffixed raise adds only its safe half', () => {
  // The near miss that is easiest to make: a reviewer sees `subject_frozen` in the
  // manifest, does not notice the suffix doubles it, and the `_no_entry` twin — the one
  // the client is allowed to DELETE audio on — goes unclassified.
  const withNewRaise = ASSERT_SQL.replace(
    'begin',
    "begin\n  raise exception using message = 'subject_frozen' || v_suffix, errcode = '22023';",
  );
  const half = {
    codes: {
      ...MANIFEST.codes,
      subject_frozen: {
        sqlstate: '22023',
        raisedIn: ['assert_subject_owned'],
        provesNoEntryRow: false,
        noEntryRowProof: 'none',
        why: 'A failed row already points at the object.',
      },
    },
  };
  const { missing } = compareToManifest(codesOf(withNewRaise, ADMIT_SQL), half);
  assert.deepEqual(missing.map((m) => m.split(' ')[0]), ['subject_frozen_no_entry']);
});

test('compareToManifest reports a manifest entry the SQL no longer raises', () => {
  // Rot in the other direction: the client may still be whitelisting a string the server
  // stopped sending, and the manifest claims to be exhaustive.
  const { stale } = compareToManifest(codesOf(ADMIT_SQL), MANIFEST);
  assert.deepEqual(stale, [
    'subject_incomplete',
    'subject_incomplete_no_entry',
    'subject_not_owned',
    'subject_not_owned_no_entry',
  ]);
});

test('compareToManifest reports an errcode that drifted', () => {
  const rekeyed = ADMIT_SQL.replace("'28000'", "'42501'");
  const { mismatched } = compareToManifest(codesOf(ASSERT_SQL, rekeyed), MANIFEST);
  assert.deepEqual(mismatched, ['not_authenticated: manifest says sqlstate 28000, SQL raises 42501']);
});

test('compareToManifest reports a call site that drifted', () => {
  const renamed = ADMIT_SQL.replace(/submit_audio_entry/g, 'submit_entry');
  const { mismatched } = compareToManifest(codesOf(ASSERT_SQL, renamed), MANIFEST);
  assert.deepEqual(mismatched, [
    'not_authenticated: manifest says raised in [submit_audio_entry], SQL raises it in [submit_entry]',
  ]);
});

test('compareToManifest refuses provesNoEntryRow on a rollback-only proof', () => {
  // `daily_quota_exceeded` is the live example: the entries insert has already run when it
  // raises, and no row survives only because the transaction aborts. That stops being true
  // the moment the insert sits inside a block with an EXCEPTION clause, so it is not a
  // proof the client may delete a recording on.
  const overclaimed = {
    codes: {
      ...MANIFEST.codes,
      not_authenticated: { ...MANIFEST.codes.not_authenticated, noEntryRowProof: 'rollback' },
    },
  };
  const { invalid } = compareToManifest(codesOf(ASSERT_SQL, ADMIT_SQL), overclaimed);
  assert.equal(invalid.length, 1);
  assert.match(invalid[0], /only "ordering" proves it/);
});

test('compareToManifest rejects an entry missing its reasoning', () => {
  // A verdict with no argument behind it is the comment this file replaced.
  const unexplained = {
    codes: { ...MANIFEST.codes, not_authenticated: { ...MANIFEST.codes.not_authenticated, why: '  ' } },
  };
  const { invalid } = compareToManifest(codesOf(ASSERT_SQL, ADMIT_SQL), unexplained);
  assert.deepEqual(invalid, ['not_authenticated: "why" must say why']);
});

test('compareToManifest rejects an unknown noEntryRowProof', () => {
  const bogus = {
    codes: { ...MANIFEST.codes, not_authenticated: { ...MANIFEST.codes.not_authenticated, noEntryRowProof: 'probably' } },
  };
  const { invalid } = compareToManifest(codesOf(ASSERT_SQL, ADMIT_SQL), bogus);
  assert.deepEqual(invalid, ['not_authenticated: "noEntryRowProof" must be one of ordering, rollback, none']);
});

test('compareToManifest treats a manifest with no codes object as unusable', () => {
  // Not "nothing to compare against, so everything is fine".
  assert.deepEqual(compareToManifest(codesOf(ADMIT_SQL), {}).invalid, ['the manifest has no "codes" object']);
});

// --- GOO-786: the letter doors are covered ------------------------------------------------

const LETTER_MIGRATION = new URL('../../supabase/migrations/20260930000001_entry_letter_addressee.sql', import.meta.url);

test('the letter migration raises only the five letter codes, all from assert_letter_addressee', async () => {
  const { readFileSync } = await import('node:fs');
  const codes = codesOf(readFileSync(LETTER_MIGRATION, 'utf8'));
  assert.deepEqual([...codes.keys()].sort(), [
    'letter_addressee_invalid',
    'letter_kind_unknown',
    'letter_part_not_owned',
    'letter_person_not_owned',
    'letter_self_is_not_a_part',
  ]);
  for (const found of codes.values()) assert.deepEqual([...found.raisedIn], ['assert_letter_addressee']);
});

test('compareToManifest FAILS when assert_letter_addressee gains a raise nobody classified', async () => {
  // ADMIT_FUNCTIONS names assert_letter_addressee, so a new rejection there is extracted and must
  // be classified. Without it in the list, this raise would reach the client unclassified.
  const { readFileSync } = await import('node:fs');
  const letterSql = readFileSync(LETTER_MIGRATION, 'utf8');
  const withNewRaise = letterSql.replace(
    "  if p_kind in ('to_self_past', 'to_self_future') then",
    "  raise exception 'letter_addressee_archived' using errcode = '22023';\n  if p_kind in ('to_self_past', 'to_self_future') then",
  );
  assert.notEqual(withNewRaise, letterSql);
  const manifest = JSON.parse(
    readFileSync(new URL('../../supabase/manifests/admit-rejection-codes.json', import.meta.url), 'utf8'),
  );
  const { missing } = compareToManifest(codesOf(withNewRaise), manifest);
  assert.deepEqual(missing, ['letter_addressee_archived (sqlstate 22023, raised in assert_letter_addressee)']);
});

test('findAdded skips a migration renamed in place (same version, old name gone)', () => {
  const base = ['20260101000000_a.sql', '20260102000000_old_name.sql'];
  const onDisk = ['20260101000000_a.sql', '20260102000000_new_name.sql', '20260103000000_b.sql'];
  assert.deepEqual(findAdded(base, onDisk), ['20260103000000_b.sql']);
});

test('findAdded still reports a second file that reuses a version whose base file remains', () => {
  const base = ['20260102000000_old_name.sql'];
  const onDisk = ['20260102000000_old_name.sql', '20260102000000_other.sql'];
  assert.deepEqual(findAdded(base, onDisk), ['20260102000000_other.sql']);
});
