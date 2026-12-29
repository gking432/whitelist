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

insert into public.partner_packages(id,partner_id,name) select gen_random_uuid(),p,'Synthetic Inbox review acceptance' from discovery_fixture;
update public.client_businesses b set package_id=k.id from public.partner_packages k,discovery_fixture where b.id=c and k.partner_id=p;
insert into public.client_beta_acceptances(client_id,partner_id,package_id,accepted_by,provider_test_notes,fallback_contact)
 select c,p,k.id,u,'Isolated synthetic Inbox permission and delivery simulation only','synthetic@synthetic.invalid'
 from discovery_fixture join public.partner_packages k on k.partner_id=p;
insert into auth.sessions(id,user_id,created_at,updated_at,not_after)
 select g,u,now(),now(),now()+interval '1 hour' from discovery_fixture;
insert into public.agent_team_settings(partner_id,client_id,status,conversations_enabled,channel_authority)
 select p,c,'paused',false,'{"instagram":"off"}' from discovery_fixture;

set local role service_role;
select public.apply_business_context_command(p,c,u,jsonb_build_object('action','review_context','key',gen_random_uuid(),
 'expectedContextRevision',b.updated_at::text)) from discovery_fixture join public.business_workspace_profiles b on b.client_id=c;

do $inboxes$
declare f discovery_fixture; who jsonb; snap jsonb; src jsonb; a jsonb; info jsonb; work jsonb; cmd jsonb; item jsonb;
 reserved jsonb; claim jsonb; incoming jsonb; alternate jsonb; cents int; m date:=date_trunc('month',now() at time zone 'UTC')::date;
