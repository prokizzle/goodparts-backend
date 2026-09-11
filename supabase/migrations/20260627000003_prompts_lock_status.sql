-- The prompt loop shipped without a client dismiss/answer UI — clients only READ
-- prompts; the server owns status. The original prompts_update_status policy +
-- column grant let a client set its own prompts to any status, which is
-- unnecessary surface. Remove it (least privilege). Re-add a tightly scoped
-- policy (e.g. status can only become 'dismissed') if client dismiss returns.
drop policy if exists prompts_update_status on public.prompts;
revoke update (status) on table public.prompts from authenticated;
