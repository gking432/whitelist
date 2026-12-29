-- Discovery is an explicit owner review. Only trusted server code can submit
-- its decisions. Store references, never message bodies or a second CRM.
create table public.customer_discovery_links (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null,
  client_id uuid not null,
  connection_id uuid not null,
  actor_id uuid not null,
  request_key uuid not null,
  review text not null,
  email text not null,
  contact_id uuid references public.crm_contacts(id) on delete cascade,
  hubspot_id uuid references public.integration_canonical_records(id) on delete cascade,
  source_ids uuid[] not null check (cardinality(source_ids) between 1 and 500),
  created_at timestamptz not null default now(),
  foreign key (partner_id,client_id,connection_id)
    references public.integration_connections(partner_id,client_id,id) on delete cascade,
  check (num_nonnulls(contact_id,hubspot_id)=1),
  unique (client_id,request_key),
  unique (client_id,connection_id,email)
);
alter table public.customer_discovery_links enable row level security;
revoke all on public.customer_discovery_links from public, anon, authenticated, service_role;
grant select,insert on public.customer_discovery_links to service_role;

-- Revalidate the Auth-verified actor and SID in the same transaction.
-- The service role has no direct access to auth.sessions.
create function owner_onboarding.discovery_owner(p_actor uuid,p_session uuid)
returns text language sql security definer set search_path='' as $$
  select lower(btrim(u.email)) from auth.users u join auth.sessions s on s.user_id=u.id
  where u.id=p_actor and s.id=p_session and u.email_confirmed_at is not null
    and u.is_anonymous is not true and u.deleted_at is null
    and (s.not_after is null or s.not_after>clock_timestamp())
    and (u.banned_until is null or u.banned_until<=clock_timestamp())
$$;
revoke all on function owner_onboarding.discovery_owner(uuid,uuid) from public,anon,authenticated;
grant execute on function owner_onboarding.discovery_owner(uuid,uuid) to service_role;

-- A read produces a bounded projection and a comparison token. For a save,
-- take the same business lock as intake, then re-read the entire projection
-- under the source locks used by persist_owner_import_record.
create function public.review_customer_discovery(
  p_partner uuid,p_client uuid,p_actor uuid,p_session uuid,p_connection uuid,p_save jsonb default null
) returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  business public.client_businesses;
  owner_email text;
  snapshot jsonb;
  version_token text;
  target uuid;
  matched integer;
  address text;
  sources uuid[];
  prior public.customer_discovery_links;
