-- Inbox access, reading, sharing with a model, and permission to approve
-- are separate. The job ticket never contains identity, session or content.
create table public.meta_inbox_choices (
 account_id uuid primary key references public.customer_channel_accounts(id) on delete cascade,
 actor_id uuid not null, sid uuid not null, mode text not null check(mode in ('observe','draft','require_approval')),
 generation uuid not null default gen_random_uuid(), ticket uuid unique not null default gen_random_uuid(),
 lease uuid, lease_until timestamptz, next_at timestamptz, queued boolean not null default false,
 issue boolean not null default false, opted_at timestamptz not null default now()
);
-- Dedupe survives removing a source. Only the original account can display a receipt.
create table public.meta_inbox_attempts (
 id uuid primary key default gen_random_uuid(),
 account_id uuid not null, actor_id uuid not null, contact_id uuid not null,
 source_key text unique not null, proof text not null, reserved_at timestamptz not null default clock_timestamp(),
 status text not null check(status in ('preparing','quota','failed','ready','uncertain','sent','rejected')),
 draft text, claim uuid unique, approved_at timestamptz, approved text, digest text, provider_id text, completed_at timestamptz,
 check ((claim is null)=(status in ('preparing','quota','failed','ready'))),
 check (claim is null or (approved is not null and approved_at is not null and digest is not null)),
 check ((status='sent')=(provider_id is not null))
);
create index meta_inbox_receipts on public.meta_inbox_attempts(account_id,actor_id,approved_at desc);
alter table public.meta_inbox_choices enable row level security;
alter table public.meta_inbox_attempts enable row level security;
revoke all on public.meta_inbox_choices, public.meta_inbox_attempts from public,anon,authenticated,service_role;
grant select,insert,update,delete on public.meta_inbox_choices to service_role;
grant select,insert,update on public.meta_inbox_attempts to service_role;

create function owner_onboarding.stop_inbox_reviews() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if tg_table_name='agent_team_settings' then
  delete from public.meta_inbox_choices q using public.customer_channel_accounts a
   where a.id=q.account_id and a.client_id=new.client_id and a.partner_id=new.partner_id
    and (new.status<>'active' or not new.conversations_enabled or
      (a.kind='instagram_messaging' and coalesce(new.channel_authority->>'instagram','off')='off'));
 else
  delete from public.meta_inbox_choices q using public.customer_channel_accounts a
   where a.id=q.account_id and a.client_id=new.client_id and a.partner_id=new.partner_id
    and (new.status<>'active' or not new.inquiries or (a.kind='instagram_messaging' and not new.instagram));
 end if;
 return new;
end $$;
revoke all on function owner_onboarding.stop_inbox_reviews() from public,anon,authenticated;
create trigger meta_inbox_team_stop after update of status,conversations_enabled,channel_authority on public.agent_team_settings
 for each row execute function owner_onboarding.stop_inbox_reviews();
create trigger meta_inbox_activation_stop after insert or update of status,inquiries,instagram on public.business_agent_activation
 for each row execute function owner_onboarding.stop_inbox_reviews();

