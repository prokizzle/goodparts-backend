-- GOO-938: reconcile_person stops folding a relationship-only mention into a person named by a
-- clearly different relationship.
--
-- THE BUG. detect-persons can still return an existing roster name for a different person: "Mom"
-- for "my stepmom" (GOO-931 measured about 6 of 80 eval runs). reconcile_person then matched the
-- name, bumped Mom, linked the entry to her and, through GOO-329's confident overwrite, rewrote her
-- relationship from mother to stepmother. The fold is silent and the label damage persists.
--
-- WHY IN SQL (decision 002). Only this function knows which row a name resolves to (alias
-- redirect, kind scope, preference order), with that row's stored relationship and aliases, under
-- its row lock. The worker would have to repeat that matching and would race it. And the guard
-- ships with the migration, which applies on merge, with no worker deploy.
--
-- WHAT THIS ADDS
--   1. public.relationship_normalize(label): lower-cased, trimmed, with wording from the user's side
--      removed ("the user's mother", "mother of the speaker" -> "mother") and one leading article
--      or possessive dropped. The shared input of the three below.
--   2. public.relationship_class(label): a free-text relationship label to a coarse class ("my
--      mom", "Mum", "mother" -> mother; "step-mom" -> stepmother; "FIL" -> father_in_law). Common
--      possessive compounds map too: a spouse's parent or sibling ("wife's mother", "mother of my
--      wife" -> mother_in_law), a parent's spouse ("dad's wife" -> stepmother), a sibling's spouse.
--      Null for null, empty or unmapped input, including half-siblings, qualified ("older sister"),
--      figurative ("mother figure"), combined ("stepmother / mom") and non-English labels, and the
--      nicknames that are as often a friend's or a stranger's (bro, sis, pop, pops, pa, papa, ma,
--      kid, nana).
--   3. public.relationships_conflict(a, b): true when two labels name clearly different
--      relationships. False when either has no class, when the classes are equal, when one is the
--      other's generic (mother, stepmother/parent; sister, stepsister/sibling; son, stepson/child;
--      every in-law class/in-law), for overlapping labels one person carries at once (friend,
--      coworker, manager), and for temporal ones (partner, ex). A leftover possessive compound
--      ("boss's wife") has no class but conflicts with any classed label: it names a third person.
--   4. public.relationship_display(label): the name a split row gets, fixed per class
--      ("stepmom", "step-mother", "my stepmother" -> "Stepmother"; "wife's mother", "mother of my
--      wife", "MIL" -> "Mother-in-law"), so label variants land on one row instead of one row and
--      one prompt each. A leftover compound is sentence-cased ("Boss's wife"). Null otherwise.
--   All four are SECURITY INVOKER, immutable, search_path '' (fully qualified), and revoked from
--   public, anon and authenticated: only reconcile_person, running as its owner, calls them. Being
--   invoker functions no client can execute, connector_definer_liveness_test does not select them.
--
--   5. reconcile_person, restated from 20260926000002 (its latest definition; GOO-937's
--      20261002000016 did not touch it: it is executable by service_role only, so it is outside
--      the client-callable set and carries no refuse_dead_connector() declaration). Signature,
--      return type, grants and every existing arm are unchanged, so the deployed worker's
--      positional call (stages/detect-persons.ts) keeps working. What is new:
--
--   THE GUARD fires on the candidate the existing lookup chose when all of these hold:
--     - the detection and the candidate are both kind person;
--     - the MENTION is relationship-only: relationship_class(p_name) is not null. Keyed on the
--       mention, not on the candidate's display name, so a mother the user renamed "Margaret"
--       (alias Mom) is protected too, and "Linda" keeps GOO-329's correction behaviour;
--     - the incoming relationship is classed (or a leftover compound) at confidence >= 0.7. The
--       kind confidence is NOT required: a 0.5-kind stepmother mention would otherwise fold and
--       overwrite Mom;
--     - the candidate is named by a relationship and the incoming label conflicts with that name.
--       The name decides: "Mum" with no stored label is still the user's mother, and a generic
--       ("parent") or unmapped ("mother (deceased)") stored label cannot switch the guard off.
--       GOO-329 writes such labels in ordinary traffic ("mother" -> "biological mother", or a
--       specific label replaced by its generic), so they carry no veto. The stored label overrules
--       the name only when it names a different relationship from the name and agrees with the
--       incoming label: "Mom" stored as stepmother, a label GOO-329 already corrupted or a user
--       whose "Mom" is her stepmother, takes stepmother mentions and still takes mother ones;
--     - or, when the candidate has no relationship name ("Margaret"), its stored label conflicts;
--     - and no alias of the candidate is compatible with the incoming label. That alias is how a
--       user's merge sticks: after merging Stepmother into Mom (or Mom into Stepmother), later
--       mentions fold, and the stored relationship is kept rather than flipped by GOO-329 on every
--       mention (v_hold_rel), though an empty one is still filled.
--   WHEN IT FIRES the candidate is left untouched (no frequency, dates, relationship or entry
--   link), and the mention resolves again, in this order:
--     1. the derived name (relationship_display) outright or as an alias, so a split row the user
--        renamed ("Linda S", alias Stepmother) is found;
--     2. otherwise, only when the candidate's own classed stored label conflicts too, the one
--        person holding the incoming class, by stored label, or by name when unlabelled: an
--        existing "Carol" (stepmother) absorbs a stepmother mention, and a "Dad" (father) detection
--        carrying mother lands on Mom. No prompt then: those were two people already. A split
--        decided by the name alone (an unlabelled "Mum", a "Dad" stored as parent) does not use
--        this step: moving the mention onto somebody else without asking needs more than a name;
--     3. otherwise the existing insert creates the derived row (ON CONFLICT bumps it).
--   entry_persons.name and a new row's name are the derived name. Consumers checked: the app reads
--   a mention's name from the joined persons row (GOO-372, journalLibrary.ts); goodparts-web's MCP
--   reads entry_persons.name and gets the name of the person the row links to;
--   propagate_person_rename overwrites the column wholesale; the worker does not read it.
--   THE PROMPT: one person disambiguate prompt in detect-person-duplicates' shape (its text,
--   priority 4, target_id = the original, target_id_2 = the split row), payload
--   {suggestedName: the original's current name, reason, source: 'relationship_guard'} with no
--   confidence key (the app treats it as optional). It is skipped when a person disambiguate prompt
--   already pairs the two in either order: a guard prompt of any status (a dismissal is never
--   re-queued), or the duplicate stage's own while open or dismissed. Two reconcile_person calls
--   for one account are serialised by the account lock detect-persons holds (writeUnderEntryOwner);
--   detect-person-duplicates takes the same lock from the worker deploy on.
--
-- DEPLOY ORDER. This applies on merge; the worker half acts on the worker deploy
-- (backend/worker/deploy.sh, by hand), which should follow the merge promptly. Until it does, a
-- duplicate-stage run that confirms at least one pair deletes open guard prompts (reconcile_person
-- re-asks on the next split mention of that pair) and may propose a pair a dismissed guard prompt
-- covers; the split rows hold either way. Either order is safe: the RPC's shape is unchanged, and
-- the new worker's filters on 'relationship_guard' match nothing on an old database.
--
-- KNOWN GAPS, recorded rather than fixed here:
--   - claim_anonymous_data (20261002000008) folds persons by canonical name and kind without
--     carrying name_aliases, so a merge made on the anonymous account loses its stickiness on
--     claim; it also re-owns prompts without remapping their targets, leaving guard prompts that
--     name deleted people (the worker cleanup removes them; the app already hides them).
--   - merge_persons and delete_person do not touch prompts (soft references): same cleanup.
--   - Deleting a split row recreates it on the next such mention; merging is what sticks.
--   - A mention with a real name ("Linda" carrying stepmother) is not guarded: GOO-329's confident
--     overwrite still corrects a named person's label.
--   - A relationship-named person created without a label, whose name is the user's word for a
--     different relationship ("Mom" who is the stepmother), sends every confident stepmother
--     mention to a Stepmother row and stays unlabelled. The prompt is the way out: merging sticks.
--   - The lost-retype-race fallback (ON CONFLICT on the candidate's own name) runs unguarded, as
--     it did before.
--   - When the derived name canonicalises to the candidate's own name, the guard does nothing and
--     the fold proceeds as before, GOO-329 overwrite included. Only a leftover compound reaches it
--     (a "Boss's wife" stored as friend, mentioned as "my boss's wife"): a class's display name is
--     itself a name of that class, so it never conflicts with the incoming label.
--   - Same-class label variants still overwrite each other under GOO-329 ("mom" -> "My Mother"),
--     and a specific label still yields to its generic ("stepmother" -> "parent"); the guard no
--     longer reads either as a veto.
--
-- Additive (decision 006): four new functions and a create-or-replace of one. Every statement can
-- be re-run on its own.

set lock_timeout = '5s';
set statement_timeout = '120s';

create or replace function public.relationship_normalize(p_label text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  -- Lower-cased and trimmed, curly apostrophes straightened, whitespace collapsed; then wording from
  -- the user's side removed, so it is not read as a third person: "the user's X" (anywhere) becomes
  -- "my X", a trailing "of the speaker" is dropped; then one leading article or possessive goes.
  select nullif(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(replace(lower(btrim(coalesce(p_label, ''))), '’', ''''), '\s+', ' ', 'g'),
          '(^|\s)(the\s+)?(user|speaker|narrator|author|writer)''s\s+', '\1my ', 'g'),
        '\s+(of|to)\s+(the\s+|my\s+)?(user|speaker|narrator|author|writer)$', ''),
      '^(my|our|the|a|an)\s+', ''),
    '')
$$;

revoke all on function public.relationship_normalize(text) from public, anon, authenticated;

comment on function public.relationship_normalize(text) is
  'GOO-938: a relationship label lower-cased, with user/speaker wording and a leading article or '
  'possessive removed. The common input of relationship_class, relationships_conflict and relationship_display.';

create or replace function public.relationship_class(p_label text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  with n as (
    select public.relationship_normalize(p_label) as v
  ),
  -- Nicknames that are as often a friend's or a stranger's (bro, sis, pop, pops, pa, papa, ma, kid,
  -- nana) are deliberately absent: an unmapped name never triggers the guard.
  words(k, cls) as (values
    ('mother', 'mother'), ('mom', 'mother'), ('mum', 'mother'), ('mama', 'mother'),
    ('mamma', 'mother'), ('momma', 'mother'), ('mommy', 'mother'), ('mummy', 'mother'),
    ('father', 'father'), ('dad', 'father'), ('daddy', 'father'),
    ('parent', 'parent'), ('parents', 'parent'),
    ('stepmother', 'stepmother'), ('stepmom', 'stepmother'), ('stepmum', 'stepmother'),
    ('stepfather', 'stepfather'), ('stepdad', 'stepfather'),
    ('stepparent', 'stepparent'), ('stepparents', 'stepparent'),
    ('motherinlaw', 'mother_in_law'), ('mil', 'mother_in_law'),
    ('fatherinlaw', 'father_in_law'), ('fil', 'father_in_law'),
    ('parentinlaw', 'parent_in_law'), ('parentsinlaw', 'parent_in_law'),
    ('inlaw', 'in_law'), ('inlaws', 'in_law'),
    ('sister', 'sister'), ('brother', 'brother'), ('sibling', 'sibling'),
    ('stepsister', 'stepsister'), ('stepbrother', 'stepbrother'),
    ('sisterinlaw', 'sister_in_law'), ('brotherinlaw', 'brother_in_law'),
    ('grandmother', 'grandmother'), ('grandma', 'grandmother'), ('granny', 'grandmother'),
    ('gran', 'grandmother'),
    ('grandfather', 'grandfather'), ('grandpa', 'grandfather'), ('granddad', 'grandfather'),
    ('grandad', 'grandfather'),
    ('grandparent', 'grandparent'),
    ('daughter', 'daughter'), ('son', 'son'), ('child', 'child'),
    ('stepdaughter', 'stepdaughter'), ('stepson', 'stepson'),
    ('aunt', 'aunt'), ('uncle', 'uncle'), ('cousin', 'cousin'), ('niece', 'niece'),
    ('nephew', 'nephew'),
    ('partner', 'partner'), ('spouse', 'partner'), ('wife', 'partner'), ('husband', 'partner'),
    ('boyfriend', 'partner'), ('girlfriend', 'partner'), ('fiance', 'partner'),
    ('fiancee', 'partner'), ('fiancé', 'partner'), ('fiancée', 'partner'),
    ('ex', 'ex'), ('expartner', 'ex'), ('exwife', 'ex'), ('exhusband', 'ex'),
    ('exboyfriend', 'ex'), ('exgirlfriend', 'ex'),
    ('boss', 'manager'), ('manager', 'manager'), ('supervisor', 'manager'),
    ('linemanager', 'manager'),
    ('coworker', 'coworker'), ('colleague', 'coworker'), ('workmate', 'coworker'),
    ('friend', 'friend'), ('bestfriend', 'friend'), ('bff', 'friend'), ('closefriend', 'friend'),
    ('therapist', 'therapist'), ('counselor', 'therapist'), ('counsellor', 'therapist'),
    ('psychologist', 'therapist'), ('psychotherapist', 'therapist')
  ),
  -- A plain label's key: spaces, underscores, dots, hyphens and apostrophes removed ("step-mom",
  -- "Step mom" -> stepmom).
  plain as (
    select w.cls from n join words w on w.k = regexp_replace(n.v, '[\s_.''-]+', '', 'g')
  ),
  -- A two-word possessive compound: "OWNER's REL" or "REL of [my|our|the] OWNER".
  parts as (
    select regexp_replace(coalesce(m1[1], m2[2]), '[_.''-]+', '', 'g') as owner_k,
           regexp_replace(coalesce(m1[2], m2[1]), '[_.''-]+', '', 'g') as rel_k
      from n,
           lateral (select regexp_match(n.v, '^(\S+)''s\s+(\S+)$') as m1) a,
           lateral (select regexp_match(n.v, '^(\S+)\s+of\s+(?:my\s+|our\s+|the\s+)?(\S+)$') as m2) b
     where a.m1 is not null or b.m2 is not null
  ),
  compound as (
    select case
      -- a spouse's parent or sibling
      when p.owner_k in ('wife', 'husband', 'spouse', 'partner') then
        case r.cls
          when 'mother' then 'mother_in_law'
          when 'father' then 'father_in_law'
          when 'parent' then 'parent_in_law'
          when 'sister' then 'sister_in_law'
          when 'brother' then 'brother_in_law'
        end
      -- a parent's spouse
      when o.cls = 'father' and p.rel_k in ('wife', 'spouse', 'partner') then 'stepmother'
      when o.cls = 'mother' and p.rel_k in ('husband', 'spouse', 'partner') then 'stepfather'
      -- a sibling's spouse
      when o.cls = 'brother' and p.rel_k in ('wife', 'spouse', 'partner') then 'sister_in_law'
      when o.cls = 'sister' and p.rel_k in ('husband', 'spouse', 'partner') then 'brother_in_law'
    end as cls
      from parts p
      left join words o on o.k = p.owner_k
      left join words r on r.k = p.rel_k
  )
  select coalesce((select cls from plain), (select cls from compound))
$$;

revoke all on function public.relationship_class(text) from public, anon, authenticated;

comment on function public.relationship_class(text) is
  'GOO-938: a free-text persons.relationship label to a coarse class (mother, stepmother, '
  'father_in_law, manager, ...), including common possessive compounds ("wife''s mother"), or null '
  'when unmapped. Used by reconcile_person''s relationship guard.';

create or replace function public.relationships_conflict(p_a text, p_b text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when c.a is not null and c.b is not null then
      c.a <> c.b
      and not exists (
        select 1
          from (values
            -- specific against its generic
            ('mother', 'parent'), ('father', 'parent'),
            ('stepmother', 'parent'), ('stepfather', 'parent'), ('stepparent', 'parent'),
            ('stepmother', 'stepparent'), ('stepfather', 'stepparent'),
            ('mother_in_law', 'parent_in_law'), ('father_in_law', 'parent_in_law'),
            ('mother_in_law', 'in_law'), ('father_in_law', 'in_law'), ('parent_in_law', 'in_law'),
            ('sister_in_law', 'in_law'), ('brother_in_law', 'in_law'),
            ('sister', 'sibling'), ('brother', 'sibling'),
            ('stepsister', 'sibling'), ('stepbrother', 'sibling'),
            ('grandmother', 'grandparent'), ('grandfather', 'grandparent'),
            ('daughter', 'child'), ('son', 'child'), ('stepdaughter', 'child'), ('stepson', 'child'),
            -- labels one person carries at once
            ('friend', 'coworker'), ('friend', 'manager'), ('coworker', 'manager'),
            -- one person before and after a breakup
            ('partner', 'ex')
          ) as g(x, y)
         where (g.x = c.a and g.y = c.b) or (g.x = c.b and g.y = c.a))
    -- A leftover possessive compound ("boss's wife") has no class, but it names a third person,
    -- different from anyone a classed label names.
    when c.a is null and c.b is not null then coalesce(c.na, '') ~ '''s\s|\sof\s'
    when c.b is null and c.a is not null then coalesce(c.nb, '') ~ '''s\s|\sof\s'
    else false
  end
  from (select public.relationship_class(p_a) as a, public.relationship_class(p_b) as b,
               public.relationship_normalize(p_a) as na, public.relationship_normalize(p_b) as nb) as c
$$;

revoke all on function public.relationships_conflict(text, text) from public, anon, authenticated;

comment on function public.relationships_conflict(text, text) is
  'GOO-938: true when two relationship labels name clearly different relationships. False for '
  'unmapped labels, equal classes, specific vs its generic, and overlapping or temporal pairs.';

create or replace function public.relationship_display(p_label text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when c.cls is not null then upper(left(c.cls, 1)) || replace(substr(c.cls, 2), '_', '-')
    when coalesce(c.n, '') ~ '''s\s|\sof\s' then upper(left(c.n, 1)) || substr(c.n, 2)
    else null
  end
  from (select public.relationship_class(p_label) as cls, public.relationship_normalize(p_label) as n) as c
$$;

revoke all on function public.relationship_display(text) from public, anon, authenticated;

comment on function public.relationship_display(text) is
  'GOO-938: the name reconcile_person gives a split row: fixed per relationship class '
  '(Stepmother, Father-in-law), a sentence-cased leftover possessive compound, or null.';

-- reconcile_person, restated from 20260926000002 with the GOO-938 guard (header). Marked GOO-938
-- where it differs; the rest is unchanged. Its two exits are now one, so the guard prompt is
-- written in one place: the update arm sets v_updated and the insert runs only when it did not.
create or replace function public.reconcile_person(
  p_user_id                 uuid,
  p_name                    text,
  p_kind                    public.mention_kind,
  p_relationship            text,
  p_valence                 numeric,
  p_kind_confidence         numeric,
  p_relationship_confidence numeric,
  p_entry_id                uuid,
  p_context                 text,
  p_triggered_parts         text[]
) returns table (
  person_id uuid,
  old_kind  public.mention_kind,
  new_kind  public.mention_kind,
  retyped   boolean
)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  c_retype_min constant numeric := 0.7;
  -- GOO-461: retyping INTO 'situation' needs stronger evidence than the
  -- ordinary bar. Situations are fuzzier than pets/places (no animal word or
  -- location phrase to anchor on), so a 0.7-0.84 reading attaches the mention
  -- to the existing row (row 2 posture: frequency bumps, kind unchanged)
  -- instead of moving an established person/pet/place. One-directional:
  -- corrections OUT of situation keep c_retype_min.
  c_situation_retype_min constant numeric := 0.85;
  -- GOO-938: the payload source of the guard's prompt (detect-person-duplicates keys on it).
  c_guard_source constant text := 'relationship_guard';
  v_cn    text    := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  -- The kind-retype bar for THIS detection (GOO-461): raised when the detected
  -- kind is situation, ordinary otherwise. Scoping (v_scoped) and the
  -- relationship arms deliberately stay on c_retype_min — only moving a kind
  -- INTO situation is held to the higher bar.
  v_retype_min numeric := case when p_kind = 'situation' then c_situation_retype_min else c_retype_min end;
  -- Confident detections resolve names within their own kind (header). One flag
  -- feeds all three redirect predicates so they cannot drift apart.
  v_scoped boolean;
  -- The alias holder, carried as a ROW (header): id and kind survive the
  -- redirect, not just the canonical string.
  v_alias_id   uuid;
  v_alias_kind public.mention_kind;
  v_alias_cn   text;
  v_target_id   uuid;
  v_target_kind public.mention_kind;
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
  v_seen  timestamptz;  -- GOO-620: the entry's effective date
  -- GOO-938: the relationship guard (header).
  v_name           text := p_name;  -- written to entry_persons and a new row; the derived name on a split
  v_target         public.persons%rowtype;
  v_target_name_cls text;
  v_derived        text;
  v_derived_cn     text;
  v_incoming_cls   text;
  v_guard_from_id  uuid;
  v_guard_from_name text;
  v_guard_from_rel text;
  v_label_conflicts boolean := false; -- the candidate's stored label names a different relationship
  v_label_is_class boolean := false;  -- ... and is a classed label: it, not just the name, says so
  v_class_hit      boolean := false;  -- the split landed on an existing holder of the class
  v_hold_rel       boolean := false;  -- a merged alias held a conflicting fold: keep the stored label
  v_updated        boolean := false;
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  v_scoped := v_kconf >= c_retype_min;

  -- GOO-620: the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e
   where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Alias redirect (GOO-346). Locking, the outright-holder precedence and the
  -- post-lock re-check are 20260805000002's, unchanged; what is new is the
  -- kind scope on all three probes for confident detections (header), and that
  -- the redirect resolves to the alias holder's ROW rather than its canonical
  -- string. The outright-holder gate is scoped along with the alias lookup on
  -- purpose: a pet holding "charlie" outright must not block a confident
  -- PERSON detection from redirecting through a renamed person's alias.
  if not exists (
    select 1 from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
       and (not v_scoped or p.kind = p_kind)
  ) then
    select p.id, p.kind, p.canonical_name
      into v_alias_id, v_alias_kind, v_alias_cn
      from public.persons p
     where p.user_id = p_user_id
       and (not v_scoped or p.kind = p_kind)
       and exists (
         select 1 from unnest(p.name_aliases) a
          where public.canonicalize_part_name(a) = v_cn
       )
     order by p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;
    if v_alias_id is not null
       and not exists (
         select 1 from public.persons p
          where p.user_id = p_user_id and p.canonical_name = v_cn
            and (not v_scoped or p.kind = p_kind)
       )
    then
      v_cn := v_alias_cn;
    else
      v_alias_id := null;
    end if;
  end if;

  -- Candidate selection, per the decision table. A redirect already chose AND
  -- locked its row — the alias holder is the candidate, full stop; running the
  -- preference sort at the redirected canonical instead would let a same-name
  -- row of another kind coexisting there outrank the row whose alias fired
  -- (the header's "bare Sara must still land on the pet" case, lost exactly
  -- when a person Sarah legally coexists at 'sarah'). Otherwise the preference
  -- order encodes rows 1 and 3a: exact kind, then the generic person row, then
  -- frequency. The exact-kind-first preference is also what makes the 3a/3b
  -- retypes safe against the wide key in a single-writer world: a retype INTO
  -- kind K only happens when no kind-K row holds this canonical, because that
  -- row would have been the candidate.
  if v_alias_id is not null then
    v_target_id   := v_alias_id;
    v_target_kind := v_alias_kind;
  else
    select p.id, p.kind into v_target_id, v_target_kind
      from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
     order by (p.kind = p_kind) desc,
              (p.kind = 'person') desc,
              p.frequency desc,
              p.last_mentioned desc nulls last
     limit 1
     for update;
  end if;

  -- GOO-938: the relationship guard (header). The candidate is already locked.
  if v_target_id is not null
     and p_kind = 'person' and v_target_kind = 'person'
     and public.relationship_class(p_name) is not null
     and v_rel is not null and v_rconf >= c_retype_min
  then
    select * into v_target from public.persons p where p.id = v_target_id;
    v_target_name_cls := public.relationship_class(v_target.name);
    v_label_conflicts := v_target.relationship is not null
                         and public.relationships_conflict(v_rel, v_target.relationship);
    v_label_is_class  := public.relationship_class(v_target.relationship) is not null;
    if (case
         -- A relationship name decides. The stored label overrules it only when that label names a
         -- different relationship from the name and agrees with the incoming one ("Mom" stored as
         -- stepmother: GOO-329 corrupted her, or the user's "Mom" is her stepmother). A generic
         -- ("parent") or unmapped ("mother (deceased)") stored label cannot switch the guard off.
         when v_target_name_cls is not null then
           public.relationships_conflict(v_rel, v_target.name)
           and not (v_target.relationship is not null
                    and public.relationships_conflict(v_target.relationship, v_target.name)
                    and not v_label_conflicts)
         -- No relationship name ("Margaret", alias Mom): the stored label decides.
         else v_label_conflicts
       end)
    then
      if exists (
        select 1 from unnest(v_target.name_aliases) a
         where public.relationship_class(a) is not null
           and not public.relationships_conflict(a, v_rel)
      ) then
        -- The user merged a person of this relationship into the candidate: fold, keep the label.
        v_hold_rel := true;
      else
        v_derived    := public.relationship_display(v_rel);
        v_derived_cn := public.canonicalize_part_name(v_derived);
      end if;
    end if;
  end if;

  if v_derived_cn is not null and v_derived_cn <> '' and v_derived_cn <> v_cn then
    v_guard_from_id   := v_target_id;
    v_guard_from_name := v_target.name;
    v_guard_from_rel  := coalesce(v_target.relationship, replace(v_target_name_cls, '_', '-'));
    v_incoming_cls    := public.relationship_class(v_rel);
    v_name            := v_derived;
    v_cn              := v_derived_cn;
    v_target_id       := null;

    -- 1. The derived name, outright or as an alias (a split row the user renamed).
    select p.id into v_target_id
      from public.persons p
     where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
       and (p.canonical_name = v_derived_cn
            or exists (select 1 from unnest(p.name_aliases) a
                        where public.canonicalize_part_name(a) = v_derived_cn))
     order by (p.canonical_name = v_derived_cn) desc, p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;

    -- 2. The one person who holds the incoming class: by stored label, or by name when unlabelled.
    --    Only when the candidate's own classed label conflicts too: a split decided by the name
    --    alone (an unlabelled "Mum", a "Dad" stored as parent) is too weak a signal to move the
    --    mention onto somebody else without asking, so it takes the derived row and the prompt.
    if v_target_id is null and v_incoming_cls is not null and v_label_conflicts and v_label_is_class
       and (select count(*) from public.persons p
             where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
               and (public.relationship_class(p.relationship) = v_incoming_cls
                    or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))) = 1
    then
      select p.id into v_target_id
        from public.persons p
       where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
         and (public.relationship_class(p.relationship) = v_incoming_cls
              or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))
       for update;
      v_class_hit := v_target_id is not null;
    end if;

    -- 3. Otherwise the insert below creates (or, racing, bumps) the derived row.
    v_target_kind := case when v_target_id is not null then 'person'::public.mention_kind end;
  end if;

  if v_target_id is not null then
    v_old := v_target_kind;
    -- Row 3c: a confident PERSON detection against a specialized candidate is
    -- a NEW subject, not a demotion. Fall through to the insert below. (A
    -- redirect can never land here: confident detections redirect only within
    -- their own kind, so a redirected candidate always matches p_kind or the
    -- detection was not confident.)
    if not (v_target_kind <> p_kind
            and p_kind = 'person'
            and v_scoped) then
      begin
        update public.persons p
           set frequency      = p.frequency + 1,
               -- GOO-620; least/greatest skip NULL. Was last_mentioned = now().
               first_mentioned = least(p.first_mentioned, v_seen),
               last_mentioned = greatest(p.last_mentioned, v_seen),
               relationship   = case
                 -- GOO-457: a user-owned relationship is untouchable by detection.
                 when p.relationship_set_by = 'user' then p.relationship
                 -- fill when empty: the pre-GOO-329 first-write rule, kept
                 when p.relationship is null and v_rel is not null then v_rel
                 -- GOO-938: a fold through a merged alias keeps the merged person's label.
                 when v_hold_rel then p.relationship
                 -- confident overwrite of a different stored relationship (GOO-329)
                 when v_rel is not null
                      and v_rel is distinct from p.relationship
                      and v_rconf >= c_retype_min
                   then v_rel
                 else p.relationship
               end,
               kind = case
                 -- 3a: specialize the generic default. (v_retype_min, not
                 -- c_retype_min: situation targets carry the raised bar.)
                 when p.kind = 'person' and p_kind <> 'person'
                      and v_kconf >= v_retype_min
                   then p_kind
                 -- 3b: correct between specialized kinds, same raised bar
                 -- when the target is situation.
                 when p.kind <> 'person' and p_kind <> 'person'
                      and p_kind <> p.kind
                      and v_kconf >= v_retype_min
                   then p_kind
                 else p.kind
               end,
               valence    = coalesce(v_val, p.valence),
               updated_at = now()
         where p.id = v_target_id
         returning p.id, p.kind into v_id, v_new;

        insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
        values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

        v_updated := true;
      exception when unique_violation then
        -- A concurrent writer minted a row of the detected kind between our
        -- candidate select and this retype (the exact-kind-first argument
        -- above holds within one snapshot, not across sessions). That 23505
        -- would otherwise fail the entry TERMINALLY (pipeline failures do not
        -- retry) — instead fall through to the insert below, whose ON CONFLICT
        -- bumps the row that won the race. The subtransaction rolled this
        -- block's writes back, so nothing double-counts.
      end;
    end if;
  end if;

  -- No candidate, row 3c, or a lost retype race: create (or bump) the detected
  -- kind's own row. ON CONFLICT is the concurrent-writer safety net, now on
  -- the kind-scoped key; its relationship arms mirror the update above so a
  -- race does not silently drop a confident detection (GOO-329/GOO-457). The
  -- returned tuple reports old = new: nothing was retyped — this is a fresh
  -- subject, not a transition from the candidate the 3c branch declined.
  if not v_updated then
    insert into public.persons
      (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
    values
      (p_user_id, v_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen)  -- GOO-620; was now(), now()
    on conflict (user_id, canonical_name, kind) do update
      set frequency      = public.persons.frequency + 1,
          -- GOO-620; was last_mentioned = now().
          first_mentioned = least(public.persons.first_mentioned, v_seen),
          last_mentioned = greatest(public.persons.last_mentioned, v_seen),
          relationship   = case
            when public.persons.relationship_set_by = 'user'
              then public.persons.relationship
            when public.persons.relationship is null and excluded.relationship is not null
              then excluded.relationship
            when v_hold_rel  -- GOO-938
              then public.persons.relationship
            when excluded.relationship is not null
                 and excluded.relationship is distinct from public.persons.relationship
                 and v_rconf >= c_retype_min
              then excluded.relationship
            else public.persons.relationship
          end,
          valence        = coalesce(excluded.valence, public.persons.valence),
          updated_at     = now()
    returning id, kind into v_id, v_new;

    insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
    values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

    v_old := v_new;
  end if;

  -- GOO-938: ask whether the split row and the original are one person, once per pair ever.
  if v_guard_from_id is not null and not v_class_hit and v_id is distinct from v_guard_from_id then
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
    select p_user_id, 'disambiguate',
           format('"%s" and "%s" might be the same person. Merge them?', v_guard_from_name, p.name),
           'person', v_guard_from_id, v_id,
           jsonb_build_object(
             'suggestedName', v_guard_from_name,
             'reason', format('Recorded separately: relationship %s differs from %s.', v_rel, v_guard_from_rel),
             'source', c_guard_source),
           4
      from public.persons p
     where p.id = v_id
       -- Any person disambiguate prompt already about the pair, in either order: a guard prompt of
       -- any status (a dismissal is final), or the duplicate stage's while open or dismissed.
       and not exists (
         select 1 from public.prompts q
          where q.user_id = p_user_id and q.type = 'disambiguate' and q.target_kind = 'person'
            and ((q.target_id = v_guard_from_id and q.target_id_2 = v_id)
              or (q.target_id = v_id and q.target_id_2 = v_guard_from_id))
            and (q.payload ->> 'source' = c_guard_source or q.status in ('open', 'dismissed')));
  end if;

  return query select v_id, v_old, v_new, (v_old <> v_new);
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) to service_role;

reset statement_timeout;
reset lock_timeout;
