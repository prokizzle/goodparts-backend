-- deletion_register.entry_id: the anchor that has to survive both things that would destroy it.
--
-- The column exists because a register row's recorded uid goes stale. claim_anonymous_data
-- re-owns entries and then DELETES the anonymous source account without reattributing this
-- table, so the confirming pass's `d.user_id = w.user_id` names an account that is gone, and
-- its other anchor -- an entry whose transcript_provider_id equals the row's ref -- cannot
-- reach an assemblyai_upload (whose ref is an upload URL no entry column holds) or a withheld
-- transcript (whose provider id was nulled in the same transaction that wrote the row). The
-- entry is the handle a claim MOVES rather than destroys, so it is what still resolves.
--
-- Two structural properties carry that, and both are the kind a later tidy-up would remove
-- without noticing:
--
--   * NO FOREIGN KEY. entries.user_id cascades from auth.users, so an FK here would delete the
--     register row at the exact moment an account deletion makes it matter -- destroying the
--     record of what the deletion could not reach, which is this table's entire purpose
--     (20260920000002's header). ON DELETE SET NULL would keep the row and silently drop the
--     anchor instead. A soft reference keeps both.
--   * NULLABLE. Every row written before 20260923000013, and every writer that has no entry to
--     name, must still be able to record a vendor copy. An unrecorded upload can never be named
--     again at all -- AssemblyAI publishes no list-uploads endpoint -- so a missing anchor must
--     degrade to no anchor, never to no row.

begin;
select plan(6);

select has_column('public', 'deletion_register', 'entry_id',
  'deletion_register carries the entry an artifact was produced for');
select col_type_is('public', 'deletion_register', 'entry_id', 'uuid',
  'the anchor is an entry id, matching public.entries.id');
select col_is_null('public', 'deletion_register', 'entry_id',
  'a writer with no entry to name still records the artifact');

-- The whole table, not just this column: user_id is FK-less for the same reason
-- (20260920000002 says so in the CREATE TABLE), and the guarantee wanted is that NOTHING
-- cascades a residue record away.
select hasnt_fk('public', 'deletion_register',
  'no foreign key can cascade a residue record away with the account it describes');

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('a1111111-1111-1111-1111-1111111111aa', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'anchor@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e1111111-1111-1111-1111-1111111111aa', 'a1111111-1111-1111-1111-1111111111aa',
        'a take', 'received');

-- What the worker writes inside the /v2/upload -> /v2/transcript gap: a vendor copy with no
-- transcript, born at the drain's ceiling because no request can ever confirm its erasure.
insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref, attempts)
values ('a1111111-1111-1111-1111-1111111111aa', 'e1111111-1111-1111-1111-1111111111aa',
        'assemblyai_upload', 'https://cdn.assemblyai.com/upload/anchor-test', 10);

-- The account goes, taking the entry with it by cascade.
delete from auth.users where id = 'a1111111-1111-1111-1111-1111111111aa';

select is(
  (select count(*)::int from public.entries where id = 'e1111111-1111-1111-1111-1111111111aa'),
  0,
  'the entry is cascaded away with its account'
);

select is(
  (select entry_id::text
     from public.deletion_register
    where artifact_ref = 'https://cdn.assemblyai.com/upload/anchor-test'),
  'e1111111-1111-1111-1111-1111111111aa',
  'the residue record outlives both, still naming the entry it came from'
);

select * from finish();
rollback;
