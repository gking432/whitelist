-- Disposable session, real persistence and connector RPCs. No network calls.
begin;
set local statement_timeout='45s'; set local lock_timeout='5s';
-- __ISOLATION_ASSERTION__
select pg_advisory_xact_lock(1937402189);
create temp table discovery_fixture(p uuid,c uuid,u uuid,s uuid,g uuid);
insert into discovery_fixture select gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid();
grant select on discovery_fixture to service_role;
insert into auth.users(id,email,email_confirmed_at) select u,'cj-acceptance-__RUN_ID__@synthetic.invalid',now() from discovery_fixture;
insert into auth.sessions(id,user_id,created_at,updated_at,not_after) select s,u,now(),now(),now()+interval '1 hour' from discovery_fixture;
insert into public.partners(id,name,slug,status) select p,'Synthetic customer journey acceptance discovery','cj-acceptance-__RUN_ID__-discovery','active' from discovery_fixture;
insert into public.client_businesses(id,partner_id,name,slug,status,client_portal_enabled,crm_operating_mode,default_runtime_mode)
 select c,p,'Synthetic customer journey acceptance discovery','cj-acceptance-__RUN_ID__-discovery','active',true,'external_crm_only','sandbox' from discovery_fixture;
insert into public.memberships(user_id,partner_id,client_id,role,status) select u,p,c,'client_owner','active' from discovery_fixture;
insert into public.business_workspace_profiles(partner_id,client_id,profile) select p,c,'{"description":"Discovery test"}' from discovery_fixture;