begin
  if p_save is not null then
    perform 1 from public.client_businesses where partner_id=p_partner and id=p_client for update;
  end if;
  select * into business from public.client_businesses where partner_id=p_partner and id=p_client
    and status='active' and client_portal_enabled and is_test_account is not true;
  perform 1 from public.memberships where partner_id=p_partner and client_id=p_client and user_id=p_actor
    and role='client_owner' and status='active' for share;
  if not found or business.id is null then raise insufficient_privilege; end if;
  owner_email:=owner_onboarding.discovery_owner(p_actor,p_session);
  if nullif(owner_email,'') is null then raise insufficient_privilege; end if;
  if p_save is not null then
    perform 1 from public.integration_connections where partner_id=p_partner and client_id=p_client order by id for share;
    perform 1 from public.integration_sync_states where partner_id=p_partner and client_id=p_client
      and connection_id in (p_connection,business.customer_system_connection_id) order by id for share;
    perform 1 from public.crm_contacts where partner_id=p_partner and client_id=p_client order by id for share;
    perform 1 from public.business_conversations where partner_id=p_partner and client_id=p_client order by id for share;
  end if;

  with accounts as (
    select c.id,c.external_account_id,c.external_account_name,c.updated_at,p.provider_key,
      (c.runtime_mode='dry_run' and c.config->>'conversation_intake_enabled' is distinct from 'true') as import_only
    from public.integration_connections c join public.integration_providers p on p.id=c.provider_id and p.is_active
    where c.partner_id=p_partner and c.client_id=p_client and c.status='connected'
      and c.runtime_mode in ('dry_run','live') and c.credential_status='configured'
      and c.config->'workspace_view_only'='true'::jsonb and nullif(c.external_account_id,'') is not null
      and exists (select 1 from public.integration_secrets s where s.connection_id=c.id and s.client_id=p_client
        and s.partner_id=p_partner and s.secret_kind='provider_credentials' and nullif(s.encrypted_value,'') is not null)
      and ((p.provider_key='google_workspace' and nullif(c.external_account_name,'') is not null)
        or (p.provider_key='hubspot' and c.id=business.customer_system_connection_id and c.config->'hubspot_owner_crm'='true'::jsonb))
  ), fresh as (
    select a.*,s.stream_key,s.last_completed_at from accounts a join public.integration_sync_states s on s.connection_id=a.id
    where s.partner_id=p_partner and s.client_id=p_client and s.status='idle' and s.last_error is null
      and s.last_completed_at between now()-interval '45 minutes' and now()
      and not coalesce(s.cursor_value ?| array['pageToken','nextLink','after','starting_after','phase'],false)
      and not exists(select 1 from public.integration_sync_jobs j where j.connection_id=s.connection_id
        and j.partner_id=p_partner and j.client_id=p_client and j.direction='pull' and j.object_type=s.stream_key
        and (j.status='running' or (j.status in ('failed','dead_letter') and greatest(j.updated_at,j.completed_at)>=s.last_completed_at)))
  ), pulls as (
    select j.id,j.connection_id,j.object_type,j.status,j.scheduled_for,j.created_at,j.attempts,j.max_attempts
    from public.integration_sync_jobs j join accounts a on a.id=j.connection_id
    where j.partner_id=p_partner and j.client_id=p_client and j.connection_id=p_connection
      and a.provider_key='google_workspace' and a.import_only and j.direction='pull'
      and j.object_type in ('message','appointment') and j.operation='sync' and j.status in ('running','queued','failed')
      and not exists(select 1 from public.integration_sync_states s where s.connection_id=j.connection_id
        and s.stream_key=j.object_type and s.status='paused')
  ), links as (
    select l.* from public.customer_discovery_links l where l.partner_id=p_partner and l.client_id=p_client
  ), contacts as (
    select c.id,lower(btrim(c.email)) email,left(concat_ws(' ',c.first_name,c.last_name),160) as name,
      c.created_at as at,c.updated_at as revision,c.tags && array['source_identity_unverified'] as unverified
    from public.crm_contacts c where c.partner_id=p_partner and c.client_id=p_client and business.customer_system_connection_id is null
    union all
    select r.id,lower(btrim(r.canonical_data->>'email')),
      left(concat_ws(' ',r.canonical_data->>'first_name',r.canonical_data->>'last_name'),160),
      r.external_updated_at,r.updated_at,false
    from public.integration_canonical_records r join fresh f on f.id=r.connection_id and f.stream_key='customer'
    where r.partner_id=p_partner and r.client_id=p_client and r.connection_id=business.customer_system_connection_id
      and r.object_type='customer' and r.canonical_data->>'provider'='hubspot'
      and r.canonical_data->>'portal_id'=f.external_account_id and r.canonical_data->>'external_id'=r.external_object_id
      and r.canonical_data->'archived'='false'::jsonb and r.canonical_data->>'deleted' is distinct from 'true'
    order by id limit 1001
  ), suppressed as (
    select lower(btrim(c.email)) email from public.crm_contacts c where c.partner_id=p_partner and c.client_id=p_client
      and (exists(select 1 from unnest(c.tags) tag where regexp_replace(lower(btrim(tag)),'[[:space:]-]+','_','g')
        in ('do_not_contact','opt_out','opted_out','unsubscribed','stop'))
        or exists(select 1 from public.business_conversations t where t.partner_id=p_partner and t.client_id=p_client and t.contact_id=c.id and t.opted_out))
    union select lower(btrim(t.external_thread_id)) from public.business_conversations t
      where t.partner_id=p_partner and t.client_id=p_client and t.channel='email' and t.opted_out
  ), evidence as (
    select r.id,r.connection_id as account,r.object_type as kind,r.external_object_id as external,
      r.external_parent_id as thread,r.external_updated_at as at,r.updated_at as revision,
      case when r.object_type='message' then jsonb_build_object(
        'from',r.canonical_data->'from','to',r.canonical_data->'to','sender',r.canonical_data->'sender',
        'replyTo', (select max(h->>'value') from jsonb_array_elements(case when jsonb_typeof(r.source_payload#>'{payload,headers}')='array' then r.source_payload#>'{payload,headers}' else '[]'::jsonb end) h where lower(h->>'name')='reply-to'),
        'labels',r.canonical_data->'labels','inbound',r.canonical_data->'inbound','title',left(r.canonical_data->>'subject',160))
      else jsonb_build_object('start',r.canonical_data->'start_at','link',r.source_payload->'htmlLink','title',left(r.source_payload->>'summary',160),
        'attendees',(select jsonb_agg(jsonb_build_object('email',a->'email','self',a->'self','resource',a->'resource','response',a->'responseStatus'))
          from jsonb_array_elements(case when jsonb_typeof(r.source_payload->'attendees')='array' then r.source_payload->'attendees' else '[]'::jsonb end)
          with ordinality t(a,n) where n<=3)) end as facts
    from public.integration_canonical_records r join fresh f on f.id=r.connection_id and f.stream_key=r.object_type
    where r.partner_id=p_partner and r.client_id=p_client and f.provider_key='google_workspace'
      and (r.connection_id=p_connection or exists(select 1 from links l where l.connection_id=r.connection_id))
      and r.canonical_data->>'deleted' is distinct from 'true' and r.source_payload->>'id'=r.external_object_id
      and r.source_payload->>'deleted' is distinct from 'true'
      and r.snapshot_observed_at between now()-interval '32 days' and now()
      and ((r.object_type='message' and r.canonical_data->>'provider'='gmail' and r.canonical_data->'automated'='false'::jsonb
        and r.external_updated_at between now()-interval '30 days' and now()
        and (select count(*) filter (where lower(h->>'name')='from')=1 and count(*) filter (where lower(h->>'name')='to')=1
          and max(h->>'value') filter (where lower(h->>'name')='from')=r.canonical_data->>'from'
          and max(h->>'value') filter (where lower(h->>'name')='to')=r.canonical_data->>'to'
          and count(*) filter (where lower(h->>'name')='reply-to')<=1
          and count(*) filter (where lower(h->>'name') in ('cc','list-unsubscribe','list-id'))=0
          from jsonb_array_elements(case when jsonb_typeof(r.source_payload#>'{payload,headers}')='array' then r.source_payload#>'{payload,headers}' else '[]'::jsonb end) h)
        and r.source_payload->'labelIds'=r.canonical_data->'labels' and r.source_payload->>'threadId'=r.external_parent_id)
      or (r.object_type='appointment' and r.source_payload->>'status'='confirmed'
        and r.source_payload#>>'{organizer,self}'='true' and r.source_payload->>'attendeesOmitted' is distinct from 'true'
        and r.source_payload#>>'{start,dateTime}'=r.canonical_data->>'start_at'))
    order by r.external_updated_at desc nulls last,r.id limit 501
  ), activity as (
    select t.contact_id as contact,t.kind,t.created_at as at,t.id from public.crm_timeline_entries t
    where business.customer_system_connection_id is null and t.partner_id=p_partner and t.client_id=p_client
    order by t.created_at desc,t.id limit 501
  )
  select jsonb_build_object(
    'crm',business.customer_system_connection_id,
    'ready',case when business.customer_system_connection_id is null then exists(
        select 1 from public.business_workspace_profiles where partner_id=p_partner and client_id=p_client)
      else exists(select 1 from fresh where id=business.customer_system_connection_id and stream_key='customer') end,
    'self',array[owner_email,business.primary_contact_email] || array(select external_account_name from public.integration_connections
      where partner_id=p_partner and client_id=p_client order by id),
    'suppressed',array(select email from suppressed where email is not null order by email),
    'accounts',array(select jsonb_build_object('id',a.id,'email',a.external_account_name,'identity',a.external_account_id,
      'revision',a.updated_at,
      'dueJob',(select j.id from pulls j where j.connection_id=a.id and j.status in ('queued','failed')
        and j.scheduled_for<=now() and j.attempts<j.max_attempts
        and not exists(select 1 from pulls other where other.connection_id=j.connection_id
          and other.object_type=j.object_type and other.id<>j.id)
        order by j.created_at,j.id limit 1),
      'running',exists(select 1 from pulls j where j.connection_id=a.id and j.status='running'),
      'retryAt',(select min(j.scheduled_for) from pulls j where j.connection_id=a.id and j.status='failed' and j.scheduled_for>now()),
      'streams',array(select f.stream_key from fresh f where f.id=a.id and f.stream_key in ('message','appointment') order by f.stream_key))
      from accounts a where a.provider_key='google_workspace' order by a.id),
    'contacts',array(select to_jsonb(c) from contacts c order by c.id),
    'activity',array(select to_jsonb(t) from activity t order by t.at desc,t.id),
    'links',array(select jsonb_build_object('account',l.connection_id,'contact',coalesce(l.contact_id,l.hubspot_id),
      'email',l.email,'ids',l.source_ids,'key',l.request_key,'review',l.review,'actor',l.actor_id,'at',l.created_at) from links l order by l.id),
    'events',array(select to_jsonb(e) from evidence e order by e.at desc nulls last,e.id)
  ) into snapshot;
  version_token:=encode(sha256(convert_to(snapshot::text,'UTF8')),'hex');
  if p_save is null then return snapshot || jsonb_build_object('version',version_token); end if;
  address:=p_save->>'email';
  select * into prior from public.customer_discovery_links where client_id=p_client and request_key=(p_save->>'key')::uuid;
  if found then
    if prior.actor_id=p_actor and prior.review=p_save->>'review' and prior.connection_id=p_connection and prior.email=address then
      return jsonb_build_object('key',prior.request_key,'review',prior.review,'replayed',true);
    end if;
    raise exception 'Different review' using errcode='PT409';
  end if;
  if p_save->>'version' is distinct from version_token or snapshot->>'ready'<>'true'
    or jsonb_array_length(snapshot->'contacts')>1000 or address is null or length(address)>254
    or address !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' or address<>lower(address)
    or (snapshot->'suppressed') ? address or exists(select 1 from jsonb_array_elements_text(snapshot->'self') a where lower(btrim(a))=address)
    or not exists(select 1 from jsonb_array_elements(snapshot->'accounts') a where a->>'id'=p_connection::text)
    or exists(select 1 from public.customer_discovery_links where client_id=p_client and connection_id=p_connection and email=address)
    then raise exception 'Review changed' using errcode='PT409'; end if;
  select array_agg(distinct id::uuid) into sources from jsonb_array_elements_text(p_save->'ids') id;
  if coalesce(cardinality(sources),0) not between 1 and 500 or exists(select 1 from unnest(sources) s where not exists(
      select 1 from jsonb_array_elements(snapshot->'events') e where e->>'id'=s::text and e->>'account'=p_connection::text))
    then raise exception 'Source changed' using errcode='PT409'; end if;
  select count(*),min(c->>'id')::uuid into matched,target from jsonb_array_elements(snapshot->'contacts') c where c->>'email'=address;
  if matched>1 or target is distinct from (p_save->>'contact')::uuid
    or exists(select 1 from jsonb_array_elements(snapshot->'contacts') c where c->>'id'=target::text and c->>'unverified'='true')
    then raise exception 'Customer changed' using errcode='PT409'; end if;
  if target is null then
    if business.customer_system_connection_id is not null then raise exception 'External CRM selected' using errcode='PT409'; end if;
    insert into public.crm_contacts(partner_id,client_id,email,source,created_by)
      values(p_partner,p_client,address,'owner_reviewed_discovery',p_actor) returning id into target;
  end if;
  insert into public.customer_discovery_links(partner_id,client_id,connection_id,actor_id,request_key,review,email,contact_id,hubspot_id,source_ids)
    values(p_partner,p_client,p_connection,p_actor,(p_save->>'key')::uuid,p_save->>'review',address,
      case when business.customer_system_connection_id is null then target end,
      case when business.customer_system_connection_id is not null then target end,sources);
  return jsonb_build_object('key',p_save->>'key','review',p_save->>'review','replayed',false);
end $$;
revoke all on function public.review_customer_discovery(uuid,uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.review_customer_discovery(uuid,uuid,uuid,uuid,uuid,jsonb) to service_role;
insert into public.platform_schema_state(singleton,current_migration,applied_at)
values(true,'20261220181737_reviewed_customer_discovery',now())
on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
