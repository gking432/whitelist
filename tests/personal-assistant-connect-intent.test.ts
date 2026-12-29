import assert from "node:assert/strict";
import test from "node:test";
import { PERSONAL_ASSISTANT_CONNECT_INTENTS, PersonalAssistantSettingsSchema, PersonalAssistantSnapshotSchema, personalAssistantSnapshot } from "../lib/personal-assistant/preferences-contract.ts";
import { PersonalAssistantRequestError, savePersonalAssistantPreference } from "../lib/personal-assistant/preferences-client.ts";

const key = "11111111-1111-4111-8111-111111111111";
const scope = `${key}:${key}`;
const external = { answer: "yes", assistant: "muse" } as const;
const stored = (preferences: object) => personalAssistantSnapshot({ preferences: { ...external, revision: 1, ...preferences }, available: true, canEdit: true });

test("legacy preferences load without inventing connection intent or replacing the selected assistant", () => {
  assert.equal(PersonalAssistantSettingsSchema.parse(external).connectIntent, undefined, "Legacy request omission must remain distinguishable from an explicit answer.");
  const legacy = stored({});
  assert.equal(legacy.preferences.connectIntent, "unanswered");
  assert.equal(legacy.preferences.assistant, "muse");
  assert.equal(legacy.connection.state, "unavailable");
  const ours = stored({ answer: "no", assistant: "workstation" });
  assert.equal(ours.preferences.connectIntent, "unanswered");
  assert.equal(ours.connection.state, "setup_needed");
  assert.equal(ours.connection.canChat, false);
});

test("connection intent is separate from assistant use, consent, authority and connection status", () => {
  for (const connectIntent of PERSONAL_ASSISTANT_CONNECT_INTENTS) {
    assert.equal(PersonalAssistantSettingsSchema.safeParse({ ...external, connectIntent }).success, true);
    const snapshot = stored({ connectIntent });
    assert.equal(snapshot.connection.canChat, false);
    assert.equal(snapshot.connection.state, "unavailable");
    assert.equal(PersonalAssistantSnapshotSchema.safeParse(snapshot).success, true);
    assert.equal(PersonalAssistantSnapshotSchema.safeParse({ ...snapshot, connection: { ...snapshot.connection, state: "connected" } }).success, false);
    if (connectIntent === "yes") assert.match(snapshot.connection.detail, /request saved.*not connected.*No business data has been shared/s);
  }
  for (const settings of [
    { answer: "no", assistant: null, connectIntent: "yes" },
    { answer: "no", assistant: "workstation", connectIntent: "not_now" },
    { answer: "skipped", assistant: null, connectIntent: "skipped" },
    { ...external, connectIntent: "connected" }, { ...external, consent: true },
    { ...external, manageAgents: true }, { ...external, sharing: ["personal_email"] },
  ]) assert.equal(PersonalAssistantSettingsSchema.safeParse(settings).success, false);
});

test("an explicit connect choice is saved once and requires the same intent in its receipt", async () => {
  for (const returned of ["yes", "not_now"] as const) {
    let calls = 0;
    const command = { key, revision: 0, settings: { ...external, connectIntent: "yes" as const } };
    const save = savePersonalAssistantPreference(scope, command, undefined, async (_url, init) => {
      calls++;
      assert.equal(JSON.parse(String(init?.body)).settings.connectIntent, "yes");
      return Response.json(stored({ connectIntent: returned }));
    });
    if (returned === "yes") assert.equal((await save).preferences.connectIntent, "yes");
    else await assert.rejects(save, error => error instanceof PersonalAssistantRequestError && error.status === 503);
    assert.equal(calls, 1, "A mismatched receipt cannot trigger a hidden retry.");
  }
});

test("an old client may preserve saved intent without silently sending a default intent", async () => {
  let calls = 0;
  const saved = await savePersonalAssistantPreference(scope, { key, revision: 0, settings: external }, undefined, async (_url, init) => {
    calls++;
    assert.equal(Object.hasOwn(JSON.parse(String(init?.body)).settings, "connectIntent"), false);
    return Response.json(stored({ connectIntent: "yes" }));
  });
  assert.equal(saved.preferences.connectIntent, "yes");
  assert.equal(calls, 1);
});
