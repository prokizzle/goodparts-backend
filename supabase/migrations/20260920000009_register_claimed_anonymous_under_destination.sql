-- Register anonymous-source deletion residue under the DESTINATION account (GOO-670 retry).
--
-- delete_claimed_anonymous_accounts used to write deletion_register rows under the anonymous
-- uid. delete_account counts only WHERE user_id = auth.uid(), so a flow where erase succeeds
-- and delete_account then fails left those rows invisible on retry: the device had already
-- dropped the claim tokens, erase returned { artifacts: 0, known: true }, and the UI reported
-- a fully confirmed deletion while AssemblyAI transcripts and unpurged audio from the
-- pre-sign-in journal were still outstanding.
--
-- The obligation belongs to the account being deleted, not the anonymous uid that no longer
-- exists. Register under v_uid so delete_account's count is complete on every attempt.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.delete_claimed_anonymous_accounts(p_tokens uuid[])
returns table (token uuid, status text, artifacts integer)
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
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

  perform public.assert_expected_caller(v_uid);

  if p_tokens is null or cardinality(p_tokens) = 0 then
    return;
  end if;

  perform 1
     from public.account_merge_claims c
    where c.token = any(p_tokens)
      and c.consumed_at is null
      and c.created_at > now() - public.merge_claim_ttl()
      and c.anon_user_id <> v_uid
    order by c.anon_user_id
      for update;

  foreach v_token in array p_tokens
    loop
      select c.anon_user_id,
             (c.consumed_at is null
                and c.created_at > now() - public.merge_claim_ttl()
                and c.anon_user_id <> v_uid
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
      perform public.lock_account_for_write(v_rec.anon_user_id);

      select u.is_anonymous into v_still_anon
        from auth.users u where u.id = v_rec.anon_user_id;
      if v_still_anon is distinct from true then
        token := v_token;
        status := 'retained';
        artifacts := 0;
        return next;
        continue;
      end if;

      v_artifacts := 0;

      -- Registered under the DESTINATION uid so delete_account's residue count survives a
      -- retry after erase commits and delete_account fails.
      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      select v_uid, 'storage_object', o.name
        from storage.objects o
       where o.bucket_id = 'entry-audio'
         and o.name like v_rec.anon_user_id::text || '/%'
      on conflict (artifact_kind, artifact_ref) do nothing;
      get diagnostics v_n = row_count;
      v_artifacts := v_artifacts + v_n;

      insert into public.deletion_register (user_id, artifact_kind, artifact_ref)
      select distinct v_uid, 'assemblyai_transcript', e.transcript_provider_id
        from public.entries e
       where e.user_id = v_rec.anon_user_id
         and e.transcript_provider_id is not null
      on conflict (artifact_kind, artifact_ref) do nothing;
      get diagnostics v_n = row_count;
      v_artifacts := v_artifacts + v_n;

      delete from public.llm_calls where user_id = v_rec.anon_user_id;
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
