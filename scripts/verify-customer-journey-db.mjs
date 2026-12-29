#!/usr/bin/env node
// No dotenv, linked-project default, container runtime, or dependency install.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runOwnerOnboardingConcurrency } from "./owner-onboarding-concurrency.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const EXPECTED_MIGRATION = "20261229134355";
export const CONFIRMATION = "customer-journey-disposable";
export const COVERAGE = [
  "rollback: reviewed context and enforceable authority",
  "rollback: canonical intake import, adoption replay, changed payload/actor/key, stale source and tenant scope",
  "rollback: actual anon/authenticated RPC denial and cross-business RLS",
  "rollback: one approved booking/outbox, immutable resolution, internal booking replay and overlap rollback",
  "rollback: source-bound replacement offer, approved internal cancellation/time change, exact receipt recovery and review dedupe",
  "rollback: received customer body/status immutability while scoped identity linking remains possible",
  "rollback: selected Google grants, preserved stops, exact activation, paused inbound collection and uncertain-source reconciliation",
  "rollback: source-backed invoice review, verified recipient, paid-invoice suppression and duplicate receipt protection",
  "rollback: customer-owned HubSpot OAuth, portal/grant/refresh CAS, source-owned CRM approval and uncertain POST suppression",
  "rollback: first-owner authenticated session, configured operator, isolated workspace, no implicit launch and replay/revocation gates",
  "rollback: foundation conflict catalog/ACLs, exact context receipts, genuine native website authority decisions and rejected stale effects",
  "rollback: four service-only OAuth boundary catalogs, deterministic logical conflicts, preserved replay/validation and zero unauthorized effects",
  "rollback: private owner onboarding progress, raw known/unknown facts, atomic legacy/wizard combined CAS, exact receipts, session revocation and preserved authority",
  "concurrency (opt-in): two-session approval resolution, outbox claim, leased assignment claim, adoption dedupe, HubSpot callback consume, refresh lease, two first-owner creation races, owner workspace preference CAS, personal-assistant preference CAS and Google OAuth snapshot contention (synthetic session claims; browser CAS remains separate)",
];
export class Blocked extends Error {}

