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
-- The same mailbox is now explicitly selected with verified send authority.
reset role;
insert into public.partner_packages(id,partner_id,name) select gen_random_uuid(),p,'Synthetic Gmail review acceptance' from discovery_fixture;
update public.client_businesses b set package_id=k.id from public.partner_packages k,discovery_fixture where b.id=c and k.partner_id=p;
insert into public.client_beta_acceptances(client_id,partner_id,package_id,accepted_by,provider_test_notes,fallback_contact)
 select c,p,k.id,u,'Isolated synthetic Gmail permission and delivery simulation only','synthetic@synthetic.invalid'
 from discovery_fixture join public.partner_packages k on k.partner_id=p;
set local role service_role;
update public.integration_connections set runtime_mode='dry_run',config=config||jsonb_build_object(
 'google_action_permissions','{"email_send":true}'::jsonb,
 'google_verified_scopes','["https://www.googleapis.com/auth/gmail.send","https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/calendar.events.readonly"]'::jsonb)
 where id=(select g from discovery_fixture);
select public.apply_business_activation(p,c,0,jsonb_build_object('status','active','inquiries',true,'bookings',false,
 'website',false,'email',true,'instagram',false,'sms',false,'workspace_provider','google_workspace','workspace_connection_id',g,
 'booking_start_hour',8,'booking_end_hour',17,'booking_minutes',30,'booking_weekdays','[1,2,3,4,5]'::jsonb,'timezone','UTC'),null)
 from discovery_fixture;
select public.record_selected_workspace_check(p,c,a.revision,g,i.updated_at,k.updated_at,i.external_account_id,true,false)
 from discovery_fixture join public.business_agent_activation a on a.client_id=c
 join public.integration_connections i on i.id=g join public.integration_secrets k on k.connection_id=g;
select public.apply_business_context_command(p,c,u,jsonb_build_object('action','review_context','key',gen_random_uuid(),
 'expectedContextRevision',b.updated_at::text)) from discovery_fixture join public.business_workspace_profiles b on b.client_id=c;
select public.apply_business_context_command(p,c,u,jsonb_build_object('action','set_authority','key',gen_random_uuid(),
 'channel','email','mode','require_approval','expectedRevision',t.authority_revision))
 from discovery_fixture join public.agent_team_settings t on t.client_id=c;
