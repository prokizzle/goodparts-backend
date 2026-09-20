-- delete_claimed_anonymous_accounts — erase the journal written before signing in, when the
-- account it was owed to is deleted (GOO-580).
--
-- A merge claim binds an anonymous source account to a destination that only the DEVICE
-- knows: account_merge_claims records anon_user_id and nothing about the destination. So when
-- the destination is deleted with a claim still pending:
--   * delete_account cascades only the destination's own rows — the claims table's FK is on
--     anon_user_id, so it cascades nothing here;
--   * the anonymous account and its entire journal survive, owned by a uid no session will
--     ever hold again (RLS scopes those rows to it, so nothing can even read them);
--   * the device keeps a claim bound to a destination that no longer exists, which every
--     later redeem attempt holds on forever as 'hold-destination';
--   * claim_anonymous_data is the ONLY code path that deletes an anonymous user, and it will
--     now never run for this one.
-- The user asked for their data to be deleted, and the journal they wrote before signing in
-- stayed on the server indefinitely.
--
-- The server cannot fix this by itself — it cannot tell which anonymous accounts belonged to
-- the caller. The token is the authorisation, exactly as it is for claim_anonymous_data, so
-- the client presents the tokens it holds and this erases those sources. Called BEFORE
-- delete_account, while the caller still has a session.
--
-- Unknown, consumed and expired tokens are no-ops rather than errors. This runs on the path of
-- a user who has asked to be deleted; a stale token on the device must not raise an exception
-- that aborts the deletion they actually came for.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Return type changes from integer to a per-token row, which CREATE OR REPLACE cannot do.
drop function if exists public.delete_claimed_anonymous_accounts(uuid[]);

