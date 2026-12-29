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
insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,config,external_account_name,external_account_id)
 select g,p,c,id,'Discovery test','connected','dry_run','configured','{"workspace_view_only":true}','account@synthetic.invalid','synthetic-discovery'
 from discovery_fixture cross join public.integration_providers where provider_key='google_workspace';
insert into public.integration_secrets(partner_id,client_id,connection_id,secret_kind,encrypted_value)
 select p,c,g,'provider_credentials','synthetic-placeholder' from discovery_fixture;
insert into public.integration_sync_states(partner_id,client_id,connection_id,stream_key,status,last_completed_at)
 select p,c,g,k,'idle',now() from discovery_fixture cross join unnest(array['message','appointment']) k;

set local role service_role;
do $test$
declare f discovery_fixture; snap jsonb; approval jsonb; saved jsonb; blocked boolean; e text:='guest@synthetic.invalid';
begin
 select * into f from discovery_fixture;
 if has_function_privilege('authenticated','public.review_customer_discovery(uuid,uuid,uuid,uuid,uuid,jsonb)','execute')
    or has_function_privilege('anon','public.review_customer_discovery(uuid,uuid,uuid,uuid,uuid,jsonb)','execute')
    or has_table_privilege('authenticated','public.customer_discovery_links','select')
    or not (select relrowsecurity from pg_class where oid='public.customer_discovery_links'::regclass)
    then raise exception 'Discovery must remain server only'; end if;
 blocked:=false;
 begin perform public.review_customer_discovery(f.p,f.c,f.u,gen_random_uuid(),f.g);
 exception when insufficient_privilege then blocked:=true; end;
 if not blocked then raise exception 'Incorrect session accepted'; end if;
 blocked:=false;
 begin perform public.review_customer_discovery(f.p,gen_random_uuid(),f.u,f.s,f.g);
 exception when insufficient_privilege then blocked:=true; end;
 if not blocked then raise exception 'Foreign workspace accepted'; end if;
 insert into public.integration_sync_jobs(partner_id,client_id,connection_id,direction,object_type,operation,status,scheduled_for)
  values(f.p,f.c,f.g,'pull','message','sync','queued',now()),
        (f.p,f.c,f.g,'pull','appointment','sync','failed',now()+interval '5 minutes');
 snap:=public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g);
 if snap#>>'{accounts,0,dueJob}' is distinct from (select id::text from public.integration_sync_jobs where connection_id=f.g and status='queued')
   or snap#>>'{accounts,0,retryAt}' is null then raise exception 'Due job was not separated from deferred retry'; end if;
 update public.integration_sync_jobs set status='dead_letter' where connection_id=f.g and status='queued';
 if public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g)#>>'{accounts,0,dueJob}' is not null
   then raise exception 'Deferred retry or dead letter selected'; end if;
 delete from public.integration_sync_jobs where connection_id=f.g;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'appointment','appointment1',null,
  jsonb_build_object('start_at',now(),'description','never expose this body'),
  jsonb_build_object('id','appointment1','summary','Visit','status','confirmed','organizer',jsonb_build_object('self',true),
    'start',jsonb_build_object('dateTime',now()),'attendees',jsonb_build_array(jsonb_build_object('email',e,'responseStatus','accepted'))),
  now(),now());
 snap:=public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g);
 if snap->>'ready'<>'true' or jsonb_array_length(snap->'events')<>1 or snap::text like '%never expose%' or snap::text like '%synthetic-placeholder%'
   or exists(select 1 from public.crm_contacts where client_id=f.c) then raise exception 'Review projection or no-write boundary failed'; end if;
 approval:=jsonb_build_object('version',snap->>'version','key',gen_random_uuid(),'review',repeat('a',64),'contact',null,'email',e,'ids',jsonb_build_array(snap#>>'{events,0,id}'));
 update public.integration_sync_states set cursor_value='{"pageToken":"next"}' where connection_id=f.g and stream_key='appointment';
 blocked:=false;
 begin perform public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g,approval);
 exception when sqlstate 'PT409' then blocked:=true; end;
 if not blocked then raise exception 'Partial source accepted'; end if;
 update public.integration_sync_states set cursor_value=null where connection_id=f.g and stream_key='appointment';
 saved:=public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g,approval);
 if saved->>'replayed'<>'false' or public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g,approval)->>'replayed'<>'true'
   then raise exception 'Retry did not return the original result'; end if;
 blocked:=false;
 begin perform public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g,approval||jsonb_build_object('review',repeat('b',64)));
 exception when sqlstate 'PT409' then blocked:=true; end;
 if not blocked then raise exception 'Changed key reuse accepted'; end if;
 blocked:=false;
 begin perform public.review_customer_discovery(f.p,f.c,f.u,f.s,f.g,approval||jsonb_build_object('key',gen_random_uuid()));
 exception when sqlstate 'PT409' then blocked:=true; end;
 if not blocked then raise exception 'Stale competing approval accepted'; end if;
 snap:=public.review_customer_discovery(f.p,f.c,f.u,f.s,null);
 if jsonb_array_length(snap->'contacts')<>1 or jsonb_array_length(snap->'links')<>1 or jsonb_array_length(snap->'events')<>1
   or snap#>>'{links,0,contact}' is distinct from snap#>>'{contacts,0,id}' or snap#>>'{contacts,0,email}' is distinct from e
   then raise exception 'Saved source link not visible'; end if;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'message','ab23','aa01',
  jsonb_build_object('provider','gmail','from',e,'to','account@synthetic.invalid','sender',e,'automated',false,'inbound',true,
    'subject','Planning session','body','never expose this body','labels',jsonb_build_array('INBOX')),
  jsonb_build_object('id','ab23','threadId','aa01','labelIds',jsonb_build_array('INBOX'),'payload',jsonb_build_object('headers',
    jsonb_build_array(jsonb_build_object('name','From','value',e),jsonb_build_object('name','To','value','account@synthetic.invalid')))),
  now(),now());
 snap:=public.review_customer_discovery(f.p,f.c,f.u,f.s,null);
 if jsonb_array_length(snap->'events')<>2 or snap::text like '%never expose%' or snap::text not like '%Planning session%'
    or jsonb_array_length(snap->'links')<>1 then raise exception 'Follow-on source evidence unavailable'; end if;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'message','ab23','aa01','{"deleted":true}','{"id":"ab23","deleted":true}',null,now());
 if jsonb_array_length(public.review_customer_discovery(f.p,f.c,f.u,f.s,null)->'events')<>1 then raise exception 'Deleted message still visible'; end if;
 update public.crm_contacts set tags=array['do not contact'] where client_id=f.c;
 if not ((public.review_customer_discovery(f.p,f.c,f.u,f.s,null)->'suppressed') ? e) then raise exception 'Suppression missing'; end if;
 update public.integration_connections set runtime_mode='paused' where id=f.g;
 if jsonb_array_length(public.review_customer_discovery(f.p,f.c,f.u,f.s,null)->'events')<>0 then raise exception 'Paused data exposed'; end if;
 if exists(select 1 from public.crm_leads where client_id=f.c) or exists(select 1 from public.action_jobs where client_id=f.c)
    or exists(select 1 from public.integration_sync_jobs where client_id=f.c)
    or exists(select 1 from public.client_businesses where id=f.c and crm_operating_mode<>'external_crm_only')
   then raise exception 'Approval caused unrelated effects'; end if;
end $test$;
reset role;
rollback;
select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','customer_discovery_acceptance','rolledBack',true,
 'remainingFixtures',(select count(*) from public.partners where slug='cj-acceptance-__RUN_ID__-discovery'),
 'checks',jsonb_build_array('server_only','session_tenant_denial','no_body_or_automatic_creation','due_read_only','partial_source_denial','fresh_history_and_tombstones','confirmed_once_and_replay','suppression_pause','zero_leads_jobs_or_mode_change'))::text as cj_report;
