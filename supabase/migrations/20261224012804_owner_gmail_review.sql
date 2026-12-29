-- This is a private owner review, separate from CRM, outbound work and agent grants.
create table public.gmail_review_accounts (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null, client_id uuid not null, connection_id uuid not null, actor_id uuid not null,
  identity_key text not null, mailbox text not null,
  generation uuid not null default gen_random_uuid(), enabled boolean not null default true,
  ticket uuid unique, lease uuid, lease_until timestamptz,
  next_at timestamptz, queued boolean not null default false,
  checked_at timestamptz, source_version text, last_run timestamptz,
  unique(connection_id,actor_id),
  foreign key(partner_id,client_id,connection_id) references public.integration_connections(partner_id,client_id,id) on delete cascade
);
create table public.gmail_review_tasks (
  review_id uuid not null references public.gmail_review_accounts(id) on delete cascade,
  source_id uuid not null references public.integration_canonical_records(id) on delete cascade,
  reason text not null check(reason in ('pricing','scheduling','service')),
  seen_version text not null,
  status text not null default 'open' check(status in ('open','reviewed','dismissed')),
  created_at timestamptz not null default now(), decided_at timestamptz,
  primary key(review_id,source_id)
);
create index gmail_review_tasks_source on public.gmail_review_tasks(source_id);
alter table public.gmail_review_accounts enable row level security;
alter table public.gmail_review_tasks enable row level security;
revoke all on public.gmail_review_accounts,public.gmail_review_tasks from public,anon,authenticated,service_role;
grant select,insert,update on public.gmail_review_accounts,public.gmail_review_tasks to service_role;

-- Retire the ticket immediately. Neither reconnecting nor restoring permissions restarts it.
create function owner_onboarding.retire_gmail_review() returns trigger language plpgsql
security definer set search_path='' as $$
begin
 if tg_table_name='integration_sync_states' then
  if new.stream_key='message' and new.status='paused' then
   update public.gmail_review_accounts set enabled=false,generation=gen_random_uuid(),ticket=null,lease=null,queued=false,next_at=null
    where connection_id=old.connection_id and enabled;
  end if;
 elsif tg_table_name='integration_connections' then
  if new.status<>'connected' or new.runtime_mode<>'dry_run' or new.credential_status<>'configured'
    or new.external_account_id is distinct from old.external_account_id
    or new.external_account_name is distinct from old.external_account_name
    or new.config->'workspace_view_only' is distinct from 'true'::jsonb or new.config->>'conversation_intake_enabled'='true'
  then
   update public.gmail_review_accounts set enabled=false,generation=gen_random_uuid(),ticket=null,lease=null,queued=false,next_at=null
     where connection_id=old.id and enabled;
  end if;
 elsif (new.status='paused' and old.status is distinct from new.status)
    or coalesce(new.channel_authority->>'email','off')='off' then
  update public.gmail_review_accounts set enabled=false,generation=gen_random_uuid(),ticket=null,lease=null,queued=false,next_at=null
    where partner_id=old.partner_id and client_id=old.client_id and enabled;
 end if;
 return new;
end $$;
revoke all on function owner_onboarding.retire_gmail_review() from public,anon,authenticated;
create trigger retire_connection_gmail_review after update of status,runtime_mode,credential_status,external_account_id,external_account_name,config
 on public.integration_connections for each row execute function owner_onboarding.retire_gmail_review();
create trigger retire_stream_gmail_review after update of status
 on public.integration_sync_states for each row execute function owner_onboarding.retire_gmail_review();
create trigger retire_authority_gmail_review after update of status,channel_authority
 on public.agent_team_settings for each row execute function owner_onboarding.retire_gmail_review();

-- A delayed task outlives the owner's browser session. Only an already opted-in
-- owner can be resolved here. Browser operations always require a fresh SID.
create function owner_onboarding.gmail_worker_email(p_id uuid) returns text language sql stable
security definer set search_path='' as $$
 select lower(btrim(u.email)) from auth.users u join public.gmail_review_accounts a on a.actor_id=u.id
 where a.id=p_id and a.enabled and u.email_confirmed_at is not null and u.deleted_at is null
 and u.is_anonymous is not true and (u.banned_until is null or u.banned_until<=clock_timestamp())
