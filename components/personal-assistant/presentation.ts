import { PERSONAL_ASSISTANT_LABELS, type PersonalAssistantSettings, type PersonalAssistantSnapshot } from "../../lib/personal-assistant/preferences-contract.ts";

export const PERSONAL_ASSISTANT_PRIVACY_NOTE = "Meridian works without a personal assistant. A future connection would share only data you choose and read status when you ask. Personal mail and to-dos stay private by default. It cannot command agents or approve their actions.";

export function assistantSettings(settings: PersonalAssistantSettings): PersonalAssistantSettings {
  return { answer: settings.answer, assistant: settings.assistant, connectIntent: settings.connectIntent ?? "unanswered" };
}
export function assistantSelection(settings: PersonalAssistantSettings, assistant: Exclude<PersonalAssistantSettings["assistant"], "workstation" | null>): PersonalAssistantSettings {
  return { answer: "yes", assistant, connectIntent: settings.answer === "yes" && settings.assistant === assistant ? settings.connectIntent ?? "unanswered" : "unanswered" };
}
export function assistantConnectIntentSummary(settings: PersonalAssistantSettings): string {
  if (settings.answer !== "yes") return "Connection not requested";
  return settings.connectIntent === "yes" ? "Connection requested · not connected"
    : settings.connectIntent === "not_now" ? "Not now · not connected"
      : settings.connectIntent === "skipped" ? "Connection question skipped" : "Connection not requested";
}

export function assistantPreferenceSummary(settings: PersonalAssistantSettings): string {
  if (settings.answer === "skipped") return "Skipped for now";
  if (settings.answer === "unanswered") return "Not selected";
  if (settings.assistant === "workstation") return PERSONAL_ASSISTANT_LABELS.workstation;
  if (settings.answer === "no") return "No personal assistant selected";
  return settings.assistant ? PERSONAL_ASSISTANT_LABELS[settings.assistant] : "Choose your assistant";
}
export function assistantStatusLabel(state: PersonalAssistantSnapshot["connection"]["state"]): string {
  return state === "setup_needed" ? "Setup needed" : state === "unavailable" ? "Integration unavailable" : "Not selected";
}
