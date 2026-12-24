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
insert into public.agent_team_settings(partner_id,client_id,status,channel_authority)
 select p,c,'paused','{"email":"off"}' from discovery_fixture;
update public.integration_sync_states set cursor_value='{"historyId":"250"}' where connection_id=(select g from discovery_fixture) and stream_key='message';
set local role service_role;
do $seed$
declare f discovery_fixture;
begin
 select * into f from discovery_fixture;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'message','ab23','aa01',
  '{"provider":"gmail","from":"Sam <guest@synthetic.invalid>","to":"account@synthetic.invalid","sender":"guest@synthetic.invalid","subject":"Repair quote","preview":"Can you send a quote for the repair?","inbound":true,"automated":false,"labels":["INBOX"]}',
  '{"id":"ab23","threadId":"aa01","payload":{"headers":[{"name":"From","value":"Sam <guest@synthetic.invalid>"},{"name":"To","value":"account@synthetic.invalid"}]}}',
  now()-interval '2 hours',now());
end $seed$;
do $test$
declare f discovery_fixture; who jsonb; state jsonb; work jsonb; cmd jsonb; msg jsonb; ticket jsonb; fresh jsonb;
begin
 select * into f from discovery_fixture;
 if has_function_privilege('authenticated','public.owner_gmail_review(jsonb)','execute') or
    has_function_privilege('anon','public.owner_gmail_review(jsonb)','execute') or
    has_table_privilege('authenticated','public.gmail_review_accounts','select') or
    has_table_privilege('anon','public.gmail_review_tasks','select') then raise exception 'Public permissions'; end if;
 who:=jsonb_build_object('partner',f.p,'client',f.c,'actor',f.u,'session',f.s,'connection',f.g,'op','snapshot');
 begin
  perform public.owner_gmail_review(who||jsonb_build_object('session',gen_random_uuid()));
  raise exception 'Wrong SID';
 exception when insufficient_privilege then null; end;
 begin
  perform public.owner_gmail_review(who||jsonb_build_object('connection',gen_random_uuid()));
  raise exception 'Wrong account';
 exception when insufficient_privilege then null; end;
 state:=public.owner_gmail_review(who);
 if state->>'active'<>'false' or state->>'snapshot' is not null then raise exception 'Unexpected access'; end if;
 cmd:=who||jsonb_build_object('op','enable','guard',state->>'guard');
 begin
  perform public.owner_gmail_review(cmd);
  raise exception 'Off bypassed';
 exception when insufficient_privilege then null; end;
 perform public.owner_gmail_review(cmd||'{"op":"observe"}');
 state:=public.owner_gmail_review(who);
 if state->>'active'<>'false' or state->>'observe'<>'false' then raise exception 'Authority did not remain separate'; end if;
 work:=public.owner_gmail_review(cmd||jsonb_build_object('guard',state->>'guard'));
 state:=public.owner_gmail_review(work||'{"op":"snapshot"}');
 msg:=state#>'{snapshot,messages,0}';
 if msg->>'external' is distinct from 'ab23' then raise exception 'Missing source'; end if;
 cmd:=work||jsonb_build_object('op','publish','version',state->>'version',
  'matches',jsonb_build_array(jsonb_build_object('id',msg->>'id','reason','pricing')));
 begin
  perform public.owner_gmail_review(cmd||jsonb_build_object('matches',jsonb_build_array(jsonb_build_object('id',gen_random_uuid(),'reason','pricing'))));
  raise exception 'Forged source';
 exception when insufficient_privilege then null; end;
 perform public.owner_gmail_review(cmd);
 perform public.owner_gmail_review(cmd);
 if (select count(*) from public.gmail_review_tasks t join public.gmail_review_accounts a on a.id=t.review_id where a.client_id=f.c)<>1
   then raise exception 'Duplicate work'; end if;
 ticket:=public.owner_gmail_review(work||'{"op":"finish","delay":900}');
 if public.owner_gmail_review(work||'{"op":"check"}')->>'stopped' is distinct from 'true' or
    public.owner_gmail_review(ticket||'{"op":"claim"}')->>'early' is distinct from 'true' then raise exception 'Old or early delivery'; end if;
 update public.gmail_review_accounts set next_at=now()-interval '1 minute' where client_id=f.c;
 fresh:=public.owner_gmail_review(ticket||'{"op":"claim"}');
 if fresh->>'lease' is null or public.owner_gmail_review(ticket||'{"op":"claim"}')->>'busy' is distinct from 'true' then raise exception 'Double lease'; end if;
 if public.owner_gmail_review(ticket||jsonb_build_object('op','check','lease',gen_random_uuid()))->>'stopped' is distinct from 'true'
    then raise exception 'Unleased worker authorized'; end if;
 perform public.owner_gmail_review(ticket||jsonb_build_object('op','retry','lease',fresh->>'lease'));
 work:=public.owner_gmail_review(ticket||'{"op":"claim"}');
 if work->>'lease' is null or work->>'lease'=fresh->>'lease' then raise exception 'No lease rotation'; end if;
 update public.integration_sync_states set last_completed_at=now()-interval '46 minutes' where connection_id=f.g and stream_key='message';
 state:=public.owner_gmail_review(who);
 if state->>'fresh' is distinct from 'false' or state->>'snapshot' is not null or jsonb_array_length(state->'tasks')<>0
    then raise exception 'Old import exposed'; end if;
 update public.integration_sync_states set last_completed_at=now() where connection_id=f.g and stream_key='message';
 state:=public.owner_gmail_review(who);
 cmd:=who||jsonb_build_object('op','decide','guard',state->>'guard','source',msg->>'id','decision','reviewed','version',state->>'version');
 perform public.owner_gmail_review(cmd);
 perform public.owner_gmail_review(cmd);
 if jsonb_array_length(public.owner_gmail_review(who)->'tasks')<>0 then raise exception 'Decision lost'; end if;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'message','ab25','aa01',
    '{"provider":"gmail","inbound":false,"automated":false,"labels":["SENT"]}','{"id":"ab25","threadId":"aa01"}',now()-interval '1 minute',now());
 if jsonb_array_length(public.owner_gmail_review(who)#>'{snapshot,messages}')<>0 then raise exception 'Replied request surfaced'; end if;
 begin perform public.owner_gmail_review(cmd); raise exception 'Stale decision accepted';
 exception when sqlstate 'PT409' then null; end;
 perform public.owner_gmail_review(cmd||'{"op":"disable"}');
 if public.owner_gmail_review(ticket||'{"op":"claim"}')->>'stopped' is distinct from 'true' then raise exception 'Old ticket survived stop'; end if;
 state:=public.owner_gmail_review(who);
 work:=public.owner_gmail_review(who||jsonb_build_object('op','enable','guard',state->>'guard'));
 update public.integration_sync_states set status='paused' where connection_id=f.g and stream_key='message';
 update public.integration_sync_states set status='idle' where connection_id=f.g and stream_key='message';
 if public.owner_gmail_review(work||'{"op":"check"}')->>'stopped' is distinct from 'true' then raise exception 'Stream pause ignored'; end if;
 state:=public.owner_gmail_review(who);
 work:=public.owner_gmail_review(who||jsonb_build_object('op','enable','guard',state->>'guard'));
 update public.integration_connections set runtime_mode='paused' where id=f.g;
 if public.owner_gmail_review(work||'{"op":"check"}')->>'stopped' is distinct from 'true' then raise exception 'Pause ignored'; end if;
 if exists(select 1 from public.action_jobs where client_id=f.c) or exists(select 1 from public.crm_contacts where client_id=f.c)
    or exists(select 1 from public.integration_sync_jobs where client_id=f.c)
    or exists(select 1 from public.agent_team_settings where client_id=f.c and (status<>'paused' or channel_authority->>'email'<>'observe'))
    then raise exception 'Unexpected side effects'; end if;
end $test$;
reset role;
rollback;
select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','gmail_review_acceptance','rolledBack',true,
 'remainingFixtures',(select count(*) from public.partners where slug='cj-acceptance-__RUN_ID__-discovery'),
 'checks',jsonb_build_array('server_only','session_scope','off','explicit_opt_in','source_checks','dedupe','lease','retry','freshness','decisions','replies','pause','no_actions'))::text as cj_report;
