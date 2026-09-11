-- Seed public.parts_knowledge_base with the shared IFS archetype corpus (GOO-333).
--
-- The table has existed since the initial schema and has never held a row. Its shape
-- says exactly what it was for — `user_id` nullable with `-- null = shared corpus`,
-- `source` defaulting to 'corpus', an HNSW cosine index, server-only per rls_test — but
-- nothing ever filled it, so the design it implies has had to be explained rather than
-- read. This is the corpus that shape was waiting for.
--
-- TEXT ONLY. `embedding` is left null here and filled afterwards by the worker's
-- `POST /admin/backfill-corpus-embeddings`, because computing a vector needs a model
-- call and a migration must be deterministic and offline. The consumer must tolerate a
-- null embedding — a corpus row that has not been embedded yet is invisible to a
-- similarity search rather than wrong, which is the safe direction.
--
-- Idempotent on canonical_name, so re-running cannot duplicate an archetype and a later
-- migration can revise wording in place.
--
-- ## On the vocabulary
--
-- Twenty-two rows: 9 managers, 6 firefighters and 6 exiles, plus one unspecified
-- protector. Stated because the counts are easy to get wrong when reading the list, and
-- a pgTAP assertion depends on the total.
--
-- These are the standard Internal Family Systems categories as described in Richard
-- Schwartz's model: managers protect proactively, firefighters react once a burden is
-- already activated, exiles carry the burden. The names are the common clinical
-- shorthand rather than anything invented here, and the descriptions are written in the
-- second person because that is how the rest of this product speaks to a user.
--
-- Deliberately archetypes, not diagnoses. Nothing here names a disorder, and nothing is
-- phrased so that matching a user's part to it would read as a verdict about them.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- One row per archetype. `user_id` stays null: this is the SHARED corpus, and a null
-- owner is what distinguishes it from the per-user rows the column also allows.
insert into public.parts_knowledge_base (user_id, name, canonical_name, role_category, description, source)
values
  -- Managers — proactive protectors. They run the day so a burden never gets touched.
  (null, 'Inner Critic', 'inner_critic', 'MANAGER',
   'Judges what you do before anyone else can. Believes that getting there first makes the criticism hurt less.', 'corpus'),
  (null, 'Perfectionist', 'perfectionist', 'MANAGER',
   'Holds work back until it could not be faulted. Treats a flaw as something that would be held against you.', 'corpus'),
  (null, 'People Pleaser', 'people_pleaser', 'MANAGER',
   'Reads what others need and supplies it first. Keeps you liked, on the theory that being liked keeps you safe.', 'corpus'),
  (null, 'Controller', 'controller', 'MANAGER',
   'Plans and arranges so nothing can arrive unexpectedly. Finds uncertainty harder to sit with than effort.', 'corpus'),
  (null, 'Achiever', 'achiever', 'MANAGER',
   'Works for the next accomplishment. Treats worth as something earned again each time.', 'corpus'),
  (null, 'Analyst', 'analyst', 'MANAGER',
   'Explains a feeling rather than feels it. Thinking about the thing is steadier than being in it.', 'corpus'),
  (null, 'Worrier', 'worrier', 'MANAGER',
   'Rehearses what could go wrong. Believes anticipating the blow is what makes it survivable.', 'corpus'),
  (null, 'Caretaker', 'caretaker', 'MANAGER',
   'Attends to everyone else''s state before its own. Being needed is safer than being known.', 'corpus'),
  (null, 'Rule Follower', 'rule_follower', 'MANAGER',
   'Looks for the correct way and keeps to it. Trusts the rule more than its own judgement.', 'corpus'),

  -- Firefighters — reactive protectors. They arrive after a burden is already alight.
  (null, 'Numbing Part', 'numbing_part', 'FIREFIGHTER',
   'Turns the volume down when feeling becomes too much. Prefers flatness to pain.', 'corpus'),
  (null, 'Distractor', 'distractor', 'FIREFIGHTER',
   'Moves attention anywhere else the moment something aches. Scrolls, tidies, opens another tab.', 'corpus'),
  (null, 'Escape Artist', 'escape_artist', 'FIREFIGHTER',
   'Leaves — the room, the conversation, the plan — when staying feels unbearable.', 'corpus'),
  (null, 'Angry Protector', 'angry_protector', 'FIREFIGHTER',
   'Comes in hot to push the threat back. Heat is easier to feel than hurt.', 'corpus'),
  (null, 'Indulger', 'indulger', 'FIREFIGHTER',
   'Reaches for immediate comfort — food, spending, a drink, a screen — to interrupt distress now.', 'corpus'),
  (null, 'Shutdown Part', 'shutdown_part', 'FIREFIGHTER',
   'Goes still and far away when overwhelm arrives. Absence is its way of surviving the moment.', 'corpus'),

  -- Exiles — the burdened parts the protectors are organised around.
  (null, 'Lonely Child', 'lonely_child', 'EXILE',
   'Carries the memory of being left. Waits to be found without believing it will happen.', 'corpus'),
  (null, 'Shamed Part', 'shamed_part', 'EXILE',
   'Holds the belief that something is wrong with you rather than with what happened to you.', 'corpus'),
  (null, 'Unworthy Part', 'unworthy_part', 'EXILE',
   'Carries the sense of not being enough, regardless of evidence.', 'corpus'),
  (null, 'Frightened Part', 'frightened_part', 'EXILE',
   'Holds fear from a time when there was good reason for it, and keeps holding it after.', 'corpus'),
  (null, 'Rejected Part', 'rejected_part', 'EXILE',
   'Remembers being turned away, and expects it again in the next room.', 'corpus'),
  (null, 'Grieving Part', 'grieving_part', 'EXILE',
   'Carries a loss that was never fully mourned, and waits for permission to.', 'corpus'),

  -- Protector, unspecified. For a part that clearly guards but has not shown whether it
  -- works ahead of the burden or after it — a real and common state, not a gap.
  (null, 'Guarded Part', 'guarded_part', 'PROTECTOR',
   'Keeps something at a distance. Which burden it stands in front of is not yet clear.', 'corpus')
on conflict do nothing;

-- canonical_name is the identity used for idempotency, so it must actually be unique
-- among corpus rows. Partial, because the same column is allowed to repeat across
-- different users' rows — only the SHARED corpus needs one entry per archetype.
--
-- squawk wants `concurrently` here, which is right in general and impossible here:
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block, and this repo's
-- migrations are transactional (`assume_in_transaction = true`). The lock it is warning
-- about is also on a table that had zero rows until the statement above — every other
-- index in this repo builds on a table created in the same migration, which is why this
-- is the first one to trip the rule rather than a sign the rule is wrong.
-- squawk-ignore prefer-robust-stmts, require-concurrent-index-creation
create unique index if not exists parts_kb_corpus_canonical_idx
  on public.parts_knowledge_base (canonical_name)
  where user_id is null;
