import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const migration = readFileSync(new URL("../supabase/migrations/20261203020539_personal_assistant_connect_intent.sql", import.meta.url), "utf8");
const prior = readFileSync(new URL("../supabase/migrations/20261121212831_owner_onboarding_progress.sql", import.meta.url), "utf8");
const acceptance = readFileSync(new URL("../scripts/sql/personal-assistant-acceptance.sql", import.meta.url), "utf8");

test("connect intent preserves existing RPC ACLs, private scope and genuine backend errors", () => {
  const functions = [...migration.matchAll(/create or replace function ([\w.]+)\(/g)].map((match) => match[1]);
  assert.deepEqual(functions, ["owner_onboarding.personal_assistant", "owner_onboarding.save_personal_assistant", "owner_onboarding.save_onboarding"]);
  assert.equal((migration.match(/security definer set search_path=''/g) ?? []).length, 3);
  assert.equal((migration.match(/actor uuid:=owner_onboarding.workspace_actor\(p_client\)/g) ?? []).length, 3);
  assert.doesNotMatch(migration, /\b(?:grant|revoke|create\s+table|disable\s+row\s+level\s+security)\b/i);
  assert.doesNotMatch(migration, /exception\s+when|errcode\s*=\s*'(?:40001|40P01)'/i);
  assert.match(migration, /request_has_connect_intent boolean not null default false/);
  assert.match(migration, /saved\.request_has_connect_intent is distinct from supplied_intent/);
});

test("onboarding replacement changes only allowed presentation steps and retains all original security and fact-writing logic", () => {
  const extract = (source: string) => source.match(/create (?:or replace )?function owner_onboarding\.save_onboarding\([\s\S]+?end \$\$;/)?.[0];
  let expected = extract(prior);
  assert.ok(expected);
  expected = expected.replace("create function", "create or replace function")
    .replace("'description','connections','assistant','assistant_choice','review','permissions','done'", "'description','connections','assistant','assistant_choice','assistant_connect','review','permissions','done'")
    .replace("when 'assistant_choice' then 'review' when 'review'", "when 'assistant_choice' then 'review' when 'assistant_connect' then 'review' when 'review'");
  assert.equal(extract(migration), expected);
});

test("isolated SQL retains prior acceptance plus actual legacy, intent and progress assertions", () => {
  const checks = acceptance.match(/'checks',jsonb_build_array\((.*?)\),\n 'catalog'/s)?.[1];
  assert.ok(checks);
  assert.equal([...checks.matchAll(/'[^']+'/g)].length, 12);
  assert.match(acceptance, /do \$legacy_read\$/);
  assert.match(acceptance, /do \$legacy_not_rewritten\$/);
  assert.match(acceptance, /do \$intent\$/);
  assert.match(acceptance, /do \$progress\$/);
  assert.match(acceptance, /exception when sqlstate 'PT409'/);
  assert.match(acceptance, /delete from auth\.sessions/);
  assert.match(acceptance, /jsonb_array_length\(snapshot->'snapshot'->'progress'->'skipped'\) is distinct from 7/);
  assert.doesNotMatch(acceptance, /disable\s+trigger|disable\s+row\s+level\s+security|exception when others/i);
  assert.match(acceptance, /rollback;\nselect '__CUSTOMER_JOURNEY_REPORT__'/);
});