export function parseOptions(args) {
  const allowed = new Set(["--plan", "--preflight", "--apply-migrations", "--concurrency"]);
  if (args.some((arg) => !allowed.has(arg)) || new Set(args).size !== args.length) throw new Blocked("Use only --plan, --preflight, --apply-migrations, or --concurrency.");
  if ((args.includes("--plan") && args.length > 1) || (args.includes("--preflight") && args.length > 1)) throw new Blocked("--plan and --preflight are standalone read-only modes.");
  return { plan: args.includes("--plan"), preflight: args.includes("--preflight"), apply: args.includes("--apply-migrations"), concurrency: args.includes("--concurrency") };
}
function identity(url) {
  return `${url.hostname.toLowerCase()}:${url.port || "5432"}/${decodeURIComponent(url.pathname.slice(1))}`;
}
export function validateTarget(env) {
  if (!env.ISOLATED_DATABASE_URL) throw new Blocked("ISOLATED_DATABASE_URL is missing. No database connection was attempted.");
  if (env.ISOLATED_DATABASE_CONFIRMATION !== CONFIRMATION) throw new Blocked(`ISOLATED_DATABASE_CONFIRMATION must equal ${CONFIRMATION}.`);
  let url;
  try { url = new URL(env.ISOLATED_DATABASE_URL); } catch { throw new Blocked("The isolated database URL is invalid."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || !url.username || url.hash) throw new Blocked("Use an explicit PostgreSQL URL with a host, user and test database.");
  let database;
  try { database = decodeURIComponent(url.pathname.slice(1)); } catch { throw new Blocked("The isolated database name is invalid."); }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*_(test|acceptance)$/.test(database) || /^(postgres|template[01])$/i.test(database)) throw new Blocked("The isolated database name must end in _test or _acceptance; system and runtime databases are forbidden.");
  for (const [key, value] of url.searchParams) {
    if ((key !== "sslmode" && key !== "connect_timeout") ||
      (key === "sslmode" && !["disable", "allow", "prefer", "require", "verify-ca", "verify-full"].includes(value)) ||
      (key === "connect_timeout" && !/^\d{1,2}$/.test(value))) throw new Blocked("Only sslmode and connect_timeout connection options are allowed; database/host/role overrides are forbidden.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname.toLowerCase());
  if (!local && env.ISOLATED_DATABASE_ALLOW_REMOTE !== "true") throw new Blocked("Remote test databases also require ISOLATED_DATABASE_ALLOW_REMOTE=true.");
  for (const name of ["DATABASE_URL", "DIRECT_URL", "POSTGRES_URL", "SUPABASE_DB_URL"]) {
    if (!env[name]) continue;
    try { if (identity(new URL(env[name])) === identity(url)) throw new Blocked("The isolated target matches a configured runtime database; refusing it."); }
    catch (error) { if (error instanceof Blocked) throw error; }
  }
  return { url: url.href, database, remote: !local };
}
export function redact(value, targetUrl = "") {
  let output = String(value);
  const secrets = [];
  if (targetUrl) {
    secrets.push(targetUrl);
    try {
      const url = new URL(targetUrl);
      for (const item of [url.password, decodeURIComponent(url.password), url.username, decodeURIComponent(url.username)]) if (item) secrets.push(item);
    } catch { /* Never print the supplied URL when parsing fails. */ }
  }
  for (const secret of secrets.sort((a, b) => b.length - a.length)) output = output.split(secret).join("[redacted]");
  return output.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "[redacted database URL]").replace(/\b(password|PGPASSWORD)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]");
}
export function parseCliRows(text) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error("The CLI did not return a complete JSON result; no database proof was accepted."); }
  const rows = (item) => {
    if (Array.isArray(item)) return item.flatMap((row) => row && typeof row === "object" && ("rows" in row || "result" in row) ? rows(row) : [row]);
    if (item && typeof item === "object") {
      if (item.error || item.errors) throw new Error("The CLI returned an error envelope; no database proof was accepted.");
      for (const key of ["rows", "result", "results", "data"]) if (item[key] !== undefined) return rows(item[key]);
    }
    throw new Error("The CLI JSON has no supported result rows; no database proof was accepted.");
  };
  const result = rows(value);
  if (result.some((row) => !row || typeof row !== "object" || Array.isArray(row) || row.error || row.errors)) throw new Error("The CLI returned malformed result rows or a database error.");
  return result;
}
export const REPORT_PREFIX = "__CUSTOMER_JOURNEY_REPORT__";
export function parsePsqlRows(output) {
  const rows = [];
  for (const line of String(output).split(/\r?\n/)) {
    if (!line.startsWith(REPORT_PREFIX)) continue;
    let report;
    try { report = JSON.parse(line.slice(REPORT_PREFIX.length)); } catch { throw new Error("psql returned a malformed tagged report; no database proof was accepted."); }
    if (!report || typeof report !== "object" || Array.isArray(report) || typeof report.kind !== "string" || report.error || report.errors)
      throw new Error("psql returned an invalid tagged report; no database proof was accepted.");
    rows.push({ cj_report: report });
  }
  if (!rows.length) throw new Error("psql returned no tagged report; no database proof was accepted.");
  return rows;
}
export function parsePsqlExecution({ code, signal, exceeded, stdout, stderr }, targetUrl) {
  if (code !== 0 || exceeded) throw new Error(redact(`Database script failed${signal ? ` (${signal})` : ""}: ${String(stderr).slice(-6000) || "No SQL proof returned."}`, targetUrl));
  return JSON.stringify(parsePsqlRows(stdout));
}
export function readReport(output, kind) {
  const reports = parseCliRows(output).flatMap((row) => {
    if (!row.cj_report) return [];
    try { return [typeof row.cj_report === "string" ? JSON.parse(row.cj_report) : row.cj_report]; } catch { throw new Error("The database report is invalid JSON."); }
  }).filter((report) => report?.kind === kind);
  if (reports.length !== 1) throw new Error("The expected database report is missing or duplicated; no proof was accepted.");
  return reports[0];
}
export function migrationVersion(marker) { return typeof marker === "string" ? /^(\d{14})(?:_|$)/.exec(marker)?.[1] ?? null : null; }
export function migrationPlan(files, report) {
  const eligible = files.filter((file) => /^\d{14}_[a-z0-9_]+\.sql$/.test(file) && file.slice(0, 14) >= "20261117030202" && file.slice(0, 14) <= EXPECTED_MIGRATION).sort();
  const versions = new Set(report.appliedVersions);
  const marker = migrationVersion(report.migration);
  if (!marker || marker > EXPECTED_MIGRATION) throw new Blocked("The schema marker is missing, unrecognized, or newer than this verifier.");
  if (eligible.some((file) => file.slice(0, 14) <= marker && !versions.has(file.slice(0, 14)))) throw new Blocked("The schema marker and migration ledger disagree; repair the dedicated test target separately.");
  return eligible.filter((file) => !versions.has(file.slice(0, 14)));
}
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
const isolationAssertion = (database) => `
do $cj_isolation$ begin
 if current_database()<>${literal(database)} then raise exception 'Isolated database identity changed'; end if;
 if not exists(select 1 from pg_catalog.pg_roles where rolname=current_user and (rolsuper or rolbypassrls)) then raise exception 'Unfiltered role required before fixture/schema writes'; end if;
 if exists(select 1 from public.partners where slug not like 'cj-acceptance-%' or name not like 'Synthetic customer journey acceptance%')
  or exists(select 1 from public.client_businesses c left join public.partners p on p.id=c.partner_id where p.id is null or c.slug not like 'cj-acceptance-%' or c.name not like 'Synthetic customer journey acceptance%' or p.slug not like 'cj-acceptance-%') then
  raise exception 'Non-test business rows exist: refusing all fixture/schema writes'; end if;
end $cj_isolation$;`;
export function preflightSql(database) {
  return `begin read only; set local statement_timeout='20s'; set local lock_timeout='3s';
select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','preflight','database',current_database(),
 'unfilteredRead',(select rolsuper or rolbypassrls from pg_catalog.pg_roles where rolname=current_user),
 'nonTestPartners',(select count(*) from public.partners where slug not like 'cj-acceptance-%' or name not like 'Synthetic customer journey acceptance%'),
 'nonTestClients',(select count(*) from public.client_businesses c left join public.partners p on p.id=c.partner_id where p.id is null or c.slug not like 'cj-acceptance-%' or c.name not like 'Synthetic customer journey acceptance%' or p.slug not like 'cj-acceptance-%'),
 'migration',(select current_migration from public.platform_schema_state where singleton),
 'appliedVersions',(select coalesce(jsonb_agg(version order by version),'[]'::jsonb) from supabase_migrations.schema_migrations),
 'expectedDatabase',${literal(database)}) as cj_report; rollback;`;
}
export function assertPreflight(report, target) {
  if (report.database !== target.database || report.expectedDatabase !== target.database || report.unfilteredRead !== true || report.nonTestPartners !== 0 || report.nonTestClients !== 0 || !Array.isArray(report.appliedVersions) || report.appliedVersions.some((version) => !/^\d{14}$/.test(version))) throw new Blocked("Read-only preflight did not prove an unfiltered isolated target without non-test business rows.");
}
function requireLatest(report, missing) {
  if (migrationVersion(report.migration) !== EXPECTED_MIGRATION || missing.length || !report.appliedVersions.includes(EXPECTED_MIGRATION)) throw new Blocked(`Schema ${EXPECTED_MIGRATION} is required. Only --apply-migrations may apply missing November 17 migrations to the validated disposable target.`);
}
async function query(target, sql) {
  const work = await mkdtemp(join(tmpdir(), "customer-journey-db-"));
  const file = join(work, "query.sql");
  try {
    await writeFile(file, sql, { mode: 0o600 });
    return await new Promise((resolveQuery, reject) => {
      // psql file execution supports real multi-statement transactions. The
      // pinned CLI's db query uses prepared execution and rejects this script.
      const child = spawn("psql", ["--dbname", target.url, "--no-psqlrc", "--no-password", "--quiet", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1", "--file", file], {
        cwd: work, shell: false, stdio: ["ignore", "pipe", "pipe"],
        env: Object.fromEntries(["PATH", "HOME", "TMPDIR", "SYSTEMROOT"].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
      });
      let stdout = "", stderr = "", exceeded = false;
      const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
      child.stdout.on("data", (chunk) => { stdout += chunk; if (stdout.length > 2_000_000) { exceeded = true; child.kill("SIGKILL"); } });
      child.stderr.on("data", (chunk) => { stderr += chunk; if (stderr.length > 2_000_000) { exceeded = true; child.kill("SIGKILL"); } });
      child.on("error", () => { clearTimeout(timer); reject(new Blocked("The psql client could not be started. Install/enable the PostgreSQL client separately; no database proof was accepted.")); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        try { resolveQuery(parsePsqlExecution({ code, signal, exceeded, stdout, stderr }, target.url)); }
        catch (error) { reject(error); }
      });
    });
  } finally { await rm(work, { recursive: true, force: true }); }
}
async function preflight(target) {
  const report = readReport(await query(target, preflightSql(target.database)), "preflight");
  assertPreflight(report, target);
  return report;
}
// Keep one real psql transaction open until the other session has completed.
// The readiness line follows the actual lock acquisition, so these checks do
// not infer overlap from a sleep or a successful sequential rerun.
async function heldTransaction(target, setup, during, finish = "") {
  let stdout = "", stderr = "", exceeded = false, readyResolve, readyReject;
  const ready = new Promise((resolveReady, rejectReady) => { readyResolve = resolveReady; readyReject = rejectReady; });
  const child = spawn("psql", ["--dbname", target.url, "--no-psqlrc", "--no-password", "--quiet", "--tuples-only", "--no-align", "--set", "ON_ERROR_STOP=1"], {
    cwd: root, shell: false, stdio: ["pipe", "pipe", "pipe"],
    env: Object.fromEntries(["PATH", "HOME", "TMPDIR", "SYSTEMROOT"].filter((key) => process.env[key]).map((key) => [key, process.env[key]])),
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
  const completed = new Promise((resolveCompletion, rejectCompletion) => {
    child.on("error", () => { readyReject(new Error("The held-lock psql session could not start.")); rejectCompletion(new Error("The held-lock psql session could not start.")); });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("__FOUNDATION_LOCK_READY__")) readyResolve();
      if (stdout.length > 2_000_000) { exceeded = true; child.kill("SIGKILL"); }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; if (stderr.length > 2_000_000) { exceeded = true; child.kill("SIGKILL"); } });
    child.stdin.on("error", () => { /* Exit/error evidence is collected below. */ });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (!stdout.includes("__FOUNDATION_LOCK_READY__")) readyReject(new Error("The held-lock transaction did not reach its real lock barrier."));
      resolveCompletion({ code, signal, exceeded, stdout, stderr });
    });
  });
  // Attach the rejection handler before awaiting the separate readiness signal.
  completed.catch(() => {});
  child.stdin.write(`begin; set local statement_timeout='10s'; set local lock_timeout='5s'; set local idle_in_transaction_session_timeout='15s';\n${setup}\n\\echo __FOUNDATION_LOCK_READY__\n`);
  let result, failure;
  try { await ready; result = await during(); }
  catch (error) { failure = error; }
  finally {
    child.stdin.end(failure ? "rollback;\n" : `${finish}\ncommit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','held_lock','committed',true) as cj_report;\n`);
  }
  const execution = await completed;
  if (failure) throw failure;
  const report = readReport(parsePsqlExecution(execution, target.url), "held_lock");
  if (report.committed !== true) throw new Error("The held-lock transaction did not commit after the second session completed.");
  return result;
}
async function applyMigrations(target, missing) {
  let body = `begin; set local statement_timeout='40s'; set local lock_timeout='5s'; select pg_advisory_xact_lock(1937402189); ${isolationAssertion(target.database)}\n`;
  for (const name of missing) {
    const sql = await readFile(join(root, "supabase/migrations", name), "utf8");
    if (!sql.trim() || /^\s*(?:begin|commit|rollback)\s*;/im.test(sql) || /\bdrop\s+(?:database|schema|table)\b|\btruncate\s/i.test(sql)) throw new Blocked("A pending migration is empty, manages its own transaction, or contains a destructive reset; it was not applied.");
    const version = name.slice(0, 14);
    body += `do $cj_migration$ begin if exists(select 1 from supabase_migrations.schema_migrations where version=${literal(version)}) then raise exception 'Migration ledger changed; repeat preflight'; end if; end $cj_migration$;\n${sql}\ninsert into supabase_migrations.schema_migrations(version,name) values(${literal(version)},${literal(name.slice(15, -4))});\n`;
  }
  body += "commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','migration_apply','committed',true) as cj_report;";
  const result = readReport(await query(target, body), "migration_apply");
  if (result.committed !== true) throw new Error("Migration commit was not confirmed.");
}
// Validate and emit only the fixed metadata fields supplied by this isolated
// asset. No actor choices, credentials or business contents enter catalog logs.
export function assertPersonalAssistantCatalog(catalog) {
  const fail = () => { throw new Error("The personal-assistant catalog evidence is incomplete or violates its security boundary."); };
  const table = catalog?.table;
  if (!table || table.name !== "owner_personal_assistant_preferences" || table.owner !== "postgres" || table.rls !== true || table.policies !== 0 ||
      table.anonRead !== false || table.authenticatedRead !== false || table.authenticatedWrite !== false || table.serviceReadWrite !== true) fail();
  const expected = new Map([
    ["get_owner_personal_assistant(uuid)", false],
    ["save_owner_personal_assistant(uuid,uuid,bigint,jsonb)", false],
    ["owner_onboarding.personal_assistant(uuid)", true],
    ["owner_onboarding.save_personal_assistant(uuid,uuid,bigint,jsonb)", true],
  ]);
  if (!Array.isArray(catalog.functions) || catalog.functions.length !== expected.size) fail();
  const seen = new Set();
  const functions = catalog.functions.map((entry) => {
    const signature = typeof entry?.signature === "string" ? entry.signature.replace(/^public\./, "") : "";
    if (!expected.has(signature) || seen.has(signature) || entry.owner !== table.owner || entry.securityDefiner !== expected.get(signature) ||
        !Array.isArray(entry.configuration) || entry.configuration.length !== 1 || entry.configuration[0] !== 'search_path=""' ||
        entry.publicExecute !== false || entry.anonExecute !== false || entry.authenticatedExecute !== true || entry.serviceExecute !== true) fail();
    seen.add(signature);
    return { signature: entry.signature, owner: entry.owner, securityDefiner: entry.securityDefiner, configuration: entry.configuration,
      publicExecute: entry.publicExecute, anonExecute: entry.anonExecute, authenticatedExecute: entry.authenticatedExecute, serviceExecute: entry.serviceExecute };
  });
  return { table: { name: table.name, owner: table.owner, rls: table.rls, policies: table.policies, anonRead: table.anonRead,
    authenticatedRead: table.authenticatedRead, authenticatedWrite: table.authenticatedWrite, serviceReadWrite: table.serviceReadWrite }, functions };
}
export function assertOAuthConflictCatalog(catalog) {
  const expected = new Set([
    "finish_readonly_workspace_oauth(uuid,text,text,text,text)",
    "finish_google_permission_upgrade(uuid,text,text,text,text,text[],text[])",
    "begin_hubspot_oauth(uuid,uuid,uuid,uuid,text,text,text[],timestamptz)",
    "finish_hubspot_oauth(uuid,text,text,text,text,text[],text[],timestamptz,uuid)",
  ]), seen = new Set();
  const fail = () => { throw new Error("The four OAuth boundary catalog entries must remain invoker, service-only and safely configured."); };
  if (!Array.isArray(catalog?.functions) || catalog.functions.length !== expected.size) fail();
  const functions = catalog.functions.map((entry) => {
    const signature = typeof entry?.signature === "string" ? entry.signature.replace(/^public\./, "").replaceAll("timestamp with time zone", "timestamptz").replace(/\s+/g, "") : "";
    if (!expected.has(signature) || seen.has(signature) || entry.owner !== "postgres" || entry.securityDefiner !== false ||
        !Array.isArray(entry.configuration) || entry.configuration.length !== 1 || entry.configuration[0] !== 'search_path=""' ||
        entry.publicExecute !== false || entry.anonExecute !== false || entry.authenticatedExecute !== false || entry.serviceExecute !== true ||
        typeof entry.bodyHash !== "string" || !/^[a-f0-9]{32}$/.test(entry.bodyHash)) fail();
    seen.add(signature);
    return { signature, owner: entry.owner, securityDefiner: entry.securityDefiner, configuration: [...entry.configuration], publicExecute: false, anonExecute: false, authenticatedExecute: false, serviceExecute: true, bodyHash: entry.bodyHash };
  });
  return { functions };
}
async function rollbackAcceptance(target, asset = "customer-journey-acceptance.sql", kind = "acceptance") {
  const run = randomUUID();
  const source = await readFile(join(root, "scripts/sql", asset), "utf8");
  const sql = source.replaceAll("__RUN_ID__", run).replace("-- __ISOLATION_ASSERTION__", isolationAssertion(target.database));
  const output = await query(target, sql);
  const report = readReport(output, kind);
  if (report.rolledBack !== true || report.remainingFixtures !== 0 || !Array.isArray(report.checks) || !report.checks.length) throw new Error("Rollback acceptance did not return complete evidence.");
  const personalCatalog = kind === "personal_assistant_acceptance" ? assertPersonalAssistantCatalog(report.catalog) : null;
  console.log(`PASS: ${report.checks.length} ${kind} rollback SQL assertion groups; synthetic fixtures rolled back.`);
  if (personalCatalog) console.log(`CATALOG: ${JSON.stringify({ kind: "personal_assistant_catalog", ...personalCatalog })}`);
  if (kind === "oauth_conflict_acceptance") console.log(`CATALOG: ${JSON.stringify({ kind: "oauth_conflict_catalog", ...assertOAuthConflictCatalog(report.catalog) })}`);
  if (kind === "owner_onboarding_acceptance") {
    const catalog = report.catalog;
    if (catalog?.table?.name !== "owner_onboarding_progress" || catalog.table.owner !== "postgres" || catalog.table.rls !== true || catalog.table.policies !== 0 || catalog.table.anonRead !== false || catalog.table.authenticatedRead !== false || catalog.table.authenticatedWrite !== false || catalog.table.serviceReadWrite !== true || !Array.isArray(catalog.functions) || catalog.functions.length !== 7) throw new Error("The onboarding catalog evidence is incomplete.");
    console.log(`CATALOG: ${JSON.stringify({ kind: "owner_onboarding_catalog", ...catalog })}`);
  }
  if (kind === "owner_foundation_conflict_acceptance") {
    const catalog = readReport(output, "owner_foundation_catalog");
    if (!Array.isArray(catalog.functions) || catalog.functions.length !== 6 || catalog.trigger?.enabled !== "O") throw new Error("The foundation catalog evidence is incomplete.");
    console.log(`CATALOG: ${JSON.stringify(catalog)}`);
  }
}

