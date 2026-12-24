-- Isolate pull-only inbox tokens from all reply, billing and activation paths.
-- Stripe credentials remain in the original connection vault.
create table public.customer_channel_accounts (
 id uuid primary key default gen_random_uuid(),
 partner_id uuid not null, client_id uuid not null,
 kind text not null check(kind in ('instagram_messaging','facebook_messenger','stripe')),
 external_account text not null, label text not null,
 encrypted_binding text, stripe_connection uuid,
 events jsonb not null, limited boolean not null, blocked text[] not null default '{}',
 updated_at timestamptz not null default now(), revision uuid not null default gen_random_uuid(),
 unique(partner_id,client_id,id), unique(client_id,kind,external_account),
 foreign key(partner_id,client_id) references public.client_businesses(partner_id,id) on delete cascade,
 foreign key(partner_id,client_id,stripe_connection) references public.integration_connections(partner_id,client_id,id) on delete cascade,
 check ((kind='stripe' and stripe_connection is not null and encrypted_binding is null) or
  (kind<>'stripe' and encrypted_binding is not null and stripe_connection is null)),
 check (jsonb_typeof(events)='array' and jsonb_array_length(events)<=200 and octet_length(events::text)<=480000)
);
create table public.customer_channel_matches (
 partner_id uuid not null, client_id uuid not null, account_id uuid, peer text not null,
 contact_id uuid references public.crm_contacts(id) on delete cascade,
 hubspot_id uuid references public.integration_canonical_records(id) on delete cascade,
 actor_id uuid not null, request_key uuid not null, decision text not null,
 text_id text, encrypted_excerpt text, occurred_at timestamptz,
 created_at timestamptz not null default now(),
 primary key(client_id,request_key),
 foreign key(partner_id,client_id) references public.client_businesses(partner_id,id) on delete cascade,
 foreign key(partner_id,client_id,account_id) references public.customer_channel_accounts(partner_id,client_id,id) on delete cascade,
 unique(client_id,account_id,peer), unique(client_id,text_id),
 check (num_nonnulls(contact_id,hubspot_id)=1),
 check ((account_id is not null and text_id is null and encrypted_excerpt is null and occurred_at is null) or
  (account_id is null and text_id is not null and encrypted_excerpt is not null and occurred_at is not null))
);
alter table public.customer_channel_accounts enable row level security;
alter table public.customer_channel_matches enable row level security;
revoke all on public.customer_channel_accounts,public.customer_channel_matches from public,anon,authenticated,service_role;
grant select,insert,update,delete on public.customer_channel_accounts to service_role;
grant select,insert on public.customer_channel_matches to service_role;

