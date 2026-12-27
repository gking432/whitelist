-- The review keeps its existing actor/SID, queue lease, metadata and opt-out fences.
-- Reply consent is opt-in and distinct from reading, team authority and Google consent.
alter table public.gmail_review_accounts
 add column ai_opted_at timestamptz,
 add column reply_epoch uuid not null default gen_random_uuid();

-- Keep the spend ledger separate from customers, account disconnects and retries.
create table public.gmail_reply_budget (
 month_utc date primary key, quota_paused boolean not null default false,
 reserved_cents integer not null check (reserved_cents between 1 and 1000)
);
create table public.gmail_reply_attempts (
 id uuid primary key default gen_random_uuid(),
 partner_id uuid not null, client_id uuid not null, identity_key text not null,
 external_id text not null, review_id uuid not null, source_id uuid not null, evidence text not null,
 status text not null check(status in ('preparing','ready','failed','quota','uncertain','sent','rejected')),
 reserved_at timestamptz not null default clock_timestamp(),
 draft text, approved text, approved_by uuid, approved_at timestamptz, approval_digest text,
 claim uuid unique, gmail_id text, completed_at timestamptz,
 unique(partner_id,client_id,identity_key,external_id),
 check ((claim is null)=(status in ('preparing','ready','failed','quota'))),
 check (claim is null or (approved_by is not null and approved_at is not null and approved is not null and approval_digest is not null)),
 check ((status='sent')=(gmail_id is not null))
);
create index gmail_reply_receipts on public.gmail_reply_attempts(review_id,approved_at desc);
alter table public.gmail_reply_attempts enable row level security;
alter table public.gmail_reply_budget enable row level security;
revoke all on public.gmail_reply_attempts,public.gmail_reply_budget from public,anon,authenticated,service_role;
grant select,insert,update on public.gmail_reply_attempts,public.gmail_reply_budget to service_role;

create function owner_onboarding.stop_reply_consent() returns trigger language plpgsql set search_path='' as $$
begin
 if not new.enabled or new.ai_opted_at is distinct from old.ai_opted_at then
  new.reply_epoch:=gen_random_uuid();
  if not new.enabled then new.ai_opted_at:=null; end if;
 end if;
 return new;
end $$;
revoke all on function owner_onboarding.stop_reply_consent() from public,anon,authenticated;
create trigger stop_reply_consent before update of enabled,ai_opted_at on public.gmail_review_accounts
 for each row execute function owner_onboarding.stop_reply_consent();

-- A live source must be the exact selected Google channel. It keeps view-only
-- ingestion and does not become eligible for generic writeback.
create function owner_onboarding.selected_gmail(a public.integration_connections) returns boolean
language sql stable security invoker set search_path='' as $$
 select coalesce(a.runtime_mode='live' and a.config->'workspace_view_only'='true' and
   a.config->'activation_selected'='true' and a.config->'conversation_intake_enabled'='true'
   and public.google_config_can_act(a.config,'email')
   and exists(select 1 from public.business_agent_activation b where b.partner_id=a.partner_id and b.client_id=a.client_id
    and b.workspace_connection_id=a.id and b.workspace_provider='google_workspace' and b.email and b.status='active'),false)
$$;
revoke all on function owner_onboarding.selected_gmail(public.integration_connections) from public,anon,authenticated;
grant execute on function owner_onboarding.selected_gmail(public.integration_connections) to service_role;

create or replace function owner_onboarding.retire_gmail_review() returns trigger language plpgsql
security definer set search_path='' as $$
begin
 if tg_table_name='integration_sync_states' then
  if new.stream_key='message' and new.status='paused' then
   update public.gmail_review_accounts set enabled=false,generation=gen_random_uuid(),ticket=null,lease=null,queued=false,next_at=null
    where connection_id=old.connection_id and enabled;
  end if;
 elsif tg_table_name='integration_connections' then
  if new.status<>'connected' or new.runtime_mode<>old.runtime_mode or new.runtime_mode='paused' or new.credential_status<>'configured'
    or new.external_account_id is distinct from old.external_account_id
    or new.external_account_name is distinct from old.external_account_name
    or new.config->'workspace_view_only' is distinct from 'true'::jsonb or (new.runtime_mode='dry_run' and new.config->>'conversation_intake_enabled'='true')
    or (new.runtime_mode='live' and not owner_onboarding.selected_gmail(new::public.integration_connections))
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