// The second real transaction is observed waiting on the exact business lock.
// Its original OAuth snapshot must conflict after the first transaction commits.
async function oauthSnapshotConcurrencyAcceptance(target) {
  const ids = Object.fromEntries(["run", "partner", "client", "owner", "connection", "attempt"].map(key => [key, randomUUID()]));
  const prefix = `cj-acceptance-${ids.run}-oauth-snapshot`, application = `oauth-snapshot-${ids.run}`;
  let failure, waitingFinish;
  try {
    const fixture = readReport(await query(target, `begin; ${isolationAssertion(target.database)}
 insert into auth.users(id,email) values('${ids.owner}','${prefix}@synthetic.invalid');
 insert into public.profiles(id,email) values('${ids.owner}','${prefix}@synthetic.invalid') on conflict(id) do nothing;
 insert into public.partners(id,name,slug) values('${ids.partner}','Synthetic customer journey acceptance OAuth snapshot','${prefix}');
 insert into public.client_businesses(id,partner_id,name,slug,status,client_portal_enabled) values('${ids.client}','${ids.partner}','Synthetic customer journey acceptance OAuth snapshot','${prefix}','active',true);
 insert into public.agent_team_settings(partner_id,client_id,status,channel_authority) values('${ids.partner}','${ids.client}','paused','{"email":"off","calendar":"off"}');
 insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,external_account_id,config)
 select '${ids.connection}','${ids.partner}','${ids.client}',id,'Synthetic OAuth race','connected','dry_run','configured','synthetic-google-account',
 '{"workspace_view_only":true,"owner_workspace_imports":true,"google_action_permissions":{"email_send":false,"calendar_write":false},"google_verified_scopes":["https://www.googleapis.com/auth/gmail.readonly","https://www.googleapis.com/auth/calendar.events.readonly"]}'::jsonb from public.integration_providers where provider_key='google_workspace';
 insert into public.integration_secrets(partner_id,client_id,connection_id,secret_kind,encrypted_value,last_four) values('${ids.partner}','${ids.client}','${ids.connection}','provider_credentials','synthetic-envelope-no-provider-proof','test');
 insert into public.business_connection_oauth_attempts(id,partner_id,client_id,connection_id,actor_id,provider_key,purpose,cookie_hash,encrypted_verifier,requested_permissions,expected_account_id,expected_connection_updated_at,expected_secret_updated_at,consumed_at,expires_at)
 select '${ids.attempt}',c.partner_id,c.client_id,c.id,'${ids.owner}','google_workspace','permission_upgrade',repeat('a',64),'synthetic-nonce',array['email.send'],c.external_account_id,c.updated_at,s.updated_at,now(),now()+interval '15 minutes'
 from public.integration_connections c join public.integration_secrets s on s.connection_id=c.id and s.secret_kind='provider_credentials' where c.id='${ids.connection}';
 commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','oauth_snapshot_fixture','attempts',(select count(*) from public.business_connection_oauth_attempts where id='${ids.attempt}')) as cj_report;`), "oauth_snapshot_fixture");
    if (fixture.attempts !== 1) throw new Error("The exact synthetic OAuth snapshot fixture was not confirmed.");
    await heldTransaction(target, `set local role service_role;
 select id from public.client_businesses where id='${ids.client}' and partner_id='${ids.partner}' for update;
 update public.integration_connections set health_summary='Synthetic newer snapshot while old completion waits' where id='${ids.connection}' and partner_id='${ids.partner}' and client_id='${ids.client}';`, async () => {
      waitingFinish = query(target, `begin; set local statement_timeout='10s'; set local lock_timeout='8s'; set local application_name='${application}';
 create temp table oauth_snapshot_result(rejected boolean); grant insert,select on oauth_snapshot_result to service_role; set local role service_role;
 do $oauth_finish$ begin
  begin perform public.finish_google_permission_upgrade('${ids.attempt}','synthetic-new-envelope-must-not-save','test','synthetic-google-account','Synthetic OAuth race',array['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/calendar.events.readonly','https://www.googleapis.com/auth/gmail.send'],array['email.send']);
   insert into oauth_snapshot_result values(false);
  exception when sqlstate 'PT409' then insert into oauth_snapshot_result values(true); end;
 end $oauth_finish$;
 commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','oauth_snapshot_waiter','rejected',(select rejected from oauth_snapshot_result)) as cj_report;`);
      waitingFinish.catch(() => {});
      let observed = false;
      for (let attempt = 0; attempt < 30 && !observed; attempt++) {
        const state = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','oauth_snapshot_wait','blocked',(select count(*) from pg_catalog.pg_stat_activity a where a.datname=current_database() and a.application_name='${application}' and cardinality(pg_catalog.pg_blocking_pids(a.pid))>0)) as cj_report;`), "oauth_snapshot_wait");
        observed = state.blocked === 1;
        if (!observed) await new Promise(resolveWait => setTimeout(resolveWait, 50));
      }
      if (!observed) throw new Error("OAuth completion was not observed waiting on the still-open business transaction.");
    });
    const completed = readReport(await waitingFinish, "oauth_snapshot_waiter");
    if (completed.rejected !== true) throw new Error("The waiting OAuth completion did not preserve its original stale-snapshot conflict.");
    const final = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','oauth_snapshot_final',
 'secretUnchanged',(select encrypted_value='synthetic-envelope-no-provider-proof' from public.integration_secrets where connection_id='${ids.connection}' and secret_kind='provider_credentials'),
 'attempts',(select count(*) from public.business_connection_oauth_attempts where id='${ids.attempt}'),
 'authorityUnchanged',(select status='paused' and authority_revision=0 and channel_authority='{"email":"off","calendar":"off"}'::jsonb from public.agent_team_settings where client_id='${ids.client}'),
 'grantsUnchanged',(select config->'google_action_permissions'='{"email_send":false,"calendar_write":false}'::jsonb from public.integration_connections where id='${ids.connection}'),
 'jobs',(select count(*) from public.action_jobs where client_id='${ids.client}')+(select count(*) from public.integration_sync_jobs where client_id='${ids.client}'),
 'approvals',(select count(*) from public.approval_items where client_id='${ids.client}')) as cj_report;`), "oauth_snapshot_final");
    if (final.secretUnchanged !== true || final.attempts !== 1 || final.authorityUnchanged !== true || final.grantsUnchanged !== true || final.jobs !== 0 || final.approvals !== 0) throw new Error("The stale OAuth race changed a token, grant, attempt or execution effect.");
  } catch (error) { failure = error; }
  finally {
    if (waitingFinish) await Promise.allSettled([waitingFinish]);
    try {
      const cleaned = readReport(await query(target, `begin; set local lock_timeout='5s'; delete from public.partners where id='${ids.partner}' and slug='${prefix}'; delete from auth.users where id='${ids.owner}' and email='${prefix}@synthetic.invalid';
 commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','oauth_snapshot_cleanup','remaining',(select count(*) from public.partners where id='${ids.partner}')+(select count(*) from auth.users where id='${ids.owner}')) as cj_report;`), "oauth_snapshot_cleanup");
      if (cleaned.remaining !== 0) throw new Error("OAuth snapshot race fixture cleanup was incomplete.");
    } catch (error) { if (failure) console.error("FAIL: OAuth snapshot race cleanup also failed."); else failure = error; }
  }
  if (failure) throw failure;
  console.log("PASS: one actual two-session OAuth snapshot race; observed business lock wait, stale Google completion returned PT409, secret/grants/authority/jobs unchanged and synthetic fixtures cleaned up.");
}
async function concurrencyAcceptance(target) {
  const ids = Object.fromEntries(["run", "partner", "client", "owner", "approval", "work", "connection", "request", "hubspotGrant", "hubspotClaimA", "hubspotClaimB"].map((key) => [key, randomUUID()]));
  const prefix = `cj-acceptance-${ids.run}`;
  const cleanup = `begin; set local lock_timeout='5s'; delete from public.partners where id='${ids.partner}' and slug='${prefix}'; delete from auth.users where id='${ids.owner}' and email='${prefix}@synthetic.invalid'; commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','cleanup','remaining',(select count(*) from public.partners where id='${ids.partner}')+(select count(*) from auth.users where id='${ids.owner}')) as cj_report;`;
  let testError;
  try {
    const fixture = readReport(await query(target, `begin; ${isolationAssertion(target.database)}
insert into auth.users(id,email) values('${ids.owner}','${prefix}@synthetic.invalid');
insert into public.profiles(id,email) values('${ids.owner}','${prefix}@synthetic.invalid') on conflict(id) do nothing;
insert into public.partners(id,name,slug) values('${ids.partner}','Synthetic customer journey acceptance concurrency','${prefix}');
insert into public.client_businesses(id,partner_id,name,slug,status,client_portal_enabled) values('${ids.client}','${ids.partner}','Synthetic customer journey acceptance concurrency','${prefix}','active',true);
insert into public.memberships(user_id,partner_id,client_id,role) values('${ids.owner}','${ids.partner}','${ids.client}','client_owner');
insert into public.agent_team_settings(partner_id,client_id,status,scheduling_enabled,conversations_enabled) values('${ids.partner}','${ids.client}','active',true,false);
insert into public.approval_items(id,partner_id,client_id,type,title,editable_content,proposed_payload) values('${ids.approval}','${ids.partner}','${ids.client}','customer_message','Synthetic concurrency decision','Synthetic acceptance content','{"channel":"email","to":"nobody@synthetic.invalid"}');
insert into public.agent_work_items(id,partner_id,client_id,kind,agent_key,title,dedupe_key,input) values('${ids.work}','${ids.partner}','${ids.client}','booking_request','scheduling','Synthetic concurrency assignment','${prefix}','{"origin":"owner_intake"}');
insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,config) select '${ids.connection}','${ids.partner}','${ids.client}',id,'Synthetic acceptance intake','connected','dry_run','configured','{"workspace_view_only":true}' from public.integration_providers where provider_key='generic_inbound_webhook';
set local role service_role;
select public.persist_owner_import_record('${ids.partner}','${ids.client}','${ids.connection}','lead','${prefix}',null,'{"provider":"generic_inbound_webhook","status":"new","title":"Synthetic inquiry","name":"Synthetic acceptance customer"}','{}',now(),now(),now(),'${prefix}');
commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','fixture','recordId',id,'updatedAt',updated_at) as cj_report from public.integration_canonical_records where connection_id='${ids.connection}' and external_object_id='${prefix}';`), "fixture");
    if (!/^[0-9a-f-]{36}$/i.test(fixture.recordId) || !Number.isFinite(Date.parse(fixture.updatedAt))) throw new Error("Committed concurrency fixture could not be verified.");
    const pair = async (sqlFor) => Promise.all(["a", "b"].map(async (worker) => readReport(await query(target, sqlFor(worker)), "worker")));
    const resolutions = await pair((worker) => `begin; create temp table cj_worker_result(won boolean); grant insert,select on cj_worker_result to authenticated; set local role authenticated; select set_config('request.jwt.claim.role','authenticated',true); select set_config('request.jwt.claim.sub','${ids.owner}',true); with resolved as(update public.approval_items set status='approved',resolved_by='${ids.owner}',resolution_note='${worker}' where id='${ids.approval}' and status='pending' returning id) insert into cj_worker_result select count(*)=1 from resolved; select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select won from cj_worker_result)) as cj_report;`);
    if (resolutions.filter((result) => result.won === true).length !== 1) throw new Error("Concurrent resolution did not have exactly one winner.");
    const claims = await pair((worker) => `begin; create temp table cj_worker_result(won boolean); grant insert,select on cj_worker_result to service_role; set local role service_role; with claimed as(update public.action_jobs set status='processing',claim_token='${worker === "a" ? ids.request : ids.run}',claimed_at=now() where approval_id='${ids.approval}' and status='pending' returning id) insert into cj_worker_result select count(*)=1 from claimed; select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select won from cj_worker_result)) as cj_report;`);
    if (claims.filter((result) => result.won === true).length !== 1) throw new Error("Concurrent action claim did not have exactly one winner.");
    const assignments = await pair(() => `begin; create temp table cj_worker_result(won boolean); grant insert,select on cj_worker_result to service_role; set local role service_role; insert into cj_worker_result select count(*)=1 from public.claim_agent_work('${ids.partner}','${ids.client}'); select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select won from cj_worker_result)) as cj_report;`);
    if (assignments.filter((result) => result.won === true).length !== 1) throw new Error("Concurrent leased assignment claim did not have exactly one winner.");
    const command = literal(JSON.stringify({ action: "adopt_intake", key: ids.request, connectionId: ids.connection, recordId: fixture.recordId, externalId: prefix, expectedUpdatedAt: fixture.updatedAt, contact: { mode: "create" } }));
    const adoptions = await pair(() => `begin; create temp table cj_worker_result(result jsonb); grant insert,select on cj_worker_result to service_role; set local role service_role; insert into cj_worker_result select public.adopt_owner_intake_record('${ids.partner}','${ids.client}','${ids.owner}',${command}::jsonb); select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','receipt',(select result->>'id' from cj_worker_result),'replayed',(select result->'replayed' from cj_worker_result)) as cj_report;`);
    if (!adoptions[0].receipt || adoptions[0].receipt !== adoptions[1].receipt || adoptions.filter((result) => result.replayed === true).length !== 1) throw new Error("Concurrent intake adoption did not replay one durable receipt.");
    const counts = readReport(await query(target, `select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','counts','outbox',(select count(*) from public.action_jobs where approval_id='${ids.approval}'),'leads',(select count(*) from public.crm_leads where partner_id='${ids.partner}' and client_id='${ids.client}'),'receipts',(select count(*) from public.business_owner_commands where client_id='${ids.client}' and request_key='${ids.request}')) as cj_report;`), "counts");
    if (counts.outbox !== 1 || counts.leads !== 1 || counts.receipts !== 1) throw new Error("Concurrent operations created duplicate durable rows.");
    // Real committed HubSpot attempt, two independent callback sessions and
    // two independent refresh leases. Token envelopes are synthetic database
    // fixtures; these assertions establish no provider consent or POST result.
    const hubspot = readReport(await query(target, `begin; create temp table cj_hubspot_fixture(result jsonb); grant insert,select on cj_hubspot_fixture to service_role; set local role service_role;
insert into cj_hubspot_fixture select public.begin_hubspot_oauth('${ids.partner}','${ids.client}','${ids.owner}',null,repeat('a',64),'synthetic-server-state-no-provider-proof','{}',now()+interval '15 minutes');
commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','hubspot_fixture','attemptId',result->>'attemptId','connectionId',result->>'connectionId') as cj_report from cj_hubspot_fixture;`), "hubspot_fixture");
    if (![hubspot.attemptId, hubspot.connectionId].every((value) => typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value))) throw new Error("Committed HubSpot callback fixture was not verified.");
    const callbacks = await pair(() => `begin; create temp table cj_worker_result(won boolean); grant insert,select on cj_worker_result to service_role; set local role service_role;
with consumed as(update public.business_connection_oauth_attempts set consumed_at=now() where id='${hubspot.attemptId}' and partner_id='${ids.partner}' and client_id='${ids.client}' and actor_id='${ids.owner}' and connection_id='${hubspot.connectionId}' and provider_key='hubspot' and purpose='hubspot_oauth' and cookie_hash=repeat('a',64) and consumed_at is null and expires_at>now() returning id) insert into cj_worker_result select count(*)=1 from consumed;
select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select won from cj_worker_result)) as cj_report;`);
    if (callbacks.filter((result) => result.won === true).length !== 1) throw new Error("Concurrent HubSpot callback consume did not have exactly one actor/browser-scoped winner.");
    const finished = readReport(await query(target, `begin; set local role service_role;
select public.finish_hubspot_oauth('${hubspot.attemptId}','synthetic-encrypted-oauth-envelope-no-provider-proof','test','810001','Synthetic concurrent HubSpot account',array['oauth','crm.objects.contacts.read','crm.objects.deals.read'],'{}',now()+interval '30 minutes','${ids.hubspotGrant}');
commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','hubspot_finish','secrets',(select count(*) from public.integration_secrets where connection_id='${hubspot.connectionId}'),'attempts',(select count(*) from public.business_connection_oauth_attempts where id='${hubspot.attemptId}'),'revision',(select config->>'hubspot_secret_revision' from public.integration_connections where id='${hubspot.connectionId}')) as cj_report;`), "hubspot_finish");
    if (finished.secrets !== 1 || finished.attempts !== 0 || finished.revision !== ids.hubspotGrant) throw new Error("The one consumed HubSpot callback did not commit exactly one current secret.");
    const refreshes = await pair((worker) => `begin; create temp table cj_worker_result(won boolean); grant insert,select on cj_worker_result to service_role; set local role service_role;
insert into cj_worker_result select public.claim_hubspot_oauth_refresh('${ids.partner}','${ids.client}','${hubspot.connectionId}','${ids.hubspotGrant}','${worker === "a" ? ids.hubspotClaimA : ids.hubspotClaimB}');
select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select won from cj_worker_result)) as cj_report;`);
    if (refreshes.filter((result) => result.won === true).length !== 1) throw new Error("Concurrent HubSpot token refresh did not have exactly one lease owner.");
    const leases = readReport(await query(target, `select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','hubspot_leases','leases',(select count(*) from public.hubspot_oauth_refresh_leases where connection_id='${hubspot.connectionId}'),'secrets',(select count(*) from public.integration_secrets where connection_id='${hubspot.connectionId}'),'outbox',(select count(*) from public.action_jobs where client_id='${ids.client}')) as cj_report;`), "hubspot_leases");
    if (leases.leases !== 1 || leases.secrets !== 1 || leases.outbox !== 1) throw new Error("Concurrent HubSpot auth created duplicate leases/secrets or an unauthorized outbox.");

  } catch (error) { testError = error; }
  finally {
    const result = readReport(await query(target, cleanup), "cleanup");
    if (result.remaining !== 0) throw new Error("Synthetic concurrency cleanup was incomplete.");
  }
  if (testError) throw testError;
  console.log("PASS: six actual two-session concurrency cases; committed synthetic fixtures cleaned up.");
}
// Integrate into verifier after preserved concurrency cases. Uses existing
// query/readReport/literal/isolationAssertion helpers, no new queue or bypass.
export function preferenceCasWinner(results) {
  if (!Array.isArray(results) || results.length !== 2 || new Set(results.map((item) => item?.worker)).size !== 2 || results.some((item) => !["a", "b"].includes(item?.worker))) throw new Error("Preference CAS did not report two distinct sessions.");
  const winners = results.filter((item) => item.won === true), conflicts = results.filter((item) => item.won === false);
  if (winners.length !== 1 || conflicts.length !== 1 || conflicts[0].errorCode !== "PT409" || winners[0].revision !== 1) throw new Error("Preference CAS did not have exactly one revision-one winner and one PT409 conflict.");
  return winners[0];
}
async function firstOwnerConcurrencyAcceptance(target) {
  const ids = Object.fromEntries(["run","partner","package","actorA","actorB","sessionA","sessionB","keyA","keyB","conflictKey","preferenceKeyA","preferenceKeyB","personalKeyA","personalKeyB"].map((key) => [key, randomUUID()]));
  const prefix = `cj-acceptance-${ids.run}-first-owner-race`;
  const business = (name) => literal(JSON.stringify({ name, description: "Synthetic first owner concurrency declaration", timezone: "America/Chicago" }));
  const claims = (actor, session) => `set local role authenticated; select set_config('request.jwt.claim.role','authenticated',true); select set_config('request.jwt.claim.sub','${actor}',true); select set_config('request.jwt.claims',${literal(JSON.stringify({ sub: actor, role: "authenticated", session_id: session }))},true);`;
  let failure;
  try {
    const created = readReport(await query(target, `begin; ${isolationAssertion(target.database)}
 do $blank_configuration$ begin if exists(select 1 from public.first_owner_signup_configuration) then raise exception 'First owner race target must have no prior signup configuration'; end if; end $blank_configuration$;
 insert into auth.users(id,email,email_confirmed_at) values('${ids.actorA}','${prefix}-a@synthetic.invalid',now()),('${ids.actorB}','${prefix}-b@synthetic.invalid',now());
 insert into auth.sessions(id,user_id,created_at,updated_at,not_after) values('${ids.sessionA}','${ids.actorA}',now(),now(),now()+interval '1 hour'),('${ids.sessionB}','${ids.actorB}',now(),now(),now()+interval '1 hour');
 insert into public.partners(id,name,slug,status) values('${ids.partner}','Synthetic customer journey acceptance first owner races','${prefix}','active');
 insert into public.partner_packages(id,partner_id,name) values('${ids.package}','${ids.partner}','Synthetic first owner race package');
 set local role service_role; select public.configure_first_owner_signup('${ids.partner}','${ids.package}',true);
 commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','first_owner_race_fixture','sessions',(select count(*) from auth.sessions where id in('${ids.sessionA}','${ids.sessionB}')),'operators',(select count(*) from public.partners where id='${ids.partner}')) as cj_report;`), "first_owner_race_fixture");
    if (created.sessions !== 2 || created.operators !== 1) throw new Error("Real first-owner session/operator race fixture was not confirmed.");
    const pair = async (sqlFor) => Promise.all(["a","b"].map(async (worker) => readReport(await query(target, sqlFor(worker)), "worker")));
    // Case 1: two tabs, different keys, same normalized details -> one business.
    const same = await pair((worker) => `begin; create temp table fo_race_result(result jsonb); grant insert,select on fo_race_result to authenticated; ${claims(ids.actorA, ids.sessionA)}
 insert into fo_race_result select public.provision_first_owner('${worker === "a" ? ids.keyA : ids.keyB}',${business("Synthetic same owner race")}::jsonb); select pg_sleep(0.2); commit;
 select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','receipt',(select result->>'id' from fo_race_result),'client',(select result->>'clientId' from fo_race_result),'replayed',(select result->'replayed' from fo_race_result)) as cj_report;`);
    if (!same[0].receipt || same[0].receipt !== same[1].receipt || same[0].client !== same[1].client || same.filter((item) => item.replayed === true).length !== 1) throw new Error("Parallel signup keys did not replay one durable workspace.");
    // Case 2: same actor/key, conflicting declarations -> one success and one
    // real public PT409 rejection, without replacing the first owner's facts.
    const conflict = await pair((worker) => `begin; create temp table fo_race_result(result jsonb); grant insert,select on fo_race_result to authenticated; ${claims(ids.actorB, ids.sessionB)}
 do $race$ declare result jsonb; begin
  begin result:=public.provision_first_owner('${ids.conflictKey}',${business(`Synthetic conflicting ${worker}`)}::jsonb); insert into fo_race_result values(jsonb_build_object('won',true,'receipt',result->>'id','client',result->>'clientId'));
  exception when sqlstate 'PT409' then insert into fo_race_result values('{"won":false}'::jsonb); end;
 end $race$;
 select pg_sleep(0.2); commit; select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','worker','won',(select result->'won' from fo_race_result),'receipt',(select result->>'receipt' from fo_race_result),'client',(select result->>'client' from fo_race_result)) as cj_report;`);
    if (conflict.filter((item) => item.won === true).length !== 1 || conflict.filter((item) => item.won === false).length !== 1) throw new Error("Conflicting signup declarations did not have exactly one immutable winner.");
    const counts = readReport(await query(target, `select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','first_owner_race_counts','clients',(select count(*) from public.client_businesses where partner_id='${ids.partner}'),'receipts',(select count(*) from public.first_owner_workspaces where user_id in('${ids.actorA}','${ids.actorB}')),'owners',(select count(*) from public.memberships where user_id in('${ids.actorA}','${ids.actorB}') and role='client_owner' and status='active'),'otherRoles',(select count(*) from public.memberships where user_id in('${ids.actorA}','${ids.actorB}') and role<>'client_owner'),'outbox',(select count(*) from public.action_jobs where partner_id='${ids.partner}'),'connections',(select count(*) from public.integration_connections where partner_id='${ids.partner}'),'beta',(select count(*) from public.client_beta_acceptances where partner_id='${ids.partner}')) as cj_report;`), "first_owner_race_counts");
    if (counts.clients !== 2 || counts.receipts !== 2 || counts.owners !== 2 || counts.otherRoles !== 0 || counts.outbox !== 0 || counts.connections !== 0 || counts.beta !== 0) throw new Error("First-owner races created duplicate scope, authority or side effects.");
    // Case 3 is separate database proof, not a substitute for the genuine
    // browser's concurrent preference POSTs. Both psql sessions use actor A's
    // real fixture session row and synthetic JWT claims, with no auth bypass.
    const clientA = same[0].client;
    if (typeof clientA !== "string" || !/^[0-9a-f-]{36}$/i.test(clientA)) throw new Error("Preference CAS requires the exact provisioned first-owner client.");
    const authoritySql = `jsonb_build_object(
 'businesses',(select jsonb_agg(to_jsonb(c) order by c.id) from public.client_businesses c where c.partner_id='${ids.partner}'),
 'memberships',(select jsonb_agg(to_jsonb(m) order by m.id) from public.memberships m where m.partner_id='${ids.partner}'),
 'teams',(select jsonb_agg(to_jsonb(t) order by t.client_id) from public.agent_team_settings t where t.partner_id='${ids.partner}'),
 'activation',(select jsonb_agg(to_jsonb(a) order by a.client_id) from public.business_agent_activation a where a.partner_id='${ids.partner}'),
 'outbox',(select count(*) from public.action_jobs where partner_id='${ids.partner}'),
 'work',(select count(*) from public.agent_work_items where partner_id='${ids.partner}'),
 'connections',(select count(*) from public.integration_connections where partner_id='${ids.partner}'),
 'beta',(select count(*) from public.client_beta_acceptances where partner_id='${ids.partner}'))`;
    const before = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','preference_cas_baseline','rows',(select count(*) from public.owner_workspace_preferences where partner_id='${ids.partner}'),'authority',${authoritySql}) as cj_report;`), "preference_cas_baseline");
    if (before.rows !== 0) throw new Error("Preference CAS requires a genuinely unsaved revision-zero fixture.");
    const settingsFor = (worker) => ({ displayName: `Synthetic preference race ${worker}`, order: worker === "a" ? ["messages", "appointments", "todo", "money"] : ["money", "appointments", "messages", "todo"], pinned: worker === "a" ? [] : ["money"] });
    const preferences = await pair((worker) => `begin; set local statement_timeout='15s'; set local lock_timeout='5s';
 create temp table fo_preference_result(result jsonb); grant insert,select on fo_preference_result to authenticated; ${claims(ids.actorA, ids.sessionA)}
 do $preference_race$ declare snapshot jsonb; begin
  begin snapshot:=public.save_owner_workspace_preferences('${clientA}','${worker === "a" ? ids.preferenceKeyA : ids.preferenceKeyB}',0,${literal(JSON.stringify(settingsFor(worker)))}::jsonb);
   insert into fo_preference_result values(jsonb_build_object('won',true,'revision',(snapshot->'preferences'->>'revision')::bigint));
  exception when sqlstate 'PT409' then insert into fo_preference_result values(jsonb_build_object('won',false,'errorCode',sqlstate)); end;
 end $preference_race$;
 select pg_sleep(0.2); commit; select '${REPORT_PREFIX}'::text || (jsonb_build_object('kind','worker','worker','${worker}')||result) as cj_report from fo_preference_result;`);
    const winner = preferenceCasWinner(preferences);
    const final = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','preference_cas_final',
 'rows',(select count(*) from public.owner_workspace_preferences where partner_id='${ids.partner}'),
 'scopedRows',(select count(*) from public.owner_workspace_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'revision',(select revision from public.owner_workspace_preferences where user_id='${ids.actorA}' and client_id='${clientA}'),
 'requestKey',(select request_key from public.owner_workspace_preferences where user_id='${ids.actorA}' and client_id='${clientA}'),
 'settings',(select settings from public.owner_workspace_preferences where user_id='${ids.actorA}' and client_id='${clientA}'),
 'authority',${authoritySql}) as cj_report;`), "preference_cas_final");
    const winningKey = winner.worker === "a" ? ids.preferenceKeyA : ids.preferenceKeyB;
    const expectedSettings = settingsFor(winner.worker);
    if (final.rows !== 1 || final.scopedRows !== 1 || final.revision !== 1 || final.requestKey !== winningKey ||
        final.settings?.displayName !== expectedSettings.displayName || JSON.stringify(final.settings?.order) !== JSON.stringify(expectedSettings.order) || JSON.stringify(final.settings?.pinned) !== JSON.stringify(expectedSettings.pinned)) throw new Error("Preference CAS did not persist exactly the winning owner's revision-one settings and request key.");
    if (JSON.stringify(final.authority) !== JSON.stringify(before.authority)) throw new Error("Preference CAS changed business authority, membership or execution state.");
    // Case 4: a separate preference type, same genuine synthetic Auth session
    // and first-owner business. These SQL claims do not replace browser proof.
    const workspacePreferencesSql = `(select jsonb_agg(to_jsonb(p) order by p.user_id,p.client_id) from public.owner_workspace_preferences p where p.partner_id='${ids.partner}')`;
    const personalBefore = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','personal_assistant_cas_baseline',
 'rows',(select count(*) from public.owner_personal_assistant_preferences where partner_id='${ids.partner}'),
 'authority',${authoritySql},'workspacePreferences',${workspacePreferencesSql}) as cj_report;`), "personal_assistant_cas_baseline");
    if (personalBefore.rows !== 0) throw new Error("Personal-assistant CAS requires an unsaved revision-zero fixture.");
    const personalSettingsFor = (worker) => worker === "a" ? { answer: "yes", assistant: "muse" } : { answer: "no", assistant: "workstation" };
    const personalResults = await pair((worker) => `begin; set local statement_timeout='15s'; set local lock_timeout='5s';
 create temp table fo_personal_assistant_result(result jsonb); grant insert,select on fo_personal_assistant_result to authenticated; ${claims(ids.actorA, ids.sessionA)}
 do $personal_assistant_race$ declare snapshot jsonb; begin
  begin snapshot:=public.save_owner_personal_assistant('${clientA}','${worker === "a" ? ids.personalKeyA : ids.personalKeyB}',0,${literal(JSON.stringify(personalSettingsFor(worker)))}::jsonb);
   if snapshot is distinct from jsonb_build_object('preferences',${literal(JSON.stringify({...personalSettingsFor(worker),connectIntent:'unanswered'}))}::jsonb||jsonb_build_object('revision',1),'available',true,'canEdit',true) then raise exception 'Personal-assistant race winner did not return its exact revision-one preference'; end if;
   insert into fo_personal_assistant_result values(jsonb_build_object('won',true,'revision',(snapshot->'preferences'->>'revision')::bigint));
  exception when sqlstate 'PT409' then insert into fo_personal_assistant_result values(jsonb_build_object('won',false,'errorCode',sqlstate)); end;
 end $personal_assistant_race$;
 select pg_sleep(0.2); commit; select '${REPORT_PREFIX}'::text || (jsonb_build_object('kind','worker','worker','${worker}')||result) as cj_report from fo_personal_assistant_result;`);
    const personalWinner = preferenceCasWinner(personalResults);
    const personalFinal = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','personal_assistant_cas_final',
 'rows',(select count(*) from public.owner_personal_assistant_preferences where partner_id='${ids.partner}'),
 'scopedRows',(select count(*) from public.owner_personal_assistant_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'revision',(select revision from public.owner_personal_assistant_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'requestRevision',(select request_revision from public.owner_personal_assistant_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'requestKey',(select request_key from public.owner_personal_assistant_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'settings',(select settings from public.owner_personal_assistant_preferences where user_id='${ids.actorA}' and client_id='${clientA}' and partner_id='${ids.partner}'),
 'authority',${authoritySql},'workspacePreferences',${workspacePreferencesSql}) as cj_report;`), "personal_assistant_cas_final");
    const personalWinningKey = personalWinner.worker === "a" ? ids.personalKeyA : ids.personalKeyB;
    const personalExpectedSettings = { ...personalSettingsFor(personalWinner.worker), connectIntent: "unanswered" };
    if (personalFinal.rows !== 1 || personalFinal.scopedRows !== 1 || personalFinal.revision !== 1 || personalFinal.requestRevision !== 0 || personalFinal.requestKey !== personalWinningKey ||
        !personalFinal.settings || Object.keys(personalFinal.settings).sort().join(",") !== "answer,assistant,connectIntent" ||
        personalFinal.settings.answer !== personalExpectedSettings.answer || personalFinal.settings.assistant !== personalExpectedSettings.assistant || personalFinal.settings.connectIntent !== personalExpectedSettings.connectIntent) throw new Error("Personal-assistant CAS did not persist exactly the scoped winner's revision-one settings and request key.");
    if (JSON.stringify(personalFinal.authority) !== JSON.stringify(personalBefore.authority) || JSON.stringify(personalFinal.workspacePreferences) !== JSON.stringify(personalBefore.workspacePreferences)) throw new Error("Personal-assistant CAS changed business authority, membership, execution state or workspace preferences.");
  } catch (error) { failure = error; }
  finally {
    const cleaned = readReport(await query(target, `begin; set local lock_timeout='5s'; delete from public.first_owner_signup_configuration where partner_id='${ids.partner}'; delete from public.partners where id='${ids.partner}' and slug='${prefix}'; delete from auth.users where id in('${ids.actorA}','${ids.actorB}') and email in('${prefix}-a@synthetic.invalid','${prefix}-b@synthetic.invalid'); commit;
 select '__CUSTOMER_JOURNEY_REPORT__'::text || jsonb_build_object('kind','first_owner_race_cleanup','remaining',(select count(*) from public.partners where id='${ids.partner}')+(select count(*) from auth.users where id in('${ids.actorA}','${ids.actorB}'))+(select count(*) from public.first_owner_signup_configuration where partner_id='${ids.partner}')+(select count(*) from public.owner_personal_assistant_preferences where partner_id='${ids.partner}')) as cj_report;`), "first_owner_race_cleanup");
    if (cleaned.remaining !== 0) throw new Error("First-owner race cleanup was incomplete.");
  }
  if (failure) throw failure;
  console.log("PASS: two actual two-session first-owner signup races; committed synthetic session/workspace fixtures cleaned up.");
  console.log("PASS: one actual two-session owner preference CAS case; synthetic actor/session claims, one revision-one winner and one PT409 conflict; authority unchanged and committed fixtures cleaned up. Browser CAS remains separately required.");
  console.log("PASS: one actual two-session personal-assistant preference CAS case; synthetic actor/session claims, one revision-one winner and one PT409 conflict; exact owner/business settings and request key, authority/workspace preferences unchanged and committed fixtures cleaned up.");
}

async function foundationLockConcurrencyAcceptance(target) {
  const ids = Object.fromEntries(["run", "partner", "client", "owner", "session", "connection", "contact", "conversation", "approvalA", "approvalB", "approvalC"].map(key => [key, randomUUID()]));
  const prefix = `cj-acceptance-${ids.run}-foundation-lock`;
  const claims = `set local role authenticated; select set_config('request.jwt.claim.role','authenticated',true); select set_config('request.jwt.claim.sub','${ids.owner}',true); select set_config('request.jwt.claims',${literal(JSON.stringify({ sub: ids.owner, role: "authenticated", session_id: ids.session }))},true);`;
  const command = operation => `select public.apply_business_context_command('${ids.partner}','${ids.client}','${ids.owner}',jsonb_build_object('action','manager_control','key',extensions.gen_random_uuid(),'expectedRevision',(select authority_revision from public.agent_team_settings where partner_id='${ids.partner}' and client_id='${ids.client}'),'operation','${operation}'));`;
  const proposal = id => `insert into public.approval_items(id,partner_id,client_id,type,title,editable_content,proposed_payload) select '${id}','${ids.partner}','${ids.client}','customer_message','Synthetic website lock decision','Our team will review your service request.',jsonb_build_object('channel','website_chat','conversation_id','${ids.conversation}','conversation_revision',c.revision,'connection_id','${ids.connection}','human_authored',false,'authority_revision',s.authority_revision) from public.business_conversations c join public.agent_team_settings s on s.client_id=c.client_id and s.partner_id=c.partner_id where c.id='${ids.conversation}' and c.client_id='${ids.client}' and c.partner_id='${ids.partner}';`;
  let failure, waitingControl;
  try {
    await query(target, `begin; ${isolationAssertion(target.database)}
 insert into auth.users(id,email,email_confirmed_at) values('${ids.owner}','${prefix}@synthetic.invalid',now());
 insert into auth.sessions(id,user_id,created_at,updated_at,not_after) values('${ids.session}','${ids.owner}',now(),now(),now()+interval '1 hour');
 insert into public.partners(id,name,slug,status) values('${ids.partner}','Synthetic customer journey acceptance foundation locks','${prefix}','active');
 insert into public.client_businesses(id,partner_id,name,slug,status,client_portal_enabled,default_runtime_mode) values('${ids.client}','${ids.partner}','Synthetic customer journey acceptance foundation locks','${prefix}','active',true,'sandbox');
 insert into public.memberships(user_id,partner_id,client_id,role) values('${ids.owner}','${ids.partner}','${ids.client}','client_owner');
 insert into public.business_workspace_profiles(partner_id,client_id,profile) values('${ids.partner}','${ids.client}','{"description":"Synthetic service business","services":"Consultation","hours":"By appointment","policies":"Owner review required"}');
 insert into public.agent_team_settings(partner_id,client_id,status,conversations_enabled,channel_authority) values('${ids.partner}','${ids.client}','active',true,'{"website":"require_approval"}');
 set local role service_role;
 select public.apply_business_context_command('${ids.partner}','${ids.client}','${ids.owner}',jsonb_build_object('action','review_context','key',extensions.gen_random_uuid(),'expectedContextRevision',(select updated_at from public.business_workspace_profiles where client_id='${ids.client}')));
 insert into public.integration_connections(id,partner_id,client_id,provider_id,display_name,status,runtime_mode,credential_status,config) select '${ids.connection}','${ids.partner}','${ids.client}',id,'Synthetic website lock source','connected','dry_run','configured','{"activation_managed":false}' from public.integration_providers where provider_key='northstar_web_chat' and is_active;
 insert into public.crm_contacts(id,partner_id,client_id,first_name,source) values('${ids.contact}','${ids.partner}','${ids.client}','Synthetic website visitor','cj_acceptance');
 insert into public.business_conversations(id,partner_id,client_id,connection_id,contact_id,channel,external_thread_id,identity_status,mode,state) values('${ids.conversation}','${ids.partner}','${ids.client}','${ids.connection}','${ids.contact}','website_chat','${prefix}','unverified','agent','open');
 insert into public.business_conversation_messages(partner_id,client_id,conversation_id,external_key,direction,body,status) values('${ids.partner}','${ids.client}','${ids.conversation}','${prefix}','inbound','Synthetic customer inquiry about your service.','received');
 do $eligible$ begin if public.business_channel_can_draft('${ids.partner}','${ids.client}','website_chat','${ids.connection}') is distinct from true or (public.conversation_action_check('${ids.conversation}',(select revision from public.business_conversations where id='${ids.conversation}'),false)->>'allowed') is distinct from 'true' then raise exception 'Real website lock fixture is not eligible'; end if; end $eligible$;
 ${proposal(ids.approvalA)} commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_lock_fixture','created',true) as cj_report;`);
    const blockedDecision = async id => {
      const result = readReport(await query(target, `begin; set local statement_timeout='5s'; create temp table foundation_decision_result(code text); grant select,insert on foundation_decision_result to authenticated; ${claims}
 do $decision$ begin begin update public.approval_items set status='approved',resolved_by='${ids.owner}' where id='${id}' and status='pending'; insert into foundation_decision_result values('unexpected_success'); exception when sqlstate 'PT409' then if sqlerrm is distinct from 'Business authority is changing; refresh before deciding' then raise; end if; insert into foundation_decision_result values(sqlstate); end; end $decision$;
 commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_blocked_decision','code',(select code from foundation_decision_result),'pending',(select status='pending' from public.approval_items where id='${id}'),'jobs',(select count(*) from public.action_jobs where approval_id='${id}')) as cj_report;`), "foundation_blocked_decision");
      if (result.code !== "PT409" || result.pending !== true || result.jobs !== 0) throw new Error("A held authority/business lock did not promptly reject the decision without effects.");
    };
    // Case 1: owner control already holds the business lock. The approval
    // cannot wait behind it while holding the approval row.
    await heldTransaction(target, `set local role service_role; select id from public.client_businesses where id='${ids.client}' and partner_id='${ids.partner}' for update;`, () => blockedDecision(ids.approvalA), command("pause"));
    await query(target, `begin; set local role service_role; ${command("resume")} ${proposal(ids.approvalB)} commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_lock_reset','ready',true) as cj_report;`);
    // Case 2: a settings mutation already owns the row independently of a
    // business lock. The settings NOWAIT clause must also reject promptly.
    await heldTransaction(target, `set local role service_role; select client_id from public.agent_team_settings where client_id='${ids.client}' and partner_id='${ids.partner}' for update;`, () => blockedDecision(ids.approvalB), command("pause"));
    await query(target, `begin; set local role service_role; ${command("resume")} ${proposal(ids.approvalC)} commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_lock_reset','ready',true) as cj_report;`);
    // Case 3: approval wins first and holds both read locks through its outbox
    // insert. Observe the real manager transaction blocked, release approval,
    // then require Pause to cancel that exact unsent job without a deadlock.
    const application = `foundation-control-${ids.run}`;
    await heldTransaction(target, `${claims} update public.approval_items set status='approved',resolved_by='${ids.owner}' where id='${ids.approvalC}' and status='pending';`, async () => {
      waitingControl = query(target, `begin; set local statement_timeout='10s'; set local lock_timeout='8s'; set local application_name='${application}'; set local role service_role; ${command("pause")} commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_waited_control','committed',true) as cj_report;`);
      waitingControl.catch(() => {});
      let observed = false;
      for (let attempt = 0; attempt < 30 && !observed; attempt++) {
        const state = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_wait_state','blocked',(select count(*) from pg_catalog.pg_stat_activity a where a.datname=current_database() and a.application_name='${application}' and cardinality(pg_catalog.pg_blocking_pids(a.pid))>0)) as cj_report;`), "foundation_wait_state");
        observed = state.blocked === 1;
        if (!observed) await new Promise(resolveWait => setTimeout(resolveWait, 50));
      }
      if (!observed) throw new Error("The manager transaction was not observed waiting on the still-open approval lock.");
    });
    const completed = readReport(await waitingControl, "foundation_waited_control");
    if (completed.committed !== true) throw new Error("The waiting owner control did not commit.");
    const final = readReport(await query(target, `select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_lock_final','status',(select status from public.approval_items where id='${ids.approvalC}'),'jobs',(select count(*) from public.action_jobs where approval_id='${ids.approvalC}'),'cancelled',(select count(*) from public.action_jobs where approval_id='${ids.approvalC}' and status='cancelled'),'team',(select status from public.agent_team_settings where client_id='${ids.client}'),'outbound',(select count(*) from public.business_conversation_messages where conversation_id='${ids.conversation}' and direction='outbound')) as cj_report;`), "foundation_lock_final");
    if (final.status !== "approved" || final.jobs !== 1 || final.cancelled !== 1 || final.team !== "paused" || final.outbound !== 0) throw new Error("Approve-then-Pause did not preserve history and cancel exactly the unsent outbox job.");
  } catch (error) { failure = error; }
  finally {
    if (waitingControl) await Promise.allSettled([waitingControl]);
    const cleaned = readReport(await query(target, `begin; set local lock_timeout='5s'; delete from public.partners where id='${ids.partner}' and slug='${prefix}'; delete from auth.users where id='${ids.owner}' and email='${prefix}@synthetic.invalid'; commit; select '${REPORT_PREFIX}'::text || jsonb_build_object('kind','foundation_lock_cleanup','remaining',(select count(*) from public.partners where id='${ids.partner}')+(select count(*) from auth.users where id='${ids.owner}')) as cj_report;`), "foundation_lock_cleanup");
    if (cleaned.remaining !== 0) throw new Error("Foundation lock fixture cleanup was incomplete.");
  }
  if (failure) throw failure;
  console.log("PASS: three actual two-session authority/approval lock cases; business/settings contention returned PT409, approve-first Pause waited then cancelled exactly one unsent job; real lock barriers, no sleep inference, committed synthetic fixtures cleaned up.");
}

export async function main(args = process.argv.slice(2), env = process.env) {
  const options = parseOptions(args);
  if (options.plan) { console.log(`PLAN ONLY — SQL not executed.\n${COVERAGE.map((item) => `- ${item}`).join("\n")}`); return; }
  const target = validateTarget(env);
  const files = await readdir(join(root, "supabase/migrations"));
  let report = await preflight(target);
  let missing = migrationPlan(files, report);
  if (options.preflight) { console.log(`READY: read-only isolated preflight; ${missing.length} pending November 17 migrations. SQL acceptance was not run.`); return; }
  if (options.apply && missing.length) { await applyMigrations(target, missing); report = await preflight(target); missing = migrationPlan(files, report); }
  requireLatest(report, missing);
  await rollbackAcceptance(target);
  await rollbackAcceptance(target, "google-calendar-acceptance.sql", "google_calendar_acceptance");
  await rollbackAcceptance(target, "money-followup-acceptance.sql", "money_followup_acceptance");
  await rollbackAcceptance(target, "hubspot-oauth-acceptance.sql", "hubspot_oauth_acceptance");
  await rollbackAcceptance(target, "first-owner-acceptance.sql", "first_owner_acceptance");
  await rollbackAcceptance(target, "owner-workspace-acceptance.sql", "owner_workspace_acceptance");
  await rollbackAcceptance(target, "owner-foundation-conflict-acceptance.sql", "owner_foundation_conflict_acceptance");
  await rollbackAcceptance(target, "personal-assistant-acceptance.sql", "personal_assistant_acceptance");
  await rollbackAcceptance(target, "oauth-conflict-acceptance.sql", "oauth_conflict_acceptance");
  await rollbackAcceptance(target, "customer-discovery-acceptance.sql", "customer_discovery_acceptance");
  await rollbackAcceptance(target, "customer-channels-acceptance.sql", "customer_channels_acceptance");
  await rollbackAcceptance(target, "meta-inbox-acceptance.sql", "meta_inbox_acceptance");
  await rollbackAcceptance(target, "gmail-review-acceptance.sql", "gmail_review_acceptance");
  await rollbackAcceptance(target, "owner-onboarding-acceptance.sql", "owner_onboarding_acceptance");
  if (options.concurrency) { await concurrencyAcceptance(target); await firstOwnerConcurrencyAcceptance(target); await foundationLockConcurrencyAcceptance(target); await oauthSnapshotConcurrencyAcceptance(target); await runOwnerOnboardingConcurrency(target, { query, readReport, heldTransaction, isolationAssertion, literal, reportPrefix: REPORT_PREFIX }); }
  else console.log("NOT RUN: committed-fixture concurrency checks (use --concurrency on the same validated disposable target).");
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(`${error instanceof Blocked ? "BLOCKED" : "FAIL"}: ${redact(error.message, process.env.ISOLATED_DATABASE_URL || "")}`);
    process.exitCode = error instanceof Blocked ? 2 : 1;
  });
}