create function public.delete_claimed_anonymous_accounts(p_tokens uuid[])
-- One row per token PRESENTED, each carrying what happened to it. A bare count, or even a
-- row only for the tokens acted on, leaves the caller unable to tell two opposite situations
-- apart, and it has to clear its local claim differently for each:
--
--   'deleted'  the source account and its journal are gone. Nothing left to point at, so the
--              device should drop the token.
--   'absent'   no claim row exists — unknown token, or one whose source was already deleted
--              and took the row with it by cascade. Nothing to redeem and nothing to strand,
--              so the device should drop it too.
--   'retained' the claim row EXISTS but this path will not delete it: expired past the TTL,
--              or naming an account that is no longer anonymous. The journal is still on the
--              server, so the token is the only handle anyone has on it and the device must
--              KEEP it. Reporting these as no-ops was how an expired token got discarded
--              during account deletion, after which pendingClaimDecision saw a destination
--              uid that no longer existed and held forever with nothing left to redeem.
--
-- `artifacts` is what this call registered for that source. delete_account counts only its
-- OWN uid's register rows, so without this the client would under-report the residue and
-- claim a cleaner deletion than happened.
returns table (token uuid, status text, artifacts integer)
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
-- Same runtime ceiling as delete_account: an anonymous account can hold a full journal and
-- its cascade is the same shape.
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
  v_rec record;
  v_token uuid;
  v_claim record;
  v_still_anon boolean;
  v_artifacts integer;
  v_n integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- The client reads its session, loads the tokens held for THAT account, and only then
  -- sends this request. If the session changed in between, the new account would present the
  -- old account's tokens and erase journals that were never its own. Every other
  -- account-scoped RPC pins the caller this way; a destructive one cannot be the exception.
  perform public.assert_expected_caller(v_uid);

  if p_tokens is null or cardinality(p_tokens) = 0 then
    return;
  end if;

  -- Lock the claim rows FIRST, and in a deterministic order, before taking any account lock.
  --
  -- This is a lock-ordering fix, not a correctness nicety. claim_anonymous_data takes the
  -- same two locks the OTHER way round: the claim row `for update`, then
  -- lock_account_for_write. Taking the account lock first here meant a concurrent redemption
  -- could hold the claim while waiting on the source lock, while this call held the source
  -- lock and waited on the claim at `delete from auth.users` — a deadlock, with one side
  -- being an account deletion the user had already confirmed. Ordering by anon_user_id makes
  -- a multi-token call deterministic against itself too.
  perform 1
     from public.account_merge_claims c
    where c.token = any(p_tokens)
      and c.consumed_at is null
      and c.created_at > now() - public.merge_claim_ttl()
      -- Refuse to delete the caller through their own claim. Deleting your own account is
      -- delete_account's job, and routing it through here would skip everything that does.
      and c.anon_user_id <> v_uid
    order by c.anon_user_id
      for update;

  -- Walked per presented token, not as one filtered query, because every token needs an
  -- answer — including the ones this path refuses to act on.
  foreach v_token in array p_tokens
    loop
      select c.anon_user_id,
             (c.consumed_at is null
                and c.created_at > now() - public.merge_claim_ttl()
                and c.anon_user_id <> v_uid
                -- Re-checked at use time, never trusted from mint time: an account that has
                -- since linked an identity is somebody's permanent account and is not
                -- deletable this way. claim_anonymous_data makes the same check.
                and u.is_anonymous) as deletable
        into v_claim
        from public.account_merge_claims c
        join auth.users u on u.id = c.anon_user_id
       where c.token = v_token;

      if not found then
        token := v_token;
        status := 'absent';
        artifacts := 0;
        return next;
        continue;
      end if;

      if not v_claim.deletable then
        token := v_token;
        status := 'retained';
        artifacts := 0;
        return next;
        continue;
      end if;

      v_rec := v_claim;
      -- Serialise against the writers for the SOURCE account before reading its artifacts.
      -- Without this a concurrent submit_entry or claim_anonymous_data can add or move an
      -- entry after the two register queries below, so a newly created provider transcript
      -- or storage object goes unregistered — or an artifact that has just moved to a
      -- permanent account gets registered for erasure, which is worse.
      perform public.lock_account_for_write(v_rec.anon_user_id);

      -- Re-read is_anonymous AFTER the lock. The check in the loop query above was made
      -- before this call could have been blocked here, and claim_anonymous_data takes this
      -- same lock — so it can have linked this source to a permanent account and committed
      -- while this call waited. Deleting on the strength of the pre-lock read would destroy
      -- somebody's permanent account.
      select u.is_anonymous into v_still_anon
        from auth.users u where u.id = v_rec.anon_user_id;
      if v_still_anon is distinct from true then
        -- Claimed out from under us while we waited for the lock. The journal now belongs to
        -- a permanent account, so it is emphatically not ours to delete — and the token still
        -- names something real, so the device keeps it.
        token := v_token;
        status := 'retained';
        artifacts := 0;
        return next;
        continue;
      end if;

      v_artifacts := 0;

      -- Register the source's downstream artifacts before its rows go, for the same reason
      -- delete_account does: after the cascade nothing can name them again. Recorded under
      -- the ANONYMOUS uid, which is who actually owned them.
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      select v_rec.anon_user_id, 'storage_object', o.name
        from storage.objects o
       where o.bucket_id = 'entry-audio'
         and o.name like v_rec.anon_user_id::text || '/%'
      on conflict (artifact_kind, artifact_ref) do nothing;
      get diagnostics v_n = row_count;
      v_artifacts := v_artifacts + v_n;

      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      select distinct v_rec.anon_user_id, 'assemblyai_transcript', e.transcript_provider_id
        from public.entries e
       where e.user_id = v_rec.anon_user_id
         and e.transcript_provider_id is not null
      on conflict (artifact_kind, artifact_ref) do nothing;
      get diagnostics v_n = row_count;
      v_artifacts := v_artifacts + v_n;

      -- FK-less soft ref, same as delete_account.
      delete from public.llm_calls where user_id = v_rec.anon_user_id;
      -- Takes the claim row with it: account_merge_claims.anon_user_id is ON DELETE CASCADE,
      -- so the device's copy can never be redeemed against a resurrected account.
      delete from auth.users where id = v_rec.anon_user_id;

      token := v_token;
      status := 'deleted';
      artifacts := v_artifacts;
      return next;
    end loop;
end;
$$;

revoke all     on function public.delete_claimed_anonymous_accounts(uuid[]) from public, anon;
grant  execute on function public.delete_claimed_anonymous_accounts(uuid[]) to authenticated;
