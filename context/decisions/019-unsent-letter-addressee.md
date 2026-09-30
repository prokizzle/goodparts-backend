# 019 — An unsent letter's addressee: new admit doors, a name snapshot, never a send

Decided 2026-09-30 (GOO-786, parent GOO-741). Delegated to the implementer; the reasoning is below so a
later change can hold to it or reverse it knowingly.

## Context

An unsent letter is a take the user addresses to one of their parts (`to_part`), writes as one of their
parts (`from_part`), addresses to a person in their life (`to_person`), or addresses to their past or
future self (`to_self_past`, `to_self_future`). The reflection should read it as a letter: a letter TO
a part is the user speaking, and a letter FROM a part is the part speaking, which must not be blended
with the user. The app already validates the addressee's shape (`unsentLetterAddressee.ts`, GOO-782).
What was missing was a way to store it on the entry and a reflection mode that uses it.

Three constraints shaped the storage. Migrations here run statement by statement and apply to
production on merge. Users stay on old OTA bundles for weeks. The worker deploys on its own schedule.

## Decision

**Four nullable columns on `public.entries`, no foreign keys** (20260930000001):
`letter_kind`, `letter_part_id`, `letter_person_id`, `letter_addressee_name`. NOT VALID CHECK
constraints close the kind list, fix each kind's shape, and bound the name at 1–120 characters.
Every existing row is null on all four, which means "not a letter".

**New admit doors instead of re-signed ones.** `submit_letter_entry` calls the six-argument
`submit_entry` unchanged, and `submit_audio_letter_entry` calls `submit_audio_entry` unchanged. Each
then runs `assert_letter_addressee` under the account lock the nested call took, and stamps the
letter with `where letter_kind is null`. Every existing gate still runs inside the nested call:
not_authenticated, session_mismatch, the account lock, withdrawn, claimed, trial, quota and replay.
`pgmq.send` is transactional, so the worker never sees a letter entry before its letter is written. A
rejection aborts the transaction, so a fresh insert rolls back with it. A replay of an entry that
already has a letter returns it untouched, and so does a replay of an entry an EARLIER transaction
wrote without one (a plain fallback whose response was lost): that entry is already queued and
perhaps reflected. Only a row this transaction inserted or re-admitted (its `created_at` or
`updated_at` is `now()`) is stamped.

**The server resolves the addressee against the caller's own roster.** A `letter_part_id` must be one
of the caller's `parts` rows. A `letter_person_id` must be one of the caller's `persons` rows with
`kind = 'person'`; a pet or place is refused with the same code as another account's row, so the
error reveals nothing. `p_uid` is always `auth.uid()` from the wrapper. The helper has no client
grant.

**Self is not a part (the app's decision 017).** A pending part name that spells Self, compared
letters-only against the app's `SELF_NAMES`, is refused with `letter_self_is_not_a_part`. The
`parts` table does not enforce 017 (`rename_part` accepts any name), so a roster part whose name
spells Self is refused with the same code. The worker's `normalizeLetter` repeats the check and reflects such a
row generically.

**The name is a snapshot.** It is the roster name when an id was given, and the typed name otherwise.
The ids are not foreign keys, following `subject_id` (20260808000002): a part merged away or deleted
must never cascade into a journal entry. `claim_anonymous_data`, `merge_parts` and `merge_persons` are
not restated to repoint the ids. `merge_parts` leaves `subject_id` dangling too; the claim fold does
repoint `subject_id` (GOO-546) but not these ids, so a letter to an anon part folded into a same-named
account part dangles after a claim. The worker joins on the entry's own `user_id`, so a dangling or
foreign id resolves to nothing and the snapshot names the letter. A part letter whose id no longer
resolves may have addressed an exile, so its name is withheld from the model, as is a typed part name
that matches one of the owner's exiles without go-deeper consent. The worker prefers the live roster name when
the id still resolves, so a rename shows.

**Rejections never prove there is no entry row, and the take is always saved.** The five letter codes
are `provesNoEntryRow: false`, `noEntryRowProof: "none"`, `recoverable: true`. They fire after the
nested admit returned, which may have been a replay of an earlier committed row, so uploaded audio is
always kept. On any of them the app drops the addressee from the persisted job and saves the take as
a plain one. Against a database without the letter RPCs (PGRST202/42883), the app falls back to the
plain RPC.

**Reflection.** The reflect-entry stage reads the letter in its own statement (`loadLetter`), and a
database without the columns (42703/42P01) reflects generically. The crisis gate, the depth gate and
the exile-consent filter stay outside the letter. An exiled addressee is named only where an exile
would be shown by name: in an exile-forward reflection with its own go-deeper consent. Otherwise it is
"one of their parts". A part letter whose addressee resolves to an owned roster part counts that part
as present in the entry, so a letter to a named part is reflected even when enrichment tagged no
part; the exile-consent filter and the depth gate still decide whether it is shown. A LETTER section follows REFLECTION MODE in the user turn. With no letter, the
turn is byte-identical to before. Nothing is scored or measured (the app's decision 018).

**Never a send.** No column, parameter, constraint or RPC carries a recipient address, a send time or a
share state, and none should be added. A letter is private.

## GOO-601 hint (not built)

A letter can be offered as an Unblending Visit when `letter_kind` is `to_part` or `from_part` and
`letter_part_id` resolves to an owned `parts` row. No column records this and nothing reads it yet.
GOO-601 must handle an id that dangles after a merge or claim, or a restated claim fold must repoint
it as it does `subject_id`.

## Alternatives rejected

- **Re-signing `submit_entry` / `submit_audio_entry` with letter parameters.** DROP then CREATE leaves
  a window of PGRST202/PGRST203 for every client, and would also touch the three-argument delegator,
  the MCP route's named-argument call and the grant-surface test.
- **Foreign keys on the ids.** A merge or delete would cascade into, or block on, the user's journal.
- **A separate letters table.** Every read would need a join, and the entry is already the letter's
  one home.
- **Relaxing the zero-parts gate for `to_person` and the self kinds.** Out of scope here; such a letter
  with no detected part still gets no reflection, because the reflection speaks about parts and
  these kinds name none. Follow-up. A part letter is different: its addressee is a part.

## Consequences

- The worker change takes effect only once the worker is redeployed. Until then letters reflect
  generically, which is safe because the change is additive.
- Old app builds never call the letter RPCs, and their requests are unchanged.
- Adding a raise to `assert_letter_addressee` fails `check-migration-hygiene.mjs` until the manifest
  classifies it.
