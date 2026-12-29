-- Optional personal-assistant connect intent is private presentation data only.
-- No connection, permission, action, model or provider effect is introduced.
-- Legacy two-field rows remain valid. Read snapshots normalize the absent intent.
-- Retain exact latest-key/body replay, including omitted versus explicit intent.
alter table public.owner_personal_assistant_preferences
 add column request_has_connect_intent boolean not null default false;
alter table public.owner_personal_assistant_preferences
 drop constraint owner_personal_assistant_preferences_settings_check;
alter table public.owner_personal_assistant_preferences
 add constraint owner_personal_assistant_preferences_settings_check check((jsonb_typeof(settings)='object'
  and settings-array['answer','assistant','connectIntent']='{}'::jsonb and settings ?& array['answer','assistant']
  and jsonb_typeof(settings->'answer')='string' and jsonb_typeof(settings->'assistant') in('string','null')
  and ((settings->>'answer'='yes' and settings->>'assistant' in('muse','chatgpt_dot','grok','other'))
   or (settings->>'answer'='no' and (settings->'assistant'='null'::jsonb or settings->>'assistant'='workstation'))
   or (settings->>'answer' in('unanswered','skipped') and settings->'assistant'='null'::jsonb))
  and (not (settings ? 'connectIntent') or (jsonb_typeof(settings->'connectIntent')='string'
   and settings->>'connectIntent' in('unanswered','yes','not_now','skipped')
   and (settings->>'answer'='yes' or settings->>'connectIntent'='unanswered')))) is true);