set local role service_role;
do $test$
declare f discovery_fixture; snap jsonb; msg jsonb; src jsonb; a jsonb; link jsonb; customer uuid; stripe_id uuid:=gen_random_uuid();
begin
 select * into f from discovery_fixture;
 if has_function_privilege('authenticated','public.customer_channels(uuid,uuid,uuid,uuid,jsonb)','execute')
  or has_function_privilege('anon','public.customer_channels(uuid,uuid,uuid,uuid,jsonb)','execute')
  or has_table_privilege('authenticated','public.customer_channel_accounts','select')
  or has_table_privilege('anon','public.customer_channel_matches','select') then raise exception 'Private data exposed'; end if;
 begin
   perform public.customer_channels(f.p,f.c,f.u,gen_random_uuid(),'{"op":"read"}');
   raise exception 'Foreign session accepted';
 exception when insufficient_privilege then null; end;
 begin
   perform public.customer_channels(f.p,gen_random_uuid(),f.u,f.s,'{"op":"read"}');
   raise exception 'Foreign business accepted';
 exception when insufficient_privilege then null; end;
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 msg:=jsonb_build_object('op','text','peer','+13125550101','encrypted','sealed example','textId','selected-once',
    'at',now(),'name','Test customer','key',gen_random_uuid(),'version',snap->>'version','decision','decision-1');
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,msg||jsonb_build_object('contact',gen_random_uuid()));
   raise exception 'Unknown customer accepted';
 exception when sqlstate 'PT409' then null; end;
 perform public.customer_channels(f.p,f.c,f.u,f.s,msg);
 if public.customer_channels(f.p,f.c,f.u,f.s,msg)->>'replayed'<>'true' then raise exception 'Missing replay'; end if;
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,msg||'{"decision":"different"}');
   raise exception 'Changed replay';
 exception when sqlstate 'PT409' then null; end;
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 customer:=(snap#>>'{contacts,0,id}')::uuid;
 if customer is null or jsonb_array_length(snap->'matches')<>1 or snap#>>'{contacts,0,approved}' is distinct from 'true'
   then raise exception 'Profile missing'; end if;
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,msg||jsonb_build_object('key',gen_random_uuid(),'version',snap->>'version','contact',customer));
   raise exception 'Duplicate selection accepted';
 exception when unique_violation then null; end;
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,msg||jsonb_build_object('key',gen_random_uuid(),'version',snap->>'version','contact',customer,'peer','+13125550102','textId','different'));
   raise exception 'Conflicting phone accepted';
 exception when sqlstate 'PT409' then null; end;

 src:='{"op":"bind","kind":"instagram_messaging","label":"Page","external":"46/88","encrypted":"private-token","limited":false,
    "events":[{"peer":"21","incoming":true,"id":"message-1"},{"peer":"22","incoming":true,"blocked":true}]}';
 perform public.customer_channels(f.p,f.c,f.u,f.s,src);
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 a:=snap#>'{accounts,0}';
 if snap::text like '%private-token%' or jsonb_array_length(a->'events')<>1 or (select count(*) from public.crm_contacts where client_id=f.c)<>1
  then raise exception 'Token leak, blocked customer or automatic creation'; end if;
 link:=jsonb_build_object('op','link','key',gen_random_uuid(),'version',snap->>'version','contact',customer,
   'decision','decision-2','peer','21','account',a->>'id','revision',a->>'revision');
 begin
  perform public.customer_channels(f.p,f.c,f.u,f.s,link||'{"peer":"22"}');
  raise exception 'STOP accepted';
 exception when sqlstate 'PT409' then null; end;
 begin
  perform public.customer_channels(f.p,f.c,f.u,f.s,link||jsonb_build_object('revision',gen_random_uuid()));
  raise exception 'Changed source accepted';
 exception when sqlstate 'PT409' then null; end;
 perform public.customer_channels(f.p,f.c,f.u,f.s,link||'{"excerpts":{"message-1":"sealed-snippet"}}');
 if public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}')#>>'{accounts,0,events,0,sealed}' is distinct from 'sealed-snippet'
   then raise exception 'Sealed snippet missing'; end if;
 perform public.customer_channels(f.p,f.c,f.u,f.s,src||jsonb_build_object('op','refresh','account',a->>'id','revision',a->>'revision',
    'events','[{"peer":"21","incoming":true,"id":"message-2"},{"peer":"22","incoming":true}]'::jsonb));
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 if jsonb_array_length(snap->'matches')<>2 or jsonb_array_length(snap#>'{accounts,0,events}')<>1 or
   snap#>>'{accounts,0,events,0,id}' is distinct from 'message-2' then raise exception 'Refresh lost identity or suppression'; end if;
 begin
  perform public.customer_channels(f.p,f.c,f.u,f.s,link||'{"op":"remove"}');
  raise exception 'Stale removal accepted';
 exception when sqlstate 'PT409' then null; end;
 update public.customer_channel_accounts set updated_at=now()-interval '46 minutes' where client_id=f.c;
 if public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}')#>'{accounts,0,events}' is distinct from 'null'::jsonb
   then raise exception 'Stale events exposed'; end if;
 perform public.customer_channels(f.p,f.c,f.u,f.s,link||jsonb_build_object('op','remove','revision',snap#>>'{accounts,0,revision}'));
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 if jsonb_array_length(snap->'accounts')<>0 or jsonb_array_length(snap->'matches')<>1 or jsonb_array_length(snap->'contacts')<>1
   then raise exception 'Removal leaked links or erased customer'; end if;
 insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,config,external_account_name,external_account_id)
 select stripe_id,f.p,f.c,id,'Customer payments','connected','dry_run','configured','{"workspace_view_only":true}','Payments','acct_Example'
 from public.integration_providers where provider_key='stripe';
 src:=jsonb_build_object('op','bind','kind','stripe','stripe',stripe_id,'label','Stripe','external','acct_Example','limited',false,
    'events','[{"peer":"cus_Sample","id":"pi_Example","incoming":true,"email":"payer@synthetic.invalid"}]'::jsonb);
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,src||'{"external":"acct_Other"}');
   raise exception 'Other Stripe account accepted';
 exception when insufficient_privilege then null; end;
 perform public.customer_channels(f.p,f.c,f.u,f.s,src);
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 a:=snap#>'{accounts,0}';
 link:=jsonb_build_object('op','link','key',gen_random_uuid(),'version',snap->>'version','contact',customer,
   'decision','decision-3','peer','cus_Sample','account',a->>'id','revision',a->>'revision');
 perform public.customer_channels(f.p,f.c,f.u,f.s,link);
 update public.integration_connections set runtime_mode='paused' where id=stripe_id;
 if public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}')#>'{accounts,0,events}' is distinct from 'null'::jsonb
   then raise exception 'Paused payment account exposed'; end if;
 begin
  perform public.customer_channels(f.p,f.c,f.u,f.s,link||jsonb_build_object('key',gen_random_uuid()));
  raise exception 'Paused payment account linked';
 exception when sqlstate 'PT409' then null; end;
 update public.crm_contacts set tags=array['do not contact'] where client_id=f.c;
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 if jsonb_array_length(snap->'matches')<>0 or jsonb_array_length(snap->'contacts')<>0 then raise exception 'Opt-out leaked'; end if;
 begin
   perform public.customer_channels(f.p,f.c,f.u,f.s,msg||jsonb_build_object('key',gen_random_uuid(),'version',snap->>'version','textId','different'));
   raise exception 'Opt-out recreated';
 exception when sqlstate 'PT409' then null; end;
 insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,config,external_account_name,external_account_id)
 select f.g,f.p,f.c,id,'Selected CRM','connected','paused','configured','{"workspace_view_only":true,"hubspot_owner_crm":true}','Test CRM','1234'
 from public.integration_providers where provider_key='hubspot';
 update public.client_businesses set customer_system_connection_id=f.g where partner_id=f.p and id=f.c;
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 if snap->>'external' is distinct from 'true' or snap->>'ready' is distinct from 'false' then raise exception 'Paused CRM ignored'; end if;
 begin
  perform public.customer_channels(f.p,f.c,f.u,f.s,msg||jsonb_build_object('key',gen_random_uuid(),'version',snap->>'version','peer','+13125550109','textId','other'));
  raise exception 'Made local customer despite selected CRM';
 exception when sqlstate 'PT409' then null; end;
 if exists(select 1 from public.crm_leads where client_id=f.c) or exists(select 1 from public.action_jobs where client_id=f.c)
    or exists(select 1 from public.integration_sync_jobs where client_id=f.c)
    or exists(select 1 from public.client_businesses where id=f.c and crm_operating_mode<>'external_crm_only')
   then raise exception 'Unexpected operational effects'; end if;
end $test$;
reset role;
rollback;
select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','customer_channels_acceptance','rolledBack',true,
 'remainingFixtures',(select count(*) from public.partners where slug='cj-acceptance-__RUN_ID__-discovery'),
 'checks',jsonb_build_array('server_only','session_tenant_denial','customer_scope','manual_replay','phone_conflict','no_token_leak','blocked_peer','revision_cas','refresh','disconnect','opt_out','stripe_scope_pause','selected_crm','no_jobs'))::text as cj_report;
