-- Claim the GU client id and GT handle in one database transaction.
-- Existing valid bindings are returned unchanged; an unowned legacy row may
-- still be adopted. Transaction-scoped advisory locks close the read/upsert
-- race that existed when the decision was made in the API route.
begin;

create or replace function claim_client_handle(
  p_client_id text,
  p_source_client_id uuid
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_on_handle client_flags%rowtype;
  v_on_source client_flags%rowtype;
  v_adopted boolean := false;
begin
  -- Every claimant takes locks in the same order. Requests sharing a handle or
  -- GU client serialize; unrelated clients do not block one another.
  perform pg_advisory_xact_lock(hashtextextended('gt-handle:' || p_client_id, 0));
  perform pg_advisory_xact_lock(hashtextextended('gu-client:' || p_source_client_id::text, 0));

  select * into v_on_handle
    from client_flags
   where client_id = p_client_id
   for update;

  select * into v_on_source
    from client_flags
   where source_client_id = p_source_client_id
   for update;

  if v_on_handle.client_id is not null
     and v_on_handle.source_client_id is not null
     and v_on_handle.source_client_id <> p_source_client_id then
    return jsonb_build_object('kind', 'handle_taken');
  end if;

  if v_on_source.client_id is not null and v_on_source.client_id <> p_client_id then
    return jsonb_build_object(
      'kind', 'source_holds_other',
      'heldHandle', v_on_source.client_id
    );
  end if;

  if v_on_handle.source_client_id = p_source_client_id then
    return jsonb_build_object('kind', 'already_yours');
  end if;

  v_adopted := v_on_handle.client_id is not null;
  if v_adopted then
    update client_flags
       set source_client_id = p_source_client_id,
           claimed_at = now()
     where client_id = p_client_id
       and source_client_id is null;
  else
    insert into client_flags (client_id, source_client_id, claimed_at)
    values (p_client_id, p_source_client_id, now());
  end if;

  return jsonb_build_object('kind', 'claimed', 'adopted', v_adopted);
end;
$$;

revoke all on function claim_client_handle(text, uuid) from public, anon, authenticated;
grant execute on function claim_client_handle(text, uuid) to service_role;

commit;