do $replies$
declare f discovery_fixture; who jsonb; state jsonb; work jsonb; cmd jsonb; msg jsonb; item jsonb; claim jsonb;
begin
 select * into f from discovery_fixture;
 if has_function_privilege('authenticated','public.gmail_reply_command(jsonb)','execute')
   or has_function_privilege('anon','public.gmail_reply_command(jsonb)','execute')
   or has_table_privilege('authenticated','public.gmail_reply_attempts','select')
   or has_table_privilege('anon','public.gmail_reply_budget','update') then raise exception 'Browser reply permissions'; end if;
 perform public.persist_owner_import_record(f.p,f.c,f.g,'message','bc23','bb01',
  '{"provider":"gmail","sender":"guest@synthetic.invalid","subject":"Could you give me a quote?","inbound":true,"automated":false,"labels":["INBOX"]}',
  '{"id":"bc23","threadId":"bb01","payload":{"headers":[{"name":"From","value":"guest@synthetic.invalid"},{"name":"To","value":"account@synthetic.invalid"}]}}',
  now()-interval '1 hour',now());
 who:=jsonb_build_object('partner',f.p,'client',f.c,'actor',f.u,'session',f.s,'connection',f.g,'op','snapshot');
 state:=public.owner_gmail_review(who);
 if state#>>'{reply,live}' is distinct from 'true' or state->>'active' is distinct from 'false' then raise exception 'Wrong activation state'; end if;
 work:=public.owner_gmail_review(who||jsonb_build_object('op','enable','guard',state->>'guard'));
 state:=public.owner_gmail_review(who);
 cmd:=jsonb_build_object('op','start_replies','guard',state->>'guard');
 begin perform public.gmail_reply_command(work||cmd); raise exception 'Worker opted in'; exception when insufficient_privilege then null; end;
 begin perform public.gmail_reply_command(who||cmd||jsonb_build_object('session',gen_random_uuid())); raise exception 'Wrong SID'; exception when insufficient_privilege then null; end;
 perform public.gmail_reply_command(who||cmd);
 state:=public.owner_gmail_review(who);
 msg:=state#>'{snapshot,messages,0}';
 perform public.owner_gmail_review(work||jsonb_build_object('op','publish','version',state->>'version',
   'matches',jsonb_build_array(jsonb_build_object('id',msg->>'id','reason','pricing'))));
 cmd:=jsonb_build_object('op','reserve','guard',state->>'guard','source',msg->>'id','version',state->>'version',
  'recipient','guest@synthetic.invalid','mailbox','account@synthetic.invalid','proof',repeat('a',64));
 begin perform public.gmail_reply_command(work||cmd||'{"recipient":"other@synthetic.invalid"}');
  raise exception 'Recipient changed'; exception when sqlstate 'PT409' then null; end;
 insert into public.gmail_reply_budget values(date_trunc('month',now() at time zone 'UTC')::date,false,1000);
 begin perform public.gmail_reply_command(work||cmd); raise exception 'Exceeded monthly allowance'; exception when sqlstate 'PT409' then null; end;
 update public.gmail_reply_budget set reserved_cents=998 where month_utc=date_trunc('month',now() at time zone 'UTC')::date;
 item:=public.gmail_reply_command(work||cmd);
 if item->>'id' is null or public.gmail_reply_command(work||cmd)->>'duplicate' is distinct from 'true'
    or (select reserved_cents from public.gmail_reply_budget)<>999 then raise exception 'Not deduplicated'; end if;
 cmd:=cmd||item;
 perform public.gmail_reply_command(work||cmd||'{"op":"complete","quota":true}');
 if public.gmail_reply_command(who||cmd||'{"op":"info"}')->>'quota' is distinct from 'true' then raise exception 'Missing billing pause'; end if;
 update public.gmail_reply_attempts set reserved_at=now()-interval '31 seconds' where id=(item->>'id')::uuid;
 if public.gmail_reply_command(who||cmd||'{"retry":true}')->>'id' is distinct from item->>'id' then raise exception 'Quota retry failed'; end if;
 perform public.gmail_reply_command(who||cmd||'{"op":"complete","sealed":"synthetic"}');
 if (select reserved_cents from public.gmail_reply_budget)<>1000 then raise exception 'Retry not charged'; end if;
 cmd:=cmd||jsonb_build_object('op','approve_send','digest',repeat('b',64),'sealed','synthetic-approved');
 begin perform public.gmail_reply_command(work||cmd); raise exception 'Worker sent'; exception when insufficient_privilege then null; end;
 update public.integration_connections set config=config||'{"activation_mail_verified":false}' where id=f.g;
 begin perform public.gmail_reply_command(who||cmd); raise exception 'Unverified send'; exception when insufficient_privilege then null; end;
 update public.integration_connections set config=config||'{"activation_mail_verified":true}' where id=f.g;
 claim:=public.gmail_reply_command(who||cmd);
 if claim->>'claim' is null or (select status from public.gmail_reply_attempts where id=(item->>'id')::uuid)<>'uncertain'
   then raise exception 'Claim did not fence delivery'; end if;
 begin perform public.gmail_reply_command(who||cmd); raise exception 'Replayed uncertain approval'; exception when sqlstate 'PT409' then null; end;
 perform public.gmail_reply_command(claim||'{"op":"receipt","result":"sent","gmailId":"cc01"}');
 begin perform public.gmail_reply_command(claim||'{"op":"receipt","result":"sent","gmailId":"cc02"}'); raise exception 'Receipt overwritten'; exception when insufficient_privilege then null; end;
 update public.agent_team_settings set status='paused' where client_id=f.c;
 if exists(select 1 from public.gmail_review_accounts where client_id=f.c and ai_opted_at is not null)
    or exists(select 1 from public.action_jobs where client_id=f.c) or exists(select 1 from public.inbound_event_jobs where client_id=f.c)
    or exists(select 1 from public.crm_contacts where client_id=f.c) then raise exception 'Unexpected side effects'; end if;
end $replies$;
reset role;
rollback;
select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','gmail_review_acceptance','rolledBack',true,
 'remainingFixtures',(select count(*) from public.partners where slug='cj-acceptance-__RUN_ID__-discovery'),
 'checks',jsonb_build_array('server_only','session_scope','off','explicit_opt_in','source_checks','dedupe','lease','retry','freshness','decisions','replies','pause','no_actions','live_mailbox','reply_consent','budget','quota_retry','single_claim','receipts'))::text as cj_report;