-- Reissue the previous review RPC with selected-live eligibility, thread and consent binding.
create or replace function public.owner_gmail_review(p_command jsonb) returns jsonb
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
 eligible:=coalesce(acc.status='connected' and acc.credential_status='configured'
  and acc.config->'workspace_view_only'='true'::jsonb and (
    (acc.runtime_mode='dry_run' and acc.config->>'conversation_intake_enabled' is distinct from 'true')
    or owner_onboarding.selected_gmail(acc))
  and nullif(acc.external_account_id,'') is not null and address like '%@%' and stream.status is distinct from 'paused'
  and not exists(select 1 from public.integration_connections c where c.partner_id=partner and c.client_id=client
     and c.id<>conn and c.provider_id=acc.provider_id and c.status='connected'
     and (lower(btrim(c.external_account_name))=address or c.external_account_id=acc.external_account_id))
  and exists(select 1 from public.integration_secrets s where s.connection_id=conn and s.partner_id=partner and s.client_id=client
      and s.secret_kind='provider_credentials' and nullif(s.encrypted_value,'') is not null),false);
 active:=coalesce(eligible and mode in ('observe','draft','require_approval') and review.enabled
   and review.identity_key=acc.external_account_id and review.mailbox=address,false);
 guard:=encode(sha256(convert_to(jsonb_build_array(actor,partner,client,conn,acc.external_account_id,address,revision,
    review.generation,review.reply_epoch,eligible,mode,acc.runtime_mode,
    (select encode(sha256(convert_to(k.encrypted_value,'UTF8')),'hex') from public.integration_secrets k where k.connection_id=conn and k.secret_kind='provider_credentials'))::text,'UTF8')),'hex');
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
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'thread',thread,'external',external,'at',at,'revision',source_revision,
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
   'version',fingerprint,'reply',jsonb_build_object('opted',review.ai_opted_at is not null,'live',owner_onboarding.selected_gmail(acc),
     'mode',mode,'revision',revision,'review',review.id,'partner',partner,'client',client),
   'current',coalesce(fingerprint=review.source_version,false),'tasks',tasks,'snapshot',snapshot);
end $$;
revoke all on function public.owner_gmail_review(jsonb) from public,anon,authenticated;
grant execute on function public.owner_gmail_review(jsonb) to service_role;