begin
 select * into f from discovery_fixture;
 if has_function_privilege('authenticated','public.meta_inbox_command(jsonb)','execute')
  or has_function_privilege('anon','public.meta_inbox_command(jsonb)','execute')
  or has_table_privilege('authenticated','public.meta_inbox_choices','select')
  or has_table_privilege('anon','public.meta_inbox_attempts','select') then raise exception 'Exposed inbox'; end if;
 incoming:=jsonb_build_object('id','in1','peer','21','incoming',true,'direct',true,'thread','t1','at',now()-interval '5 minutes');
 src:=jsonb_build_object('op','bind','kind','facebook_messenger','external','46/46','label','Page',
  'encrypted','test-encrypted','limited',false,'events',jsonb_build_array(incoming));
 perform public.customer_channels(f.p,f.c,f.u,f.s,src);
 snap:=public.customer_channels(f.p,f.c,f.u,f.s,'{"op":"read"}');
 a:=snap#>'{accounts,0}';
 who:=jsonb_build_object('partner',f.p,'client',f.c,'actor',f.u,'session',f.s,'account',a->>'id','op','inspect');
 info:=public.meta_inbox_command(who);
 if info->>'readable'<>'false' or info->>'mode'<>'off' then raise exception 'Silent activation'; end if;
 begin
  perform public.meta_inbox_command(who||jsonb_build_object('op','configure','guard',info->>'guard','mode','observe'));
  raise exception 'Paused team opted in';
 exception when insufficient_privilege then null; end;
 update public.agent_team_settings set status='active',conversations_enabled=true where client_id=f.c;
 info:=public.meta_inbox_command(who);
 if info->>'sending' is distinct from 'true' or info->'items'<>'[]' or exists(select 1 from public.business_agent_activation where client_id=f.c)
   then raise exception 'Messenger-only setup failed'; end if;
 perform public.customer_channels(f.p,f.c,f.u,f.s,jsonb_build_object('op','link','key',gen_random_uuid(),'version',snap->>'version',
   'name','Customer','decision','test-review','peer','21','account',a->>'id','revision',a->>'revision','excerpts','{"in1":"encrypted"}'::jsonb));
 info:=public.meta_inbox_command(who);
 work:=public.meta_inbox_command(who||jsonb_build_object('op','configure','guard',info->>'guard','mode','require_approval'));
 if public.meta_inbox_command(work||'{"op":"claim"}')->>'busy' is distinct from 'true' then raise exception 'Duplicate worker'; end if;
 info:=public.meta_inbox_command(work||'{"op":"inspect"}');
 item:=info#>'{items,0}';
 if item->>'customer' is distinct from 'Customer' then raise exception 'Missing confirmed sender'; end if;
 cmd:=jsonb_build_object('guard',info->>'guard','source',item->>'key','proof',repeat('a',64));
 select coalesce((select reserved_cents from public.gmail_reply_budget where month_utc=m),0) into cents;
 reserved:=public.meta_inbox_command(work||cmd||'{"op":"reserve"}');
 if reserved->>'id' is null or public.meta_inbox_command(work||cmd||'{"op":"reserve"}')->>'duplicate' is distinct from 'true'
   or (select reserved_cents from public.gmail_reply_budget where month_utc=m)<>cents+1 then raise exception 'Shared allowance'; end if;
 perform public.meta_inbox_command(work||cmd||reserved||'{"op":"complete","sealed":"encrypted-reply","quota":false}');
 perform public.meta_inbox_command(work||jsonb_build_object('op','finish','next',gen_random_uuid(),'issue',false,'queued',false));
 if public.meta_inbox_command(work||'{"op":"claim"}')->>'stopped' is distinct from 'true' then raise exception 'Reused ticket'; end if;
 alternate:=public.meta_inbox_command(who||jsonb_build_object('session',f.g));
 if alternate->>'mine'<>'false' or alternate#>>'{items,0,draft}' is not null or alternate->>'guard'=cmd->>'guard'
   then raise exception 'Draft crossed login'; end if;
 cmd:=cmd||reserved||jsonb_build_object('op','approve','digest',repeat('b',64),'sealed','encrypted-final');
 begin
  perform public.meta_inbox_command(who||cmd||jsonb_build_object('session',f.g));
  raise exception 'Previous login guard worked';
 exception when sqlstate 'PT409' then null; end;
 begin
  perform public.meta_inbox_command(who||cmd||jsonb_build_object('session',f.g,'guard',alternate->>'guard'));
  raise exception 'New login reused consent';
 exception when insufficient_privilege then null; end;
 begin
  perform public.meta_inbox_command(who||cmd||jsonb_build_object('actor',gen_random_uuid()));
  raise exception 'Foreign owner';
 exception when insufficient_privilege then null; end;
 begin
  perform public.meta_inbox_command(who||cmd||jsonb_build_object('proof',repeat('c',64)));
  raise exception 'Edited source';
 exception when sqlstate 'PT409' then null; end;
 begin
  update public.crm_contacts set tags=array['do not contact'] where client_id=f.c;
  perform public.meta_inbox_command(who||cmd);
  raise exception 'Opt-out bypass';
 exception when sqlstate 'PT409' then null; end;
 begin
  perform public.meta_inbox_command(who||cmd||'{"op":"stop"}');
  perform public.meta_inbox_command(who||cmd);
  raise exception 'Approval after stop';
 exception when sqlstate 'PT409' then null; end;
 claim:=public.meta_inbox_command(who||cmd);
 if claim->>'claim' is null or public.meta_inbox_command(who)#>>'{receipts,0,status}' is distinct from 'uncertain' then raise exception 'Missing uncertainty'; end if;
 begin
  perform public.meta_inbox_command(who||cmd);
  raise exception 'Double approval';
 exception when sqlstate 'PT409' then null; end;
 perform public.meta_inbox_command(claim||'{"op":"receipt","result":"sent","provider":"mid.32"}');
 if public.meta_inbox_command(who)#>>'{receipts,0,status}' is distinct from 'sent' then raise exception 'Missing receipt'; end if;
 update public.agent_team_settings set status='paused' where client_id=f.c;
 if public.meta_inbox_command(who)->>'mode'<>'off' then raise exception 'Pause failed'; end if;
 update public.agent_team_settings set status='active' where client_id=f.c;
 perform public.customer_channels(f.p,f.c,f.u,f.s,src||'{"kind":"instagram_messaging","external":"46/89"}');
 select id into f.g from public.customer_channel_accounts where client_id=f.c and kind='instagram_messaging';
 who:=who||jsonb_build_object('account',f.g);
 if public.meta_inbox_command(who)->>'readable' is distinct from 'false' then raise exception 'Instagram off bypass'; end if;
 perform public.apply_business_context_command(f.p,f.c,f.u,jsonb_build_object('action','set_authority','key',gen_random_uuid(),
   'channel','instagram','mode','draft','expectedRevision',t.authority_revision)) from public.agent_team_settings t where client_id=f.c;
 info:=public.meta_inbox_command(who);
 if info->>'drafting' is distinct from 'true' or info->>'sending' is distinct from 'false' then raise exception 'Wrong Instagram draft authority'; end if;
 begin
   perform public.meta_inbox_command(who||jsonb_build_object('op','configure','guard',info->>'guard','mode','require_approval'));
   raise exception 'Draft upgraded without authorization';
 exception when insufficient_privilege then null; end;
 perform public.apply_business_context_command(f.p,f.c,f.u,jsonb_build_object('action','set_authority','key',gen_random_uuid(),
   'channel','instagram','mode','require_approval','expectedRevision',t.authority_revision)) from public.agent_team_settings t where client_id=f.c;
 info:=public.meta_inbox_command(who);
 if info->>'sending' is distinct from 'true' or info->>'mode'<>'off' then raise exception 'Instagram explicit opt-in'; end if;
 work:=public.meta_inbox_command(who||jsonb_build_object('op','configure','guard',info->>'guard','mode','require_approval'));
 perform public.customer_channels(f.p,f.c,f.u,f.s,jsonb_build_object('op','remove','account',f.g,'revision',info->>'revision'));
 if public.meta_inbox_command(work||'{"op":"inspect"}')->>'stopped' is distinct from 'true' then raise exception 'Disconnected worker'; end if;
end $inboxes$;
reset role;
rollback;
select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','meta_inbox_acceptance','rolledBack',true,
 'remainingFixtures',(select count(*) from public.partners where slug='cj-acceptance-__RUN_ID__-discovery'),
 'checks',jsonb_build_array('owner_only','session_guard','messenger_only','explicit_link','no_duplicate_worker','shared_budget','opt_out','stop','claim_once','receipt','pause','instagram_authority','disconnect'))::text as cj_report;