$$;
revoke all on function owner_onboarding.gmail_worker_email(uuid) from public,anon,authenticated;
grant execute on function owner_onboarding.gmail_worker_email(uuid) to service_role;

-- Only the service role may call this. The browser schema never accepts a
-- ticket, generation, lease, identity, task list or actor.
create function public.owner_gmail_review(p_command jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
 op text:=p_command->>'op'; worker boolean:=p_command ? 'ticket';
 partner uuid:=(p_command->>'partner')::uuid; client uuid:=(p_command->>'client')::uuid;
 actor uuid:=(p_command->>'actor')::uuid; conn uuid:=(p_command->>'connection')::uuid;
 email text; address text; primary_email text; mode text; revision integer;
 eligible boolean; active boolean; fresh boolean; due uuid; waiting boolean; blocked boolean; can_pull boolean;
 acc public.integration_connections; review public.gmail_review_accounts; stream public.integration_sync_states;
 guard text; snapshot jsonb; fingerprint text; rows_now jsonb:='[]'; tasks jsonb:='[]'; proposal jsonb;
begin
 if worker then
  select * into review from public.gmail_review_accounts where ticket=(p_command->>'ticket')::uuid
    and generation=(p_command->>'generation')::uuid and enabled;
  if not found or op not in ('claim','check','snapshot','publish','finish','retry') then return '{"stopped":true}'; end if;
  partner:=review.partner_id; client:=review.client_id; actor:=review.actor_id; conn:=review.connection_id;
  email:=owner_onboarding.gmail_worker_email(review.id);
 else
  if op not in ('list','observe','enable','disable','refresh','snapshot','publish','decide') then raise insufficient_privilege; end if;
  email:=owner_onboarding.discovery_owner(actor,(p_command->>'session')::uuid);
 end if;
 if nullif(email,'') is null then raise insufficient_privilege; end if;
 if op='observe' then perform 1 from public.client_businesses where partner_id=partner and id=client for update; end if;
 select primary_contact_email into primary_email from public.client_businesses where id=client and partner_id=partner
   and status='active' and client_portal_enabled and is_test_account is not true for share;
 if not found then raise insufficient_privilege; end if;
 perform 1 from public.memberships where user_id=actor and partner_id=partner and client_id=client
   and role='client_owner' and status='active' for share;
 if not found then raise insufficient_privilege; end if;
 if op='list' then
  return jsonb_build_object('connections',array(select c.id from public.integration_connections c
    join public.integration_providers p on p.id=c.provider_id and p.provider_key='google_workspace'
    where c.client_id=client and c.partner_id=partner and c.config->'workspace_view_only'='true'::jsonb
    and c.status in ('connected','needs_attention') order by c.id limit 20));
 end if;
 select c.* into acc from public.integration_connections c join public.integration_providers p on p.id=c.provider_id
  where c.id=conn and c.partner_id=partner and c.client_id=client and p.provider_key='google_workspace' and p.is_active for share of c;
 if not found then raise insufficient_privilege; end if;
 address:=lower(btrim(acc.external_account_name));
 select coalesce(s.channel_authority->>'email','off'),s.authority_revision into mode,revision
  from public.agent_team_settings s where s.partner_id=partner and s.client_id=client for share;
 select * into stream from public.integration_sync_states s where s.partner_id=partner and s.client_id=client
   and s.connection_id=conn and stream_key='message' for share;
 select * into review from public.gmail_review_accounts where connection_id=conn and actor_id=actor
    and partner_id=partner and client_id=client for update;
 eligible:=coalesce(acc.status='connected' and acc.runtime_mode='dry_run' and acc.credential_status='configured'
  and acc.config->'workspace_view_only'='true'::jsonb and acc.config->>'conversation_intake_enabled' is distinct from 'true'
  and nullif(acc.external_account_id,'') is not null and address like '%@%' and stream.status is distinct from 'paused'
  and not exists(select 1 from public.integration_connections c where c.partner_id=partner and c.client_id=client
     and c.id<>conn and c.provider_id=acc.provider_id and c.status='connected'
     and (lower(btrim(c.external_account_name))=address or c.external_account_id=acc.external_account_id))
  and exists(select 1 from public.integration_secrets s where s.connection_id=conn and s.partner_id=partner and s.client_id=client
      and s.secret_kind='provider_credentials' and nullif(s.encrypted_value,'') is not null),false);
 active:=coalesce(eligible and mode in ('observe','draft','require_approval') and review.enabled
   and review.identity_key=acc.external_account_id and review.mailbox=address,false);
 guard:=encode(sha256(convert_to(jsonb_build_array(actor,partner,client,conn,acc.external_account_id,address,revision,
    review.generation,eligible,mode)::text,'UTF8')),'hex');
 if worker then
  if not active or review.ticket is distinct from (p_command->>'ticket')::uuid
     or review.generation is distinct from (p_command->>'generation')::uuid then return '{"stopped":true}'; end if;
  if op='claim' then
   if review.next_at>clock_timestamp()+interval '5 seconds' then return '{"early":true}'; end if;
   if review.lease_until>clock_timestamp() then return '{"busy":true}'; end if;
   update public.gmail_review_accounts set lease=gen_random_uuid(),lease_until=clock_timestamp()+interval '210 seconds',
     queued=false,checked_at=now() where id=review.id returning * into review;
  elsif review.lease is null or review.lease is distinct from (p_command->>'lease')::uuid
     or review.lease_until<=clock_timestamp() then return '{"stopped":true}'; end if;
 elsif op in ('observe','enable','disable','refresh','decide') and guard is distinct from p_command->>'guard' then
  raise exception 'Account changed' using errcode='PT409';
 end if;
 if op='disable' then
  update public.gmail_review_accounts set enabled=false,generation=gen_random_uuid(),ticket=null,lease=null,
   lease_until=null,next_at=null,queued=false where id=review.id;
  return '{"ok":true}';
 end if;
 if op='observe' then
  if not eligible or coalesce(mode,'off')<>'off' then raise insufficient_privilege; end if;
  perform public.apply_business_context_command(partner,client,actor,jsonb_build_object('action','set_authority','key',gen_random_uuid(),
    'channel','email','mode','observe','expectedRevision',coalesce(revision,0)));
  return '{"ok":true}';
 end if;
 if op in ('enable','refresh') then
  if not eligible or mode is null or mode not in ('observe','draft','require_approval')
      or (op='refresh' and not active) or (op='enable' and active) then raise insufficient_privilege; end if;
  if review.enabled and review.lease_until>clock_timestamp() then raise exception 'Already running' using errcode='PT409'; end if;
  insert into public.gmail_review_accounts(partner_id,client_id,connection_id,actor_id,identity_key,mailbox,ticket,lease,lease_until,checked_at)
    values(partner,client,conn,actor,acc.external_account_id,address,gen_random_uuid(),gen_random_uuid(),clock_timestamp()+interval '210 seconds',now())
    on conflict(connection_id,actor_id) do update set enabled=true,identity_key=excluded.identity_key,mailbox=excluded.mailbox,
      ticket=excluded.ticket,lease=excluded.lease,lease_until=excluded.lease_until,checked_at=excluded.checked_at,
      generation=gen_random_uuid(),next_at=null,queued=false
    returning * into review;
  return jsonb_build_object('ticket',review.ticket,'generation',review.generation,'lease',review.lease);
 end if;
 if op='retry' then
  update public.gmail_review_accounts set lease=null,lease_until=null,queued=false,next_at=now() where id=review.id;
  return '{"ok":true}';
 end if;
 if op='finish' then
  update public.gmail_review_accounts set ticket=coalesce((p_command->>'nextTicket')::uuid,gen_random_uuid()),
    next_at=clock_timestamp()+make_interval(secs=>(p_command->>'delay')::integer),
    lease=null,lease_until=null,queued=coalesce((p_command->>'queued')::boolean,false) where id=review.id returning * into review;
  return jsonb_build_object('ticket',review.ticket,'generation',review.generation);
 end if;
 if active then
  select count(*)>0, count(*)=1 and bool_and(j.status in ('queued','failed') and j.attempts<j.max_attempts and j.scheduled_for<=now()),
    min(j.id::text)::uuid into waiting,can_pull,due
   from public.integration_sync_jobs j where j.partner_id=partner and j.client_id=client and j.connection_id=conn
     and j.direction='pull' and j.object_type='message' and j.operation='sync' and j.status in ('running','queued','failed');
  if can_pull is not true then due:=null; end if;
  blocked:=exists(select 1 from public.integration_sync_jobs j where j.connection_id=conn and j.direction='pull'
    and j.object_type='message' and (
     (j.status='dead_letter' and greatest(j.completed_at,j.updated_at)>=coalesce(stream.last_completed_at,'-infinity'))
     or (j.status='running' and (j.locked_at is null or j.locked_at<now()-interval '5 minutes'))
     or (j.status in ('queued','failed') and j.attempts>=j.max_attempts)
   ));
  if blocked then due:=null; end if;
  if op in ('check','claim') then
   return jsonb_build_object('partner',partner,'client',client,'connection',conn,'identity',acc.external_account_id,'account',address,
     'lease',review.lease,'due',due,'blocked',blocked,'waiting',waiting);
  end if;
  fresh:=coalesce(not blocked and stream.status='idle' and stream.last_error is null
    and stream.last_completed_at between now()-interval '45 minutes' and now()
    and nullif(stream.cursor_value->>'historyId','') is not null
    and not (stream.cursor_value ?| array['pageToken','fullSyncHistoryId','nextLink','after','phase','starting_after'])
    and not exists(select 1 from public.integration_sync_jobs j where j.connection_id=conn and j.direction='pull' and j.object_type='message'
      and j.status in ('running','failed')),false);
 end if;
 if fresh then
  -- Consider later rows before any sender/label filtering. A sent, archived,
  -- draft, deleted, ambiguous or equally timed successor must hide the request.
  with latest as (
    select r.id,r.external_parent_id thread,r.external_object_id external,r.external_updated_at at,
      r.updated_at source_revision,r.canonical_data d,r.source_payload raw
    from public.integration_canonical_records r
    where r.partner_id=partner and r.client_id=client and r.connection_id=conn and r.object_type='message'
      and r.external_parent_id ~ '^[a-f0-9]{1,32}$' and r.external_object_id ~ '^[a-f0-9]{1,32}$'
      and r.external_updated_at between now()-interval '7 days' and now()
      and r.snapshot_observed_at between now()-interval '8 days' and now()
      and r.canonical_data->>'provider'='gmail' and r.canonical_data->'inbound'='true'
      and r.canonical_data->'automated'='false' and r.canonical_data->>'deleted' is distinct from 'true'
      and r.source_payload->>'deleted' is distinct from 'true'
      and r.source_payload->>'id'=r.external_object_id and r.source_payload->>'threadId'=r.external_parent_id
      and not exists(select 1 from public.integration_canonical_records later
        where later.partner_id=partner and later.client_id=client and later.connection_id=conn and later.object_type='message'
         and later.external_parent_id=r.external_parent_id and later.id<>r.id
         and (later.external_updated_at is null or later.external_updated_at>=r.external_updated_at))
      and not exists(select 1 from public.business_conversations b where b.partner_id=partner and b.client_id=client
        and b.opted_out and b.channel='email' and b.external_thread_id=r.external_parent_id)
    order by r.external_updated_at desc,r.id limit 100
  )
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'external',external,'at',at,'revision',source_revision,
   'sender',d->'sender','labels',d->'labels','subject',left(d->>'subject',501),'preview',left(d->>'preview',501),
   'headers',(select jsonb_agg(jsonb_build_object('key',lower(h->>'name'),'value',left(h->>'value',513)) order by n)
     from jsonb_array_elements(case when jsonb_typeof(raw#>'{payload,headers}')='array' then raw#>'{payload,headers}' else '[]' end)
     with ordinality as hdr(h,n) where lower(h->>'name') in ('from','to','cc','reply-to','list-id','list-unsubscribe','auto-submitted','precedence')))
    order by at desc,id),'[]') into rows_now from latest;
  snapshot:=jsonb_build_object('messages',rows_now,'account',address,'identity',acc.external_account_id,
    'self',array[email,primary_email]||array(select c.external_account_name from public.integration_connections c
      where c.client_id=client and c.partner_id=partner order by c.id),
    'suppressed',array(select addr from (
      select lower(btrim(c.email)) addr from public.crm_contacts c where c.partner_id=partner and c.client_id=client
        and (exists(select 1 from unnest(c.tags) tag where regexp_replace(lower(btrim(tag)),'[[:space:]-]+','_','g')
          in ('do_not_contact','opt_out','opted_out','unsubscribed','stop'))
          or exists(select 1 from public.business_conversations b where b.partner_id=partner and b.client_id=client
             and b.contact_id=c.id and b.opted_out))
      union select lower(btrim(b.external_thread_id)) from public.business_conversations b
        where b.partner_id=partner and b.client_id=client and b.channel='email' and b.opted_out
     ) suppressed where addr is not null order by addr));
  fingerprint:=encode(sha256(convert_to(jsonb_build_array(guard,stream.last_completed_at,snapshot)::text,'UTF8')),'hex');
 end if;
 if op='publish' then
  if not active or fingerprint is null or fingerprint is distinct from p_command->>'version'
     or jsonb_typeof(p_command->'matches') is distinct from 'array' or jsonb_array_length(p_command->'matches')>100
    then raise exception 'Source changed' using errcode='PT409'; end if;
  for proposal in select value from jsonb_array_elements(p_command->'matches') loop
   if not exists(select 1 from jsonb_array_elements(rows_now) m where m->>'id'=proposal->>'id')
    then raise insufficient_privilege; end if;
   insert into public.gmail_review_tasks(review_id,source_id,reason,seen_version)
    values(review.id,(proposal->>'id')::uuid,proposal->>'reason',fingerprint)
    on conflict(review_id,source_id) do update set seen_version=excluded.seen_version,reason=excluded.reason;
  end loop;
  update public.gmail_review_accounts set last_run=now(),source_version=fingerprint where id=review.id returning * into review;
 elsif op='decide' then
  if not active or fingerprint is null or fingerprint is distinct from review.source_version
     or fingerprint is distinct from p_command->>'version' or p_command->>'decision' not in ('reviewed','dismissed')
     then raise exception 'Source changed' using errcode='PT409'; end if;
  update public.gmail_review_tasks set status=p_command->>'decision',decided_at=coalesce(decided_at,now())
   where review_id=review.id and seen_version=fingerprint and source_id=(p_command->>'source')::uuid
     and status in ('open',p_command->>'decision');
  if not found then raise exception 'Task changed' using errcode='PT409'; end if;
  return '{"ok":true}';
 end if;
 if active and fingerprint=review.source_version then
  select coalesce(jsonb_agg(t.source_id order by t.source_id),'[]') into tasks
   from public.gmail_review_tasks t where t.review_id=review.id and t.seen_version=fingerprint and t.status='open';
 end if;
 return jsonb_build_object('connection',conn,'account',address,'identity',acc.external_account_id,'eligible',eligible,
   'active',active,'enabled',coalesce(review.enabled,false),'observe',coalesce(mode,'off')='off','guard',guard,
   'fresh',coalesce(fresh,false),'blocked',coalesce(blocked,false),'due',due,'waiting',coalesce(waiting,false),
   'lastRun',review.last_run,'checked',review.checked_at,'imported',stream.last_completed_at,'next',review.next_at,
   'queued',coalesce(review.queued,false),'busy',coalesce(review.lease_until>clock_timestamp(),false),
   'version',fingerprint,'current',coalesce(fingerprint=review.source_version,false),'tasks',tasks,'snapshot',snapshot);
end $$;
revoke all on function public.owner_gmail_review(jsonb) from public,anon,authenticated;
grant execute on function public.owner_gmail_review(jsonb) to service_role;
insert into public.platform_schema_state(singleton,current_migration,applied_at)
 values(true,'20261224012804_owner_gmail_review',now())
 on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
