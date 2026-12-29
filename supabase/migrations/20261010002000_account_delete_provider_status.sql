-- GOO-1046: account deletion reports the transcription provider's copies.
--
-- The single-entry delete reports, per provider artifact, whether the provider's copy is confirmed
-- erased (private.entry_delete_provider_statuses, GOO-1040 PR 1), and the app shows the provider
-- sentence only while one is not. delete_account returns only how many deletion_register rows were
-- outstanding, so the account receipt could not say the same.
--
-- WHAT IT ADDS
--   private.account_delete_provider_statuses(p_uid)
--                       the account's provider copies, read live from deletion_register, in the
--                       entry form's shape: {provider_transcript: {status, count}, provider_upload:
--                       {status, count}}, a key only for a kind the account has rows of. 'removed'
--                       once the drain confirmed every erase of that kind, 'requested_unconfirmed'
--                       until then. Rows a claim registered for an anonymous source are under the
--                       destination uid (20260920000009), so they count here.
--   public.delete_account(p_with_providers boolean)
--                       delete_account(), then {residue, providers}. residue is the no-argument
--                       form's count, unchanged; providers is read after the delete, so it includes
--                       what the delete itself registered. The register rows carry no FK to
--                       auth.users and outlive the account for the drain.
--
-- The no-argument form stays, unchanged, for builds before GOO-1046 (OTA bundles deploy apart from
-- migrations). A build that calls the new form before this migration applies gets PGRST202 and
-- falls back to it. Like it: every app may call it, never a connector, authenticated only. The
-- wrapper repeats the guards and the account lock, which are re-entrant, then calls the
-- no-argument form rather than copying its body. p_with_providers only selects the overload: the
-- answer is the same whatever it holds.
--
-- Re-runnable: create or replace, grants restated.

set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function private.account_delete_provider_statuses(p_uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_object_agg(k.artifact, jsonb_build_object('status', k.status, 'count', k.n)), '{}'::jsonb)
    from (select case r.artifact_kind when 'assemblyai_transcript' then 'provider_transcript'
                                      else 'provider_upload' end as artifact,
                 case when bool_and(r.erased_at is not null) then 'removed'
                      else 'requested_unconfirmed' end as status,
                 count(*) as n
            from public.deletion_register r
           where r.user_id = p_uid
             and r.artifact_kind in ('assemblyai_transcript', 'assemblyai_upload')
           group by r.artifact_kind) k
$$;

create or replace function public.delete_account(p_with_providers boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '60s'
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_residue integer;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);
  v_residue := public.delete_account();
  return jsonb_build_object('residue', v_residue,
                            'providers', private.account_delete_provider_statuses(v_uid));
end;
$$;

revoke all on function private.account_delete_provider_statuses(uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.delete_account(boolean) from public, anon, authenticated, service_role;
grant execute on function public.delete_account(boolean) to authenticated;

comment on function public.delete_account(boolean) is
  'GOO-1046: delete_account(), answering {residue, providers}: residue its count, providers the '
  'account''s transcription-provider copies (private.account_delete_provider_statuses).';

reset statement_timeout;
reset lock_timeout;