-- Service-only. Never pass the browser's command directly to this RPC.
create function public.gmail_reply_command(p_command jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
 op text:=p_command->>'op'; worker boolean:=p_command ? 'ticket';
 state jsonb; acct public.gmail_review_accounts; conn public.integration_connections;
 item public.gmail_reply_attempts; src jsonb; stamp timestamptz:=clock_timestamp();
 valid boolean; allowed boolean; month_start date; proof text; entries jsonb; receipts jsonb;
begin
 -- Finalize only the existing intent by a one-use server-held nonce. Do not
 -- require continued access to the account to record a late provider receipt.
 if op='receipt' then
  if p_command->>'result'='sent' and p_command->>'gmailId' ~ '^[a-f0-9]{1,32}$' then
   update public.gmail_reply_attempts set status='sent',gmail_id=p_command->>'gmailId',completed_at=stamp
    where claim=(p_command->>'claim')::uuid and status='uncertain';
  elsif p_command->>'result'='rejected' then
   update public.gmail_reply_attempts set status='rejected',completed_at=stamp
    where claim=(p_command->>'claim')::uuid and status='uncertain';
  else raise insufficient_privilege; end if;
  if not found then raise insufficient_privilege; end if;
  return '{"ok":true}';
 end if;
 if op is null or op not in ('info','start_replies','stop_replies','reserve','complete','approve_send')
  or (worker and op not in ('info','reserve','complete')) then raise insufficient_privilege; end if;
 state:=public.owner_gmail_review(p_command||'{"op":"snapshot"}');
 if state->>'guard' is null or state->>'guard' is distinct from p_command->>'guard' then
   raise exception 'Review changed' using errcode='PT409'; end if;
 select * into strict acct from public.gmail_review_accounts where id=(state#>>'{reply,review}')::uuid for update;
 if op='stop_replies' then
  update public.gmail_review_accounts set ai_opted_at=null where id=acct.id;
  return '{"ok":true}';
 end if;
 if state->>'active' is distinct from 'true' then raise insufficient_privilege; end if;
 select * into strict conn from public.integration_connections where id=acct.connection_id for share;
 perform 1 from public.business_agent_activation where client_id=acct.client_id and partner_id=acct.partner_id for share;
 perform 1 from public.business_workspace_profiles where client_id=acct.client_id and partner_id=acct.partner_id for share;
 perform 1 from public.business_context_reviews where client_id=acct.client_id and partner_id=acct.partner_id for share;
 perform 1 from public.client_knowledge_profiles where client_id=acct.client_id and partner_id=acct.partner_id for share;
 perform 1 from public.integration_secrets where connection_id=acct.connection_id and secret_kind='provider_credentials' for share;
 valid:=coalesce(owner_onboarding.selected_gmail(conn) and public.business_channel_can_draft(acct.partner_id,acct.client_id,'email',acct.connection_id)
  and state#>>'{reply,mode}' in ('draft','require_approval') and exists(
   select 1 from public.client_businesses b join public.client_beta_acceptances t on t.client_id=b.id and t.partner_id=b.partner_id and t.package_id=b.package_id
    join public.memberships m on m.user_id=t.accepted_by and m.client_id=b.id and m.partner_id=b.partner_id and m.status='active' and m.role='client_owner'
   where b.id=acct.client_id and b.partner_id=acct.partner_id),false);
 allowed:=coalesce(valid and state#>>'{reply,mode}'='require_approval' and conn.config->'activation_mail_verified'='true'
  and nullif(conn.config->>'activation_checked_at','')::timestamptz between stamp-interval '24 hours' and stamp+interval '1 minute',false);
 month_start:=date_trunc('month',stamp at time zone 'UTC')::date;
 if op='info' then
  select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'source',r.source_id,'status',r.status,
     'evidence',r.evidence,'draft',case when valid and acct.ai_opted_at is not null then r.draft end,
     'expired',r.reserved_at<stamp-interval '2 minutes')),'[]') into entries
   from public.gmail_reply_attempts r where r.review_id=acct.id and r.identity_key=acct.identity_key and state->'tasks' ? r.source_id::text;
  select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'status',r.status,'approved',r.approved,'at',r.approved_at,'gmailId',r.gmail_id)
   order by r.approved_at desc),'[]') into receipts from (
    select * from public.gmail_reply_attempts where review_id=acct.id and identity_key=acct.identity_key and approved_by=acct.actor_id
     and claim is not null order by approved_at desc limit 10) r;
  return jsonb_build_object('draft',valid,'send',allowed,'entries',entries,'receipts',receipts,
    'routed',array(select m->>'id' from jsonb_array_elements(state#>'{snapshot,messages}') m
     where exists(select 1 from public.integration_events e where e.connection_id=acct.connection_id
       and e.idempotency_key='inbox-'||encode(sha256(convert_to(m->>'external','UTF8')),'hex'))
     or exists(select 1 from public.gmail_reply_attempts old where old.partner_id=acct.partner_id and old.client_id=acct.client_id
      and old.identity_key=acct.identity_key and old.external_id=m->>'external'
      and (old.review_id<>acct.id or old.source_id::text<>m->>'id' or old.claim is not null))),
    'quota',exists(select 1 from public.gmail_reply_budget where month_utc=month_start and quota_paused),
    'capped',exists(select 1 from public.gmail_reply_budget where month_utc=month_start and reserved_cents>=1000));
 end if;
 if not valid then raise insufficient_privilege; end if;
 if op='start_replies' then
  if acct.ai_opted_at is not null then raise insufficient_privilege; end if;
  update public.gmail_review_accounts set ai_opted_at=stamp where id=acct.id;
  return '{"ok":true}';
 end if;
 if acct.ai_opted_at is null or state->>'version' is null or state->>'version' is distinct from p_command->>'version'
   or state->>'current' is distinct from 'true' or (state->'tasks' ? (p_command->>'source')) is not true then
   raise exception 'Source changed' using errcode='PT409'; end if;
 select value into strict src from jsonb_array_elements(state#>'{snapshot,messages}') where value->>'id'=p_command->>'source';
 -- The source proof survives harmless resyncs. Every decision also needs the
 -- current full review version including opt-outs, task state and later mail.
 proof:=p_command->>'proof';
 if proof is null or proof !~ '^[a-f0-9]{64}$' or src->>'sender' is distinct from p_command->>'recipient'
    or acct.mailbox is distinct from p_command->>'mailbox' or nullif(src->>'thread','') is null
    or exists(select 1 from public.integration_events e where e.connection_id=acct.connection_id
       and e.idempotency_key='inbox-'||encode(sha256(convert_to(src->>'external','UTF8')),'hex'))
  then raise exception 'Source already routed or changed' using errcode='PT409'; end if;
 if op='reserve' then
  -- Unique across owners, reconnects, draft regeneration, retries and workers.
  if p_command->>'retry'='true' and not worker and p_command->>'id' is not null then
   update public.gmail_reply_attempts set status='preparing',reserved_at=stamp
    where review_id=acct.id and source_id=(src->>'id')::uuid and evidence=proof and status='quota'
      and id=(p_command->>'id')::uuid and reserved_at<stamp-interval '30 seconds' returning * into item;
  else
  insert into public.gmail_reply_attempts(partner_id,client_id,identity_key,external_id,review_id,source_id,evidence,status)
   values(acct.partner_id,acct.client_id,acct.identity_key,src->>'external',acct.id,(src->>'id')::uuid,proof,'preparing')
   on conflict(partner_id,client_id,identity_key,external_id) do nothing returning * into item;
  end if;
  if not found then return '{"duplicate":true}'; end if;
  -- One cent covers the maximum prompt and completion. No refund on failure.
  insert into public.gmail_reply_budget(month_utc,reserved_cents) values(month_start,1)
   on conflict(month_utc) do update set reserved_cents=public.gmail_reply_budget.reserved_cents+1
    where public.gmail_reply_budget.reserved_cents<1000 and
      (not public.gmail_reply_budget.quota_paused or (not worker and p_command->>'retry'='true'));
  if not found or (clock_timestamp() at time zone 'UTC') >= month_start+interval '1 month'-interval '1 minute' then
   raise exception 'Monthly reply allowance unavailable' using errcode='PT409'; end if;
  return jsonb_build_object('id',item.id);
 end if;
 select * into item from public.gmail_reply_attempts where review_id=acct.id and id=(p_command->>'id')::uuid
   and source_id=(src->>'id')::uuid and external_id=src->>'external' and identity_key=acct.identity_key and evidence=proof for update;
 if not found then raise exception 'Draft changed' using errcode='PT409'; end if;
 if op='complete' then
  if item.status<>'preparing' or stamp>=item.reserved_at+interval '2 minutes' then raise insufficient_privilege; end if;
  if p_command->>'quota'='true' or p_command->>'sealed' is not null then
   update public.gmail_reply_budget set quota_paused=coalesce(p_command->>'quota'='true',false)
    where month_utc=month_start;
  end if;
  update public.gmail_reply_attempts set draft=p_command->>'sealed',status=case when p_command->>'quota'='true' then 'quota' when p_command->>'sealed' is null then 'failed' else 'ready' end where id=item.id;
  return '{"ok":true}';
 end if;
 if not allowed or item.status not in ('ready','failed','quota') and not (item.status='preparing' and stamp>=item.reserved_at+interval '2 minutes')
    or nullif(p_command->>'sealed','') is null or (p_command->>'digest' ~ '^[a-f0-9]{64}$') is not true then raise insufficient_privilege; end if;
 -- A lost response, including process termination after this commit, is
 -- uncertain and permanently consumes the approval. No generic job is queued.
 update public.gmail_reply_attempts set status='uncertain',approved=p_command->>'sealed',approval_digest=p_command->>'digest',
   approved_by=acct.actor_id,approved_at=stamp,claim=gen_random_uuid() where id=item.id and claim is null returning * into item;
 if not found then raise exception 'Already claimed' using errcode='PT409'; end if;
 update public.gmail_review_tasks set status='reviewed',decided_at=stamp where review_id=acct.id and source_id=item.source_id and status='open';
 if not found then raise exception 'Task closed' using errcode='PT409'; end if;
 return jsonb_build_object('claim',item.claim);
end $$;
revoke all on function public.gmail_reply_command(jsonb) from public,anon,authenticated;
grant execute on function public.gmail_reply_command(jsonb) to service_role;
insert into public.platform_schema_state(singleton,current_migration,applied_at)
 values(true,'20261227211029_gmail_reply_approvals',now())
 on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