create function public.customer_channels(p_partner uuid,p_client uuid,p_actor uuid,p_session uuid,p_command jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
 op text:=p_command->>'op'; base jsonb; directory jsonb; accounts jsonb; matches jsonb;
 source public.customer_channel_accounts; prior public.customer_channel_matches;
 peer_id text:=p_command->>'peer'; destination uuid:=(p_command->>'contact')::uuid;
 account_key uuid:=(p_command->>'account')::uuid; stripe_id uuid:=(p_command->>'stripe')::uuid;
 version_key text; denied text[]; optouts text[]; linked uuid; existing integer; phone_number text; payer_email text;
begin
 if op in ('bind','refresh','remove','link','text') then
  perform 1 from public.client_businesses where partner_id=p_partner and id=p_client for update;
  perform 1 from public.integration_connections where partner_id=p_partner and client_id=p_client order by id for share;
  perform 1 from public.integration_sync_states where partner_id=p_partner and client_id=p_client and connection_id=(
    select customer_system_connection_id from public.client_businesses where partner_id=p_partner and id=p_client) order by id for share;
  perform 1 from public.customer_channel_accounts where partner_id=p_partner and client_id=p_client order by id for update;
  perform 1 from public.crm_contacts where partner_id=p_partner and client_id=p_client order by id for share;
  perform 1 from public.business_conversations where partner_id=p_partner and client_id=p_client order by id for share;
 end if;
 -- Reuse the same live Auth session, owner, portal, account and CRM checks.
 base:=public.review_customer_discovery(p_partner,p_client,p_actor,p_session,null,null);
 if account_key is not null then
  select * into source from public.customer_channel_accounts where partner_id=p_partner and client_id=p_client and id=account_key;
  if not found then raise insufficient_privilege; end if;
 end if;
 if op='remove' then
   delete from public.customer_channel_accounts where client_id=p_client and partner_id=p_partner
    and id=account_key and revision=(p_command->>'revision')::uuid;
   if not found then raise exception 'Account changed' using errcode='PT409'; end if;
   return '{"ok":true}'::jsonb;
 end if;
 if op in ('bind','refresh') then
  if p_command->>'kind'='stripe' and not exists(select 1 from public.integration_connections c join public.integration_providers p on c.provider_id=p.id
     where c.partner_id=p_partner and c.client_id=p_client and c.id=stripe_id and p.provider_key='stripe' and p.is_active
     and c.external_account_id=p_command->>'external' and c.status='connected' and c.runtime_mode in ('dry_run','live') and c.credential_status='configured')
    then raise insufficient_privilege; end if;
  select coalesce(array_agg(distinct e->>'peer'),'{}') into optouts from jsonb_array_elements(p_command->'events') e where e->>'blocked'='true';
  if op='bind' then
   insert into public.customer_channel_accounts(partner_id,client_id,kind,external_account,label,encrypted_binding,stripe_connection,events,limited,blocked)
   values(p_partner,p_client,p_command->>'kind',p_command->>'external',p_command->>'label',p_command->>'encrypted',stripe_id,p_command->'events',(p_command->>'limited')::boolean,optouts);
  else
   update public.customer_channel_accounts set events=p_command->'events',limited=(p_command->>'limited')::boolean,
    updated_at=now(),revision=gen_random_uuid(),blocked=array(select distinct unnest(source.blocked||optouts))
    where partner_id=p_partner and client_id=p_client and id=account_key and kind=p_command->>'kind'
      and external_account=p_command->>'external' and stripe_connection is not distinct from stripe_id and revision=(p_command->>'revision')::uuid;
   if not found then raise exception 'Account changed' using errcode='PT409'; end if;
  end if;
  return '{"ok":true}'::jsonb;
 end if;
 if op='credential' and source.id is not null and source.revision=(p_command->>'revision')::uuid then
  return jsonb_build_object('encrypted',source.encrypted_binding,'kind',source.kind,'external',source.external_account,'stripe',source.stripe_connection);
 end if;
 select array(select distinct item from (
  select external_thread_id as item from public.business_conversations where partner_id=p_partner and client_id=p_client and opted_out
  union select regexp_replace(c.phone,'[^0-9]','','g') from public.crm_contacts c where c.partner_id=p_partner and c.client_id=p_client and
    (exists(select 1 from unnest(c.tags) tag where regexp_replace(lower(btrim(tag)),'[[:space:]-]+','_','g')
      in ('do_not_contact','opt_out','opted_out','unsubscribed','stop','source_identity_unverified'))
    or exists(select 1 from public.business_conversations t where t.partner_id=p_partner and t.client_id=p_client and t.contact_id=c.id and t.opted_out))
 ) d where nullif(item,'') is not null) into denied;

 -- Never infer a customer from a label, social username or payment amount.
 select coalesce(jsonb_agg(x order by x->>'id'),'[]'::jsonb) into directory from (
  select u || jsonb_build_object('approved', coalesce(c.source='owner_reviewed_channel',false), 'phone',case when base->>'crm' is null then c.phone else h.canonical_data->>'phone' end) as x
  from jsonb_array_elements(base->'contacts') u
  left join public.crm_contacts c on base->>'crm' is null and c.partner_id=p_partner and c.client_id=p_client and c.id=(u->>'id')::uuid
  left join public.integration_canonical_records h on h.partner_id=p_partner and h.client_id=p_client and h.id=(u->>'id')::uuid and h.connection_id=(base->>'crm')::uuid
  where base->>'ready'='true' and jsonb_array_length(base->'contacts')<=1000 and u->>'unverified'='false'
   and not exists(select 1 from public.business_conversations t where t.partner_id=p_partner and t.client_id=p_client and t.contact_id=c.id and t.opted_out)
   and not exists(select 1 from unnest(c.tags) tag where regexp_replace(lower(btrim(tag)),'[[:space:]-]+','_','g')
       in ('do_not_contact','opt_out','opted_out','unsubscribed','stop'))
   and not exists(select 1 from jsonb_array_elements_text((base->'suppressed')||(base->'self')) e where lower(btrim(e))=u->>'email')
   and not exists(select 1 from jsonb_array_elements(base->'contacts') other where other->>'id'<>u->>'id' and other->>'email'=u->>'email')
 ) d where not exists(select 1 from unnest(denied) n where regexp_replace(n,'[^0-9]','','g')=nullif(regexp_replace(x->>'phone','[^0-9]','','g'),''));
 version_key:=encode(sha256(convert_to(jsonb_build_array(base->'crm',directory)::text,'UTF8')),'hex');
 if op='read' then
  select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'kind',a.kind,'label',a.label,'external',a.external_account,
   'revision',a.revision,'at',a.updated_at,'limited',a.limited,'stripe',a.stripe_connection,
   'events',case when a.updated_at between now()-interval '45 minutes' and now() and
      (a.kind<>'stripe' or exists(select 1 from public.integration_connections c where c.id=a.stripe_connection
        and c.partner_id=p_partner and c.client_id=p_client and c.external_account_id=a.external_account and c.status='connected'
        and c.runtime_mode in ('dry_run','live') and c.credential_status='configured'))
    then (select coalesce(jsonb_agg(e),'[]') from jsonb_array_elements(a.events) e
     where not ((e->>'peer')=any(a.blocked||denied))
      and not exists(select 1 from public.customer_channel_matches m where m.client_id=p_client and m.account_id=a.id
       and m.peer=e->>'peer' and not exists(select 1 from jsonb_array_elements(directory) d
       where d->>'id'=coalesce(m.contact_id,m.hubspot_id)::text))
      and not exists(select 1 from jsonb_array_elements_text((base->'suppressed')||(base->'self')) s
       where lower(btrim(s))=e->>'email')) end) order by a.id),'[]') into accounts
   from public.customer_channel_accounts a where a.partner_id=p_partner and a.client_id=p_client;
  select coalesce(jsonb_agg(jsonb_build_object('account',m.account_id,'peer',m.peer,'contact',coalesce(m.contact_id,m.hubspot_id),
    'excerpt',m.encrypted_excerpt,'at',m.occurred_at,'created',m.created_at) order by m.created_at),'[]') into matches
   from public.customer_channel_matches m where m.partner_id=p_partner and m.client_id=p_client
    and exists(select 1 from jsonb_array_elements(directory) c where c->>'id'=coalesce(m.contact_id,m.hubspot_id)::text)
    and not (m.peer=any(denied)) and (m.account_id is not null or not (substr(m.peer,2)=any(denied)));
  return jsonb_build_object('accounts',accounts,'matches',matches,'contacts',directory,'version',version_key,
    'external',base->>'crm' is not null,'ready',base->>'ready'='true' and jsonb_array_length(base->'contacts')<=1000);
 end if;
 if op not in ('link','text') or op is null then raise insufficient_privilege; end if;
 select * into prior from public.customer_channel_matches where client_id=p_client and request_key=(p_command->>'key')::uuid;
 if found then
  if prior.actor_id=p_actor and prior.decision=p_command->>'decision' then return '{"ok":true,"replayed":true}'::jsonb; end if;
  raise exception 'Review changed' using errcode='PT409';
 end if;
 if base->>'ready' is distinct from 'true' or jsonb_array_length(base->'contacts')>1000 or version_key is distinct from p_command->>'version'
   or nullif(peer_id,'') is null or peer_id=any(denied)
   or (destination is not null and not exists(select 1 from jsonb_array_elements(directory) d where d->>'id'=destination::text))
   then raise exception 'Customer changed' using errcode='PT409'; end if;
 if op='link' then
  if source.id is null or source.revision is distinct from (p_command->>'revision')::uuid or source.updated_at<now()-interval '45 minutes'
    or peer_id=any(source.blocked) or not exists(select 1 from jsonb_array_elements(source.events) e where e->>'peer'=peer_id and e->>'incoming'='true')
    or exists(select 1 from jsonb_array_elements(source.events) e, jsonb_array_elements_text((base->'suppressed')||(base->'self')) s
       where e->>'peer'=peer_id and lower(btrim(s))=e->>'email')
    or (source.kind='stripe' and not exists(select 1 from public.integration_connections c where c.id=source.stripe_connection
     and c.partner_id=p_partner and c.client_id=p_client and c.status='connected' and c.runtime_mode in ('dry_run','live')
     and c.credential_status='configured' and c.external_account_id=source.external_account))
   then raise exception 'Source changed' using errcode='PT409'; end if;
  if source.kind='stripe' then
   select count(distinct e->>'email'),min(e->>'email') into existing,payer_email
    from jsonb_array_elements(source.events) e where e->>'peer'=peer_id;
   if existing>1 or exists(select 1 from jsonb_array_elements(base->'contacts') d where d->>'email'=payer_email
        and (d->>'id')::uuid is distinct from destination)
     or exists(select 1 from jsonb_array_elements(directory) d where (d->>'id')::uuid=destination
        and nullif(d->>'email','') is not null and d->>'email'<>payer_email)
    then raise exception 'Conflicting payer' using errcode='PT409'; end if;
  elsif p_command->'excerpts'<>'{}'::jsonb then
   -- Add only the confirmed peer's screened, encrypted snippets to the reviewed events.
   update public.customer_channel_accounts set events=(select jsonb_agg(
     case when e->>'peer'=peer_id and (p_command->'excerpts') ? (e->>'id')
       then e||jsonb_build_object('sealed',p_command->'excerpts'->(e->>'id')) else e end order by n)
     from jsonb_array_elements(source.events) with ordinality as items(e,n))
     where id=source.id and client_id=p_client and partner_id=p_partner;
  end if;
 else
  phone_number:=substr(peer_id,2);
  if account_key is not null or peer_id !~ '^[+][1-9][0-9]{7,14}$' or phone_number=any(denied)
    or (p_command->>'at')::timestamptz>clock_timestamp()+interval '1 minute'
    then raise exception 'Invalid text selection' using errcode='PT409'; end if;
  select count(*),min(id::text)::uuid into existing,linked from public.crm_contacts where partner_id=p_partner and client_id=p_client
    and regexp_replace(phone,'[^0-9]','','g')=phone_number;
  if base->>'crm' is not null then
    select count(*),min(d->>'id')::uuid into existing,linked from jsonb_array_elements(base->'contacts') d
     join public.integration_canonical_records r on r.id=(d->>'id')::uuid and r.connection_id=(base->>'crm')::uuid and r.client_id=p_client and r.partner_id=p_partner
     where regexp_replace(r.canonical_data->>'phone','[^0-9]','','g')=phone_number;
  end if;
  if existing>1 or (existing=1 and linked is distinct from destination)
    or exists(select 1 from jsonb_array_elements(directory) d where d->>'id'=destination::text
      and nullif(regexp_replace(d->>'phone','[^0-9]','','g'),'') is not null and regexp_replace(d->>'phone','[^0-9]','','g')<>phone_number)
    or exists(select 1 from public.customer_channel_matches m where m.client_id=p_client and m.account_id is null and m.peer=peer_id
      and coalesce(m.contact_id,m.hubspot_id) is distinct from destination)
    then raise exception 'Phone requires exact review' using errcode='PT409'; end if;
 end if;
 if destination is null then
   if base->>'crm' is not null or nullif(btrim(p_command->>'name'),'') is null or length(p_command->>'name')>100
    then raise exception 'Choose a customer' using errcode='PT409'; end if;
   insert into public.crm_contacts(partner_id,client_id,first_name,phone,source,created_by)
     values(p_partner,p_client,btrim(p_command->>'name'),case when op='text' then peer_id end,'owner_reviewed_channel',p_actor) returning id into destination;
 end if;
 insert into public.customer_channel_matches(partner_id,client_id,account_id,peer,contact_id,hubspot_id,actor_id,request_key,decision,text_id,encrypted_excerpt,occurred_at)
 values(p_partner,p_client,account_key,peer_id,case when base->>'crm' is null then destination end,case when base->>'crm' is not null then destination end,
   p_actor,(p_command->>'key')::uuid,p_command->>'decision',p_command->>'textId',p_command->>'encrypted',(p_command->>'at')::timestamptz);
 return '{"ok":true,"replayed":false}'::jsonb;
end $$;
revoke all on function public.customer_channels(uuid,uuid,uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.customer_channels(uuid,uuid,uuid,uuid,jsonb) to service_role;
insert into public.platform_schema_state(singleton,current_migration,applied_at)
values(true,'20261220185558_reviewed_customer_channels',now())
on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
