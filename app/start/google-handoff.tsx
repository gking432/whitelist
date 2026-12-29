"use client";

import Link from "next/link";
import { useActionState, useEffect, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { QuestionScreen } from "@/components/onboarding/question-screen";
import { clearGuestOwnerDraft, guestOwnerDraftErrors, readGuestOwnerDraft } from "@/components/onboarding/guest-owner-draft";
import { clearEmailTabDraft, readEmailTabDraft } from "@/components/onboarding/email-tab-draft";
import { bindEmailTabAppIntent, bindGuestAppIntent, readGuestAppIntent } from "@/components/onboarding/guest-app-intent";
import { firstOwnerUuid } from "@/lib/auth/first-owner-rules";
import { completeGoogleWorkspace } from "./google-actions";
import { initialGoogleWorkspaceState, type GoogleWorkspaceState } from "./google-state";

type Props = { actorId: string; attemptId: string; draftId: string; requestKey: string; identityProvider?: "google" | "email"; handoffProof?: string } & ({ mode: "create" } | { mode: "connect"; clientId: string; businessName: string; revision: number; startAtDescription?: boolean });
const subscribe = () => () => {};
function storage() { try { return window.sessionStorage; } catch { return undefined; } }
function sharedStorage() { try { return window.localStorage; } catch { return undefined; } }

export function GoogleWorkspaceHandoff(props: Props) {
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  return hydrated ? <VerifiedHandoff key={`${props.actorId}:${props.attemptId}`} {...props} /> : <QuestionScreen phase="About your business" question={props.identityProvider === "email" ? "Email sign-in is complete." : "Google sign-in is complete."} step={5} total={5} nextDisabled><p role="status" className="text-center text-sm text-slate-500">Loading your next step…</p></QuestionScreen>;
}
function VerifiedHandoff(props: Props) {
  const router = useRouter();
  const [emailDraft] = useState(() => props.identityProvider === "email" ? readEmailTabDraft(sharedStorage(), props) : null);
  const [draft] = useState(() => {
    const value = readGuestOwnerDraft(storage());
    return value?.draftId === props.draftId && value.requestKey === props.requestKey && Object.keys(guestOwnerDraftErrors(value)).length === 0 ? value : emailDraft?.draft ?? null;
  });
  const [state, action, pending] = useActionState(async (previous: GoogleWorkspaceState, data: FormData): Promise<GoogleWorkspaceState> => {
    const result = await completeGoogleWorkspace(previous, data);
    if (result.status !== "complete" || !result.destination) return result;
    const ids = { draftId: props.draftId, requestKey: props.requestKey }, scope = result.scopeKey?.split(":");
    const confirmedScope = scope && scope.length === 2 && scope.every(firstOwnerUuid) && scope[0] === props.actorId && (props.mode !== "connect" || scope[1] === props.clientId);
    if ((result.clearGuest || result.scopeKey) && !confirmedScope) return { status: "error", message: "The saved workspace scope could not be confirmed. Reload setup before continuing." };
    const hasGuestIntent = !!readGuestAppIntent(storage(), ids);
    if (hasGuestIntent && (!result.scopeKey || !bindGuestAppIntent(storage(), ids, result.scopeKey)))
      return { status: "error", message: "Your workspace was confirmed, but this tab could not keep your app choices. Reload setup or open saved setup; your draft is kept." };
    if (emailDraft && result.scopeKey && !hasGuestIntent &&
      !bindEmailTabAppIntent(storage(), ids, result.scopeKey, emailDraft.providers))
      return { status: "error", message: "Your workspace was confirmed, but this browser could not keep your app choices. Open saved setup to choose apps again." };
    return result;
  }, initialGoogleWorkspaceState);
  const emailIdentity = props.identityProvider === "email";
  const resumeDescription = props.mode === "connect" && props.startAtDescription;
  useEffect(() => {
    if (state.status !== "complete" || !state.destination) return;
    const ids = { draftId: props.draftId, requestKey: props.requestKey };
    if (state.clearGuest) clearGuestOwnerDraft(storage(), ids);
    if (props.identityProvider === "email") clearEmailTabDraft(sharedStorage(), ids);
    router.replace(state.destination);
  }, [state, props.draftId, props.requestKey, props.identityProvider, router]);
  if (props.mode === "create" && !draft) return <QuestionScreen phase="About your business" question="Your sign-in is saved." step={5} total={5} nextDisabled help="Your draft is unavailable in this browser. You can enter your business answers again using this sign-in."><Link href="/start?restart=1" className="inline-flex min-h-11 items-center text-sm text-blue-700 underline">Enter business answers again</Link></QuestionScreen>;
  return <form action={action} data-workspace-handoff={props.mode} data-google-workspace-handoff={props.mode}>
    <input type="hidden" name="mode" value={props.mode} /><input type="hidden" name="expectedActor" value={props.actorId} />
    <input type="hidden" name="attemptId" value={props.attemptId} /><input type="hidden" name="draftId" value={props.draftId} /><input type="hidden" name="requestKey" value={props.requestKey} />
    {emailIdentity ? <><input type="hidden" name="identityProvider" value="email" /><input type="hidden" name="handoffProof" value={props.handoffProof ?? ""} /></> : null}
    {props.mode === "connect" ? <><input type="hidden" name="expectedClient" value={props.clientId} /><input type="hidden" name="revision" value={props.revision} /></> : Object.entries(draft!.values).map(([key, value]) => <input key={key} type="hidden" name={key} value={value} />)}
    <QuestionScreen phase="About your business" question={props.mode === "create" ? "Create your workspace?" : resumeDescription ? "Continue your setup?" : "Connect your apps?"} step={5} total={5} nextType="submit" nextLabel={props.mode === "create" ? "Create workspace" : resumeDescription ? "Continue setup" : "Continue to apps"} pending={pending || state.status === "complete"} nextDisabled={!!state.message} error={state.message} help={props.mode === "create" ? `${emailIdentity ? "Email" : "Google"} verified your sign-in. Confirm these answers to create your workspace. App access comes next.` : `Your existing workspace, ${props.businessName}, is ready to resume. Your saved business answers will stay as they are.`}>
      {props.mode === "create" ? <dl className="space-y-4 text-left text-sm leading-7"><div><dt className="text-xs text-slate-500">Business name</dt><dd className="break-words font-medium">{draft!.values.name}</dd></div><div><dt className="text-xs text-slate-500">What your business does</dt><dd className="whitespace-pre-wrap break-words">{draft!.values.description}</dd></div><div><dt className="text-xs text-slate-500">Timezone</dt><dd>{draft!.values.timezone}</dd></div></dl> : <p className="text-center text-sm leading-7 text-slate-500">{resumeDescription ? "Confirm your saved business description first, then choose apps. " : "You will choose an app and approve its read access next. "}{emailIdentity ? "Email sign-in does not connect any app." : "Google sign-in alone has not connected Gmail or Calendar."}</p>}
      <p data-onboarding-next-phase className="mt-4 text-center text-xs leading-6 text-slate-500">The initial questions are only the first part. Workspace setup continues with apps, an optional personal assistant, facts review and permissions.</p>
      {state.message ? <div className="mt-5 flex justify-center gap-5 text-sm"><a href={emailIdentity ? "/start?email=return" : "/start?google=return"} className="inline-flex min-h-11 items-center text-blue-700 underline">Reload setup</a><Link href="/client/onboarding" className="inline-flex min-h-11 items-center text-blue-700 underline">Open saved setup</Link></div> : null}
    </QuestionScreen>
  </form>;
}