-- Reuse customer_channels for the verified SID, tenant, CRM directory,
-- selected HubSpot, suppression and opt-out fences, including each worker run.
create function public.meta_inbox_command(p_command jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare
 op text:=p_command->>'op'; worker boolean:=p_command ? 'ticket';
 partner uuid:=(p_command->>'partner')::uuid; client uuid:=(p_command->>'client')::uuid;
 actor uuid:=(p_command->>'actor')::uuid; sid_key uuid:=(p_command->>'session')::uuid;
 key_id uuid:=(p_command->>'account')::uuid; choice public.meta_inbox_choices; a public.customer_channel_accounts;
 t public.agent_team_settings; plan public.business_agent_activation; item public.meta_inbox_attempts;
 directory jsonb; source jsonb; available jsonb:='[]'; receipts jsonb; entry jsonb;
 authority text; wanted text:=p_command->>'mode'; guard text; readable boolean; drafting boolean; sending boolean;
 stamp timestamptz:=clock_timestamp(); month_start date:=date_trunc('month',stamp at time zone 'UTC')::date;
begin
 if op='receipt' and not worker then
  -- A lost response or a crash after claim is uncertain forever. Recording
  -- an actual receipt after revocation cannot initiate another send.
  if p_command->>'result'='sent' and length(p_command->>'provider')<=320 and p_command->>'provider' ~ '^[a-zA-Z0-9_=:.+/-]+$' then
   update public.meta_inbox_attempts set status='sent',provider_id=p_command->>'provider',completed_at=stamp
    where claim=(p_command->>'claim')::uuid and status='uncertain';
  elsif p_command->>'result'='rejected' then
   update public.meta_inbox_attempts set status='rejected',completed_at=stamp
    where claim=(p_command->>'claim')::uuid and status='uncertain';
  else raise insufficient_privilege; end if;
  if not found then raise insufficient_privilege; end if;
  return '{"ok":true}';
 end if;
 if op is null then raise insufficient_privilege; end if;
 if worker then
  if op not in ('claim','inspect','store','reserve','complete','finish') then raise insufficient_privilege; end if;
  select * into choice from public.meta_inbox_choices where ticket=(p_command->>'ticket')::uuid
     and generation=(p_command->>'generation')::uuid;
  if not found then return '{"stopped":true}'; end if;
  key_id:=choice.account_id; actor:=choice.actor_id; sid_key:=choice.sid;
  select partner_id,client_id into partner,client from public.customer_channel_accounts where id=key_id;
  if not found or owner_onboarding.discovery_owner(actor,sid_key) is null then return '{"stopped":true}'; end if;
 elsif op='list' then
  directory:=public.customer_channels(partner,client,actor,sid_key,'{"op":"read"}');
  return jsonb_build_object('accounts',array(select acc->>'id' from jsonb_array_elements(directory->'accounts') acc where acc->>'kind'<>'stripe'));
 elsif op not in ('inspect','configure','refresh','stop','approve','reserve','complete','rebind') then raise insufficient_privilege;
 end if;

 -- Same lock order as customer linking and activation. No network operation
 -- is performed while holding a SQL lock.
 perform 1 from public.client_businesses where id=client and partner_id=partner for update;
 perform 1 from public.integration_connections where client_id=client and partner_id=partner order by id for share;
 perform 1 from public.integration_sync_states where client_id=client and partner_id=partner order by id for share;
 select * into a from public.customer_channel_accounts where id=key_id and partner_id=partner and client_id=client and kind<>'stripe' for update;
 if not found then
  if worker then return '{"stopped":true}'; end if;
  raise insufficient_privilege;
 end if;
 select * into t from public.agent_team_settings where client_id=client and partner_id=partner for share;
 select * into plan from public.business_agent_activation where client_id=client and partner_id=partner for share;
 select * into choice from public.meta_inbox_choices where account_id=a.id for update;
 if worker and (choice.ticket is distinct from (p_command->>'ticket')::uuid or choice.generation is distinct from (p_command->>'generation')::uuid
   or choice.account_id is null or (op<>'claim' and (choice.lease is null or choice.lease is distinct from (p_command->>'lease')::uuid
     or choice.lease_until<=clock_timestamp()))) then return '{"stopped":true}'; end if;
 perform 1 from public.business_workspace_profiles where client_id=client and partner_id=partner for share;
 perform 1 from public.business_context_reviews where client_id=client and partner_id=partner for share;
 perform 1 from public.client_knowledge_profiles where client_id=client and partner_id=partner for share;
 perform 1 from public.crm_contacts where client_id=client and partner_id=partner order by id for share;
 perform 1 from public.business_conversations where client_id=client and partner_id=partner order by id for share;
 directory:=public.customer_channels(partner,client,actor,sid_key,'{"op":"read"}');
 select value into strict source from jsonb_array_elements(directory->'accounts') where value->>'id'=key_id::text;

 if op='rebind' then
   if a.external_account is distinct from p_command->>'external' or a.kind is distinct from p_command->>'kind'
     or a.revision is distinct from (p_command->>'revision')::uuid or nullif(p_command->>'encrypted','') is null then raise insufficient_privilege; end if;
   delete from public.meta_inbox_choices where account_id=a.id;
   update public.customer_channel_accounts set encrypted_binding=p_command->>'encrypted',label=p_command->>'label' where id=a.id;
   return public.customer_channels(partner,client,actor,sid_key,p_command||'{"op":"refresh"}');
 end if;
 authority:=case when a.kind='instagram_messaging' then coalesce(t.channel_authority->>'instagram','off')
    -- Messenger has no legacy authority toggle. The explicit per-inbox choice below is mandatory.
    else coalesce(t.channel_authority->>'facebook_messenger','per_inbox') end;
 readable:=coalesce(t.status='active' and t.conversations_enabled and authority in ('observe','draft','require_approval','per_inbox')
   and (plan.client_id is null or (plan.status='active' and plan.inquiries and (a.kind='facebook_messenger' or plan.instagram))),false);
 drafting:=coalesce(readable and authority in ('draft','require_approval','per_inbox') and directory->>'ready'='true'
  and (a.kind='facebook_messenger' or ((plan.client_id is null or plan.instagram) and public.business_channel_can_draft(partner,client,'instagram',null)))
  and public.business_context_has_no_conflicts(partner,client)
  and exists(select 1 from public.business_context_reviews r join public.business_workspace_profiles p
   on p.partner_id=r.partner_id and p.client_id=r.client_id where r.partner_id=partner and r.client_id=client and r.profile_revision::timestamptz=p.updated_at),false);
 sending:=drafting and authority in ('require_approval','per_inbox') and exists(
   select 1 from public.client_businesses b join public.client_beta_acceptances beta
    on beta.partner_id=b.partner_id and beta.client_id=b.id and beta.package_id=b.package_id
   join public.memberships m on m.user_id=beta.accepted_by and m.partner_id=b.partner_id and m.client_id=b.id
   where b.id=client and b.partner_id=partner and m.status='active' and m.role='client_owner');
 guard:=encode(sha256(convert_to(jsonb_build_array(actor,sid_key,client,partner,key_id,a.revision,t.authority_revision,
   choice.generation,choice.mode,readable,drafting,sending,directory->>'version')::text,'UTF8')),'hex');
 if not worker and op<>'inspect' and guard is distinct from p_command->>'guard' then raise exception 'Review changed' using errcode='PT409'; end if;
 if op='stop' then
  delete from public.meta_inbox_choices where account_id=a.id;
  return '{"ok":true}';
 end if;
 if worker and not readable then return '{"stopped":true}'; end if;
 if op in ('configure','refresh') then
  if not readable or (op='refresh' and (choice.actor_id is distinct from actor or choice.sid is distinct from sid_key))
    or (op='configure' and (wanted is null or wanted not in ('observe','draft','require_approval')
     or (wanted='draft' and not drafting) or (wanted='require_approval' and not sending))) then raise insufficient_privilege; end if;
  if op='refresh' and choice.lease_until>stamp then raise exception 'Already running' using errcode='PT409'; end if;
  insert into public.meta_inbox_choices(account_id,actor_id,sid,mode,lease,lease_until)
   values(a.id,actor,sid_key,case when op='configure' then wanted else choice.mode end,gen_random_uuid(),stamp+interval '210 seconds')
   on conflict(account_id) do update set actor_id=excluded.actor_id,sid=excluded.sid,mode=excluded.mode,generation=gen_random_uuid(),
    ticket=gen_random_uuid(),lease=excluded.lease,lease_until=excluded.lease_until,next_at=null,queued=false,issue=false, opted_at=stamp
   returning * into choice;
  return jsonb_build_object('ticket',choice.ticket,'generation',choice.generation,'lease',choice.lease);
 end if;
 if op='claim' then
  if choice.lease_until>stamp or choice.next_at>stamp+interval '5 seconds' then return '{"busy":true}'; end if;
  update public.meta_inbox_choices set lease=gen_random_uuid(),lease_until=stamp+interval '210 seconds',queued=false
    where account_id=key_id returning * into choice;
  return jsonb_build_object('lease',choice.lease);
 end if;
 if op='finish' then
  update public.meta_inbox_choices set lease=null,lease_until=null,queued=(p_command->>'queued')::boolean,
    ticket=(p_command->>'next')::uuid,next_at=clock_timestamp()+interval '15 minutes',issue=(p_command->>'issue')::boolean where account_id=key_id;
  return '{"ok":true}';
 end if;
 if op='store' then
  if p_command->>'external' is distinct from a.external_account then raise insufficient_privilege; end if;
  return public.customer_channels(partner,client,actor,sid_key,jsonb_build_object('op','refresh','account',a.id,
    'kind',a.kind,'external',a.external_account,'events',p_command->'events','limited',p_command->'limited','revision',p_command->'revision'));
 end if;


 if (op in ('approve','reserve','complete') and
    (choice.actor_id is distinct from actor or choice.sid is distinct from sid_key or not drafting or choice.mode not in ('draft','require_approval')
      or (op='approve' and (choice.mode<>'require_approval' or not sending or choice.issue or choice.lease_until>stamp))
      or (worker and guard is distinct from p_command->>'guard'))) then raise insufficient_privilege; end if;
 -- Exclude every sender without a unique approved link in the current CRM.
 -- Compare times before filtering for incoming, usable text or readiness.
 if directory->>'ready'='true' and jsonb_typeof(source->'events')='array' then
  with linked as (
   select e, m->>'contact' contact, d->>'name' customer,
    encode(sha256(convert_to(jsonb_build_array(partner,client,a.kind,a.external_account,e->>'peer',e->>'id')::text,'UTF8')),'hex') sk
   from jsonb_array_elements(source->'events') e
   join jsonb_array_elements(directory->'matches') m on m->>'account'=key_id::text and m->>'peer'=e->>'peer'
   join jsonb_array_elements(directory->'contacts') d on d->>'id'=m->>'contact'
   where e->>'direct'='true' and e->>'incoming'='true' and e->>'sealed' is not null and e->>'thread' is not null
    and (e->>'at')::timestamptz between clock_timestamp()-interval '23 hours 50 minutes' and clock_timestamp()
    and not exists(select 1 from jsonb_array_elements(source->'events') later where later->>'peer'=e->>'peer'
     and later->>'id'<>e->>'id' and (later->>'at'>=e->>'at' or later->>'thread' is distinct from e->>'thread'))
    and not exists(select 1 from public.business_conversations b where b.client_id=client and b.partner_id=partner and b.opted_out
      and (b.contact_id::text=m->>'contact' or b.external_thread_id in (e->>'peer',e->>'thread')))
  )
  select coalesce(jsonb_agg(jsonb_build_object('event',l.e,'contact',l.contact,'customer',l.customer,'key',l.sk,
    'id',r.id,'proof',r.proof,'draft',case when drafting and choice.actor_id=actor and choice.sid=sid_key and choice.mode<>'observe' then r.draft end,
    'status',case when r.status='preparing' and r.reserved_at<stamp-interval '2 minutes' then 'failed' else r.status end)
    order by l.e->>'at' desc),'[]') into available
   from linked l left join public.meta_inbox_attempts r on r.source_key=l.sk
   where r.id is null or (r.actor_id=actor and r.contact_id::text=l.contact and r.account_id=a.id and r.claim is null);
 end if;
 if op='inspect' then
  select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'status',r.status,'at',r.approved_at,'approved',r.approved,
    'receipt',r.provider_id) order by r.approved_at desc),'[]') into receipts
   from (select * from public.meta_inbox_attempts where account_id=a.id and actor_id=actor and claim is not null
     order by approved_at desc limit 10) r;
  return jsonb_build_object('account',a.id,'revision',a.revision,'kind',a.kind,'external',a.external_account,'label',a.label,
   'encrypted',a.encrypted_binding,'partner',partner,'client',client,'guard',guard,'mode',coalesce(choice.mode,'off'),
   'mine',coalesce(choice.actor_id=actor and choice.sid=sid_key,false),
   'planBlocked',coalesce(plan.client_id is not null and (plan.status<>'active' or not plan.inquiries or (a.kind='instagram_messaging' and not plan.instagram)),false),
   'readable',readable,'drafting',drafting,'sending',sending,'at',a.updated_at,'limited',a.limited,
   'stale',jsonb_typeof(source->'events') is distinct from 'array','queued',coalesce(choice.queued,false),'issue',coalesce(choice.issue,false),
   'next',choice.next_at,'busy',coalesce(choice.lease_until>stamp,false),'items',available,'receipts',receipts,
   'quota',exists(select 1 from public.gmail_reply_budget where month_utc=month_start and quota_paused),
   'capped',exists(select 1 from public.gmail_reply_budget where month_utc=month_start and reserved_cents>=1000),
   'linked',array(select m->>'peer' from jsonb_array_elements(directory->'matches') m where m->>'account'=a.id::text));
 end if;
 select value into entry from jsonb_array_elements(available) where value->>'key'=p_command->>'source';
 if not found or (p_command->>'proof' ~ '^[a-f0-9]{64}$') is not true then raise exception 'Source changed' using errcode='PT409'; end if;
 if op='reserve' then
  if not worker and entry->>'status'='quota' then
   update public.meta_inbox_attempts set status='preparing',reserved_at=stamp
    where source_key=entry->>'key' and status='quota' and proof=p_command->>'proof' and reserved_at<stamp-interval '30 seconds'
    returning * into item;
  else
   insert into public.meta_inbox_attempts(account_id,actor_id,contact_id,source_key,proof,status)
    values(a.id,actor,(entry->>'contact')::uuid,entry->>'key',p_command->>'proof','preparing')
    on conflict(source_key) do nothing returning * into item;
  end if;
  if not found then return '{"duplicate":true}'; end if;
  -- Shared live Gmail allowance. Never refund failed, incomplete or lost requests.
  insert into public.gmail_reply_budget(month_utc,reserved_cents) values(month_start,1)
   on conflict(month_utc) do update set reserved_cents=public.gmail_reply_budget.reserved_cents+1
    where public.gmail_reply_budget.reserved_cents<1000 and (not public.gmail_reply_budget.quota_paused or not worker);
  if not found or (clock_timestamp() at time zone 'UTC')>=month_start+interval '1 month'-interval '1 minute' then
   raise exception 'Reply allowance unavailable' using errcode='PT409'; end if;
  return jsonb_build_object('id',item.id);
 end if;
 select * into item from public.meta_inbox_attempts where id=(p_command->>'id')::uuid and account_id=key_id and actor_id=actor
    and source_key=entry->>'key' and proof=p_command->>'proof' and claim is null for update;
 if not found then raise exception 'Draft changed' using errcode='PT409'; end if;
 if op='complete' then
  if item.status<>'preparing' or item.reserved_at<stamp-interval '2 minutes' then raise insufficient_privilege; end if;
  if p_command->>'quota'='true' or (not worker and p_command->>'sealed' is not null) then
   update public.gmail_reply_budget set quota_paused=coalesce(p_command->>'quota'='true',false) where month_utc=month_start;
  end if;
  update public.meta_inbox_attempts set draft=p_command->>'sealed',
    status=case when p_command->>'quota'='true' then 'quota' when p_command->>'sealed' is not null then 'ready' else 'failed' end where id=item.id;
  return '{"ok":true}';
 end if;
 if op<>'approve' or worker or entry->>'status' not in ('ready','failed','quota') or nullif(p_command->>'sealed','') is null
   or (p_command->>'digest' ~ '^[a-f0-9]{64}$') is not true then raise insufficient_privilege; end if;
 update public.meta_inbox_attempts set status='uncertain',claim=gen_random_uuid(),approved_at=clock_timestamp(),
  approved=p_command->>'sealed',digest=p_command->>'digest' where id=item.id and claim is null returning * into item;
 if not found then raise exception 'Already claimed' using errcode='PT409'; end if;
 return jsonb_build_object('claim',item.claim);
end $$;
revoke all on function public.meta_inbox_command(jsonb) from public,anon,authenticated;
grant execute on function public.meta_inbox_command(jsonb) to service_role;
insert into public.platform_schema_state(singleton,current_migration,applied_at)
 values(true,'20261229134355_meta_inbox_reviews',now())
 on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