create or replace function owner_onboarding.personal_assistant(p_client uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=owner_onboarding.workspace_actor(p_client); saved public.owner_personal_assistant_preferences;
begin
 select * into saved from public.owner_personal_assistant_preferences p where p.user_id=actor and p.client_id=p_client;
 return jsonb_build_object('preferences',jsonb_build_object('connectIntent','unanswered')||coalesce(saved.settings,'{"answer":"unanswered","assistant":null}'::jsonb)
  ||jsonb_build_object('revision',coalesce(saved.revision,0)),'available',true,'canEdit',true);
end $$;

create or replace function owner_onboarding.save_personal_assistant(p_client uuid,p_key uuid,p_revision bigint,p_settings jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=owner_onboarding.workspace_actor(p_client); saved public.owner_personal_assistant_preferences; partner uuid; next_settings jsonb; supplied_intent boolean;
begin
 if p_key is null or p_revision is null or p_revision<0 or p_revision>=9007199254740991
  or jsonb_typeof(p_settings) is distinct from 'object' then
  raise exception 'Review your personal assistant preference' using errcode='22023'; end if;
 if p_settings-array['answer','assistant','connectIntent']<>'{}'::jsonb or not p_settings ?& array['answer','assistant']
  or jsonb_typeof(p_settings->'answer') is distinct from 'string'
  or jsonb_typeof(p_settings->'assistant') not in('string','null') then
  raise exception 'Review your personal assistant preference' using errcode='22023'; end if;
 if ((p_settings->>'answer'='yes' and p_settings->>'assistant' in('muse','chatgpt_dot','grok','other'))
  or (p_settings->>'answer'='no' and (p_settings->'assistant'='null'::jsonb or p_settings->>'assistant'='workstation'))
  or (p_settings->>'answer' in('unanswered','skipped') and p_settings->'assistant'='null'::jsonb)) is distinct from true then
  raise exception 'Review your personal assistant preference' using errcode='22023'; end if;
 if p_settings ? 'connectIntent' and (jsonb_typeof(p_settings->'connectIntent') is distinct from 'string'
  or p_settings->>'connectIntent' not in('unanswered','yes','not_now','skipped')
  or (p_settings->>'answer'<>'yes' and p_settings->>'connectIntent'<>'unanswered')) then
  raise exception 'Review your personal assistant connection intent' using errcode='22023'; end if;
 supplied_intent:=p_settings ? 'connectIntent';
 -- Existing membership mutations take the same actor lock. Recheck the actual
 -- Auth session and scoped portal access after every potentially stale wait.
 perform 1 from auth.users where id=actor for update;
 perform 1 from auth.sessions where id=(auth.jwt()->>'session_id')::uuid and user_id=actor for update;
 perform owner_onboarding.workspace_actor(p_client);
 select c.partner_id into strict partner from public.client_businesses c where c.id=p_client for share;
 perform owner_onboarding.workspace_actor(p_client);
 select * into saved from public.owner_personal_assistant_preferences p where p.user_id=actor and p.client_id=p_client for update;
 -- Omitted legacy intent retains a choice only for the exact same answer and
 -- assistant. Changing either resets the navigation intent, never a connection.
 next_settings:=case when supplied_intent then p_settings else p_settings||jsonb_build_object('connectIntent',
  case when saved.settings->'answer'=p_settings->'answer' and saved.settings->'assistant'=p_settings->'assistant'
   then coalesce(saved.settings->'connectIntent','"unanswered"'::jsonb) else '"unanswered"'::jsonb end) end;
 if saved.request_key=p_key then
  if (jsonb_build_object('connectIntent','unanswered')||saved.settings) is distinct from next_settings
   or saved.request_has_connect_intent is distinct from supplied_intent or saved.request_revision is distinct from p_revision then
   raise exception 'This save key was already used for a different personal assistant choice' using errcode='PT409'; end if;
  return owner_onboarding.personal_assistant(p_client);
 end if;
 if coalesce(saved.revision,0)<>p_revision then
  raise exception 'Your personal assistant preference changed elsewhere. Reload it before saving' using errcode='PT409'; end if;
 insert into public.owner_personal_assistant_preferences(user_id,client_id,partner_id,revision,settings,request_key,request_revision,request_has_connect_intent)
 values(actor,p_client,partner,p_revision+1,next_settings,p_key,p_revision,supplied_intent)
 on conflict(user_id,client_id) do update set revision=excluded.revision,settings=excluded.settings,
  request_key=excluded.request_key,request_revision=excluded.request_revision,request_has_connect_intent=excluded.request_has_connect_intent,updated_at=now();
 return owner_onboarding.personal_assistant(p_client);
end $$;

-- One additional optional presentation step, with the original private scope,
-- receipt history, actor/session rechecks and profile/knowledge locks unchanged.
alter table public.owner_onboarding_progress drop constraint owner_onboarding_progress_step_check;
alter table public.owner_onboarding_progress add constraint owner_onboarding_progress_step_check
 check(step in('description','connections','assistant','assistant_choice','assistant_connect','review','permissions','done'));
alter table public.owner_onboarding_progress drop constraint owner_onboarding_progress_skipped_check;
alter table public.owner_onboarding_progress add constraint owner_onboarding_progress_skipped_check
 check(cardinality(skipped)<=7 and array_position(skipped,null) is null
  and (cardinality(skipped)=0 or array_ndims(skipped)=1)
  and skipped<@array['description','connections','assistant','assistant_choice','assistant_connect','review','permissions']);

create or replace function owner_onboarding.save_onboarding(p_client uuid,p_key uuid,p_revision bigint,p_command jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=owner_onboarding.workspace_actor(p_client); partner uuid;
 progress_row public.owner_onboarding_progress; profile_row public.business_workspace_profiles; knowledge_row public.client_knowledge_profiles;
 receipt public.business_owner_commands; envelope jsonb; result jsonb; receipt_id uuid:=extensions.gen_random_uuid();
 action_value text; next_step text; skipped_steps text[]; old_raw jsonb; new_raw jsonb; description_value text;
 profile_revision jsonb; next_revision bigint; finished_time timestamptz; cancelled integer:=0;
 -- ECMAScript String.trim whitespace, matching the request contract. Internal whitespace remains raw.
 trim_chars text:=U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
begin
 if not exists(select 1 from public.memberships m where m.user_id=actor and m.client_id=p_client
  and m.status='active' and m.role='client_owner') then
  raise exception 'Business owner access is required' using errcode='42501'; end if;
 if p_key is null or p_revision is null or p_revision<0 or p_revision>=9007199254740991
  or jsonb_typeof(p_command) is distinct from 'object' or jsonb_typeof(p_command->'action') is distinct from 'string' then
  raise exception 'Review the onboarding request' using errcode='22023'; end if;
 action_value:=p_command->>'action';
 if action_value='answer' then
  if p_command-array['action','field','value','expectedProfileRevision']<>'{}'::jsonb
   or not p_command ?& array['action','field','value','expectedProfileRevision']
   or p_command->>'field' is distinct from 'description'
   or jsonb_typeof(p_command->'expectedProfileRevision') is distinct from 'string'
   or (p_command->>'expectedProfileRevision')!~'^[a-f0-9]{32}$'
   or jsonb_typeof(p_command->'value') not in('string','null') then
   raise exception 'Review the business description' using errcode='22023'; end if;
  if jsonb_typeof(p_command->'value')='string' then
   description_value:=p_command->>'value';
   if length(description_value) not between 1 and 3000 or description_value is distinct from btrim(description_value,trim_chars)
    or btrim(description_value,trim_chars)='' or description_value ~ U&'[\0001-\0008\000B\000C\000E-\001F\007F]' then
    raise exception 'Review the business description' using errcode='22023'; end if;
  end if;
 elsif action_value in('navigate','skip') then
  if p_command-array['action','step']<>'{}'::jsonb or not p_command ?& array['action','step']
   or jsonb_typeof(p_command->'step') is distinct from 'string'
   or p_command->>'step' not in('description','connections','assistant','assistant_choice','assistant_connect','review','permissions','done')
   or (action_value='skip' and p_command->>'step'='done') then
   raise exception 'Review the onboarding step' using errcode='22023'; end if;
 else raise exception 'Unsupported onboarding request' using errcode='22023'; end if;

 -- NO KEY UPDATE serializes membership mutations without blocking another
 -- business command's actor foreign-key KEY SHARE check. The actor key is never changed.
 -- Membership mutations use the conflicting actor UPDATE lock. The actual session and owner
 -- access are rechecked after waiting; business locking serializes all shared
 -- context/authority commands before profile -> knowledge -> settings -> review/work locks.
 perform 1 from auth.users u where u.id=actor for no key update;
 perform 1 from auth.sessions s where s.id=(auth.jwt()->>'session_id')::uuid and s.user_id=actor for update;
 perform owner_onboarding.workspace_actor(p_client);
 if not exists(select 1 from public.memberships m where m.user_id=actor and m.client_id=p_client
  and m.status='active' and m.role='client_owner') then raise exception 'Business owner access is required' using errcode='42501'; end if;
 select c.partner_id into strict partner from public.client_businesses c where c.id=p_client for update;
 perform owner_onboarding.workspace_actor(p_client);
 if not exists(select 1 from public.memberships m where m.user_id=actor and m.client_id=p_client
  and m.partner_id=partner and m.status='active' and m.role='client_owner') then raise exception 'Business owner access is required' using errcode='42501'; end if;

 envelope:=jsonb_build_object('action','owner_onboarding','revision',p_revision,'command',p_command);
 select * into receipt from public.business_owner_commands r where r.partner_id=partner and r.client_id=p_client and r.request_key=p_key;
 if found then
  if receipt.actor_id is distinct from actor or receipt.command is distinct from envelope then
   raise exception 'This onboarding key was already used for a different request' using errcode='PT409'; end if;
  return jsonb_build_object('snapshot',owner_onboarding.onboarding_snapshot(p_client),'result',receipt.result||jsonb_build_object('replayed',true));
 end if;
 select * into profile_row from public.business_workspace_profiles p where p.partner_id=partner and p.client_id=p_client for update;
 select * into knowledge_row from public.client_knowledge_profiles k where k.partner_id=partner and k.client_id=p_client for update;
 select * into progress_row from public.owner_onboarding_progress p where p.user_id=actor and p.client_id=p_client for update;
 if coalesce(progress_row.revision,0)<>p_revision then
  raise exception 'Onboarding changed elsewhere. Reload before saving' using errcode='PT409'; end if;
 profile_revision:=owner_onboarding.onboarding_snapshot(p_client)->'profileRevision';
 if action_value='answer' then
  if profile_revision is distinct from p_command->'expectedProfileRevision' then
   raise exception 'Business facts changed elsewhere. Reload before saving' using errcode='PT409'; end if;
  old_raw:=coalesce(profile_row.profile,'{}'::jsonb);
  new_raw:=case when p_command->'value'='null'::jsonb then old_raw-'description' else jsonb_set(old_raw,array['description'],p_command->'value',true) end;
  -- The agent loader reads business_description. A raw-profile no-op is not a
  -- true no-op if that existing knowledge copy differs. Only this one column
  -- is synchronized; all other knowledge facts and raw profile keys survive.
  if new_raw is distinct from old_raw or knowledge_row.business_description is distinct from description_value then
   -- Existing knowledge writers lock their row before the invalidation trigger
   -- locks settings. Keep the same order; do not take settings first.
   if knowledge_row.id is null and description_value is not null then
    insert into public.client_knowledge_profiles(partner_id,client_id,business_description)
    values(partner,p_client,description_value) returning * into knowledge_row;
   elsif knowledge_row.id is not null and knowledge_row.business_description is distinct from description_value then
    update public.client_knowledge_profiles k set business_description=description_value
    where k.partner_id=partner and k.client_id=p_client returning * into knowledge_row;
   end if;
   insert into public.agent_team_settings(partner_id,client_id,status,channel_authority)
   values(partner,p_client,'paused','{"website":"off","email":"off","sms":"off","instagram":"off","calendar":"off"}') on conflict(client_id) do nothing;
   perform 1 from public.agent_team_settings s where s.partner_id=partner and s.client_id=p_client for update;
   if profile_row.client_id is null then
    insert into public.business_workspace_profiles(partner_id,client_id,profile,updated_at) values(partner,p_client,new_raw,clock_timestamp()) returning * into profile_row;
    -- The existing profile invalidation trigger covers UPDATE only. Knowledge
    -- INSERT may have run before a missing settings row was initialized.
    update public.agent_team_settings s set authority_revision=s.authority_revision+1 where s.partner_id=partner and s.client_id=p_client;
    delete from public.business_context_reviews r where r.partner_id=partner and r.client_id=p_client;
   else
    update public.business_workspace_profiles p set profile=new_raw,updated_at=greatest(clock_timestamp(),p.updated_at+interval '1 microsecond')
    where p.partner_id=partner and p.client_id=p_client returning * into profile_row;
   end if;
   profile_revision:=owner_onboarding.onboarding_snapshot(p_client)->'profileRevision';
   cancelled:=public.cancel_business_unsent(partner,p_client,null);
  end if;
 end if;

 skipped_steps:=coalesce(progress_row.skipped,'{}'::text[]);
 if action_value='navigate' then next_step:=p_command->>'step';
 elsif action_value='answer' then next_step:='connections'; skipped_steps:=array_remove(skipped_steps,'description');
 else
  if not (p_command->>'step'=any(skipped_steps)) then skipped_steps:=array_append(skipped_steps,p_command->>'step'); end if;
  next_step:=case p_command->>'step' when 'description' then 'connections' when 'connections' then 'assistant'
   when 'assistant' then 'review' when 'assistant_choice' then 'review' when 'assistant_connect' then 'review' when 'review' then 'permissions' when 'permissions' then 'done' end;
 end if;
 next_revision:=p_revision+1;
 finished_time:=case when next_step='done' then coalesce(progress_row.finished_at,clock_timestamp()) else null end;
 insert into public.owner_onboarding_progress(user_id,client_id,partner_id,revision,step,skipped,finished,finished_at)
 values(actor,p_client,partner,next_revision,next_step,skipped_steps,next_step='done',finished_time)
 on conflict(user_id,client_id) do update set revision=excluded.revision,step=excluded.step,skipped=excluded.skipped,
  finished=excluded.finished,finished_at=excluded.finished_at,updated_at=now();
 result:=jsonb_build_object('id',receipt_id,'key',p_key,'revision',next_revision,'profileRevision',profile_revision,'replayed',false,'cancelledWork',cancelled);
 insert into public.business_owner_commands(id,partner_id,client_id,actor_id,request_key,command,result)
 values(receipt_id,partner,p_client,actor,p_key,envelope,result);
 return jsonb_build_object('snapshot',owner_onboarding.onboarding_snapshot(p_client),'result',result);
end $$;

insert into public.platform_schema_state(singleton,current_migration,applied_at)
values(true,'20261203020539_personal_assistant_connect_intent',now())
on conflict(singleton) do update set current_migration=excluded.current_migration,applied_at=excluded.applied_at;
