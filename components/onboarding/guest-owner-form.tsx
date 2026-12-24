"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { QuestionScreen } from "./question-screen";
import { TimezoneSelect } from "./timezone-select";
import { detectedBrowserTimezone, isValidTimezone } from "../../lib/time/timezones.ts";
import type { ConnectionProviderOption, OwnerProvider } from "../../lib/connections/types.ts";
import { keepEmailTabDraft } from "./email-tab-draft";
import { readGuestAppIntent, writeGuestAppIntent } from "./guest-app-intent.ts";
import { GUEST_OWNER_FIELDS, GuestEmailStartError, guestOwnerDraftErrors, newGuestOwnerDraft, readGuestOwnerDraft, sendGuestSetupEmail, startGuestGoogleAuthorization, writeGuestOwnerDraft, type GuestOwnerDraft, type GuestOwnerStep } from "./guest-owner-draft";

const questions = ["What is your business called?", "What does your business do?", "What timezone does your business use?", "Which apps does your business use?", "Where should we save your workspace?"];
const labels = ["Business name", "Business description", "Timezone"];
const inputClass = "w-full rounded-xl border border-slate-200 bg-white px-4 py-4 text-lg leading-7 text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-100 disabled:opacity-50";
const subscribe = () => () => {};
function storage() { try { return window.sessionStorage; } catch { return undefined; } }

type Props = { googleAvailable: boolean; emailAvailable?: boolean; providers?: ConnectionProviderOption[]; notice?: string };
export function GuestOwnerForm({ googleAvailable, emailAvailable = true, providers = [], notice }: Props) {
  const hydrated = useSyncExternalStore(subscribe, () => true, () => false);
  return hydrated ? <GuestOwnerQuestions googleAvailable={googleAvailable} emailAvailable={emailAvailable} providers={providers} notice={notice} /> : <div data-guest-owner-form data-guest-step="0"><QuestionScreen phase="About your business" question={questions[0]} step={1} total={5} nextDisabled><label htmlFor="guest-business-name" className="sr-only">Business name</label><input id="guest-business-name" className={inputClass} disabled /></QuestionScreen></div>;
}
function GuestOwnerQuestions({ googleAvailable, emailAvailable, providers = [], notice }: Props) {
  const [draft, setDraft] = useState<GuestOwnerDraft>(() => {
    const saved = readGuestOwnerDraft(storage());
    if (!saved) return newGuestOwnerDraft(crypto.randomUUID(), crypto.randomUUID(), Date.now(), detectedBrowserTimezone());
    return isValidTimezone(saved.values.timezone) ? saved : { ...saved, values: { ...saved.values, timezone: detectedBrowserTimezone() } };
  });
  const [apps, setApps] = useState<OwnerProvider[]>(() => readGuestAppIntent(storage(), draft)?.providers ?? []);
  const [email, setEmail] = useState(""), [emailSent, setEmailSent] = useState(false), [frozen, setFrozen] = useState(false), [retryAt, setRetryAt] = useState(0);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [kept, setKept] = useState<boolean | null>(null);
  const lock = useRef(false), request = useRef<AbortController | null>(null), generation = useRef(0), requestKind = useRef<"google" | "email" | null>(null);
  useEffect(() => {
    const invalidate = () => { generation.current++; request.current?.abort(); request.current = null; };
    const hide = () => { if (requestKind.current === "email") setFrozen(true); invalidate(); lock.current = true; };
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // A successful location.assign leaves this page pending while away.
      // BFCache Back restores the same component, not a fresh initial render.
      invalidate(); lock.current = false; setBusy(false); setError(requestKind.current === "email" ? "The sign-in link result could not be confirmed. Check your email or reload setup before another deliberate attempt." : "");
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    return () => { invalidate(); window.removeEventListener("pagehide", hide); window.removeEventListener("pageshow", show); };
  }, []);
  const field = GUEST_OWNER_FIELDS[Math.min(draft.step, 2)];
  const blocked = busy || frozen || emailSent;
  function keep(next: GuestOwnerDraft) { setDraft(next); const saved = writeGuestOwnerDraft(storage(), next); setKept(saved); return saved; }
  function keepApps(values: OwnerProvider[]) { setApps(values); const saved = writeGuestAppIntent(storage(), { draftId: draft.draftId, requestKey: draft.requestKey, providers: values }); setKept(saved); return saved; }
  function validBasics() {
    const errors = guestOwnerDraftErrors(draft), invalid = GUEST_OWNER_FIELDS.findIndex(name => errors[name]);
    if (invalid < 0 && !errors.key) return true;
    keep({ ...draft, step: Math.max(0, invalid) as GuestOwnerStep }); setError(errors[GUEST_OWNER_FIELDS[Math.max(0, invalid)]] || errors.key); return false;
  }
  async function next() {
    if (lock.current || blocked) return;
    const errors = guestOwnerDraftErrors(draft);
    if (draft.step < 3) {
      if (errors[field] || errors.key) { setError(errors[field] || errors.key); return; }
      setError(""); keep({ ...draft, step: draft.step + 1 as GuestOwnerStep }); return;
    }
    if (!validBasics()) return;
    if (draft.step === 3) {
      if (!keepApps(apps) || !keep({ ...draft, step: 4 })) { setError("This browser could not keep your answers. Allow tab storage before continuing."); return; }
      setError(""); return;
    }
    if (!emailAvailable) { setError("Email sign-in setup is not available here yet. Your answers stay in this tab."); return; }
    if (Date.now() < retryAt) { setError("Please wait before requesting another sign-in link."); return; }
    const address = email.trim();
    if (address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) { setError("Enter a valid email address."); return; }
    if (!keep(draft) || !keepApps(apps)) { setError("This browser could not keep your answers. Allow tab storage before continuing."); return; }
    try { keepEmailTabDraft(window.localStorage, draft, apps); } catch {}
    lock.current = true; setBusy(true); setError(""); requestKind.current = "email";
    const controller = new AbortController(), currentGeneration = ++generation.current; request.current = controller;
    const current = () => generation.current === currentGeneration && request.current === controller && !controller.signal.aborted;
    try { await sendGuestSetupEmail({ email: address, draftId: draft.draftId, requestKey: draft.requestKey }, controller.signal); if (current()) setEmailSent(true); }
    catch (cause) { if (current()) { const status = cause instanceof GuestEmailStartError ? cause.status : 503; setFrozen(![422, 429].includes(status)); setRetryAt(status === 429 ? Date.now() + (cause instanceof GuestEmailStartError ? cause.retryAfterSeconds ?? 60 : 60) * 1000 : 0); setError(cause instanceof GuestEmailStartError ? cause.message : "The sign-in link result could not be confirmed. Reload setup before trying again."); } }
    finally { if (current()) { request.current = null; requestKind.current = null; lock.current = false; setBusy(false); } }
  }
  async function google() {
    if (lock.current || blocked || !googleAvailable || !apps.includes("google_workspace") || draft.step !== 4 || !validBasics()) return;
    if (!keep(draft) || !keepApps(apps)) { setError("This browser could not keep your answers. Allow tab storage before continuing."); return; }
    lock.current = true; setBusy(true); setError("");
    requestKind.current = "google";
    const controller = new AbortController(), currentGeneration = ++generation.current; request.current = controller;
    const current = () => generation.current === currentGeneration && request.current === controller && !controller.signal.aborted;
    let leaving = false;
    try {
      const url = await startGuestGoogleAuthorization({ draftId: draft.draftId, requestKey: draft.requestKey }, process.env.NEXT_PUBLIC_SUPABASE_URL, controller.signal);
      if (current()) { window.location.assign(url); leaving = true; }
    } catch { if (current()) setError("Google sign-in could not be started. Your answers stay in this tab. Try again when you are ready."); }
    finally { if (!leaving && current()) { request.current = null; lock.current = false; setBusy(false); } }
  }
  const control = { id: `guest-business-${field}`, value: draft.values[field] ?? "", required: true, disabled: blocked, "aria-invalid": !!error, "aria-describedby": error ? "guest-owner-error" : undefined,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setError(""); keep({ ...draft, values: { ...draft.values, [field]: event.target.value } }); } };
  const draftNotice = kept === false ? "This browser could not keep a refresh draft. Your answers are still here in this page." : "Your answers are a draft in this tab until you finish setup.";
  return <form data-guest-owner-form data-guest-step={draft.step} aria-busy={busy} onSubmit={event => { event.preventDefault(); void next(); }} onKeyDown={event => { if (event.key === "Enter" && draft.step < 3 && event.target instanceof HTMLInputElement) { event.preventDefault(); void next(); } }}>
    <QuestionScreen phase="About your business" question={questions[draft.step]} step={draft.step + 1} total={5} pending={busy} nextDisabled={blocked || draft.step === 4 && !emailAvailable} nextLabel={draft.step === 3 ? "Continue setup" : draft.step === 4 ? "Email me a verification link" : "Next"} onNext={() => void next()} onBack={draft.step > 0 && !frozen && !emailSent ? () => { if (!busy && !lock.current) { setError(""); keep({ ...draft, step: draft.step - 1 as GuestOwnerStep }); } } : undefined} onSkip={draft.step === 3 && !blocked ? () => { if (keepApps([]) && keep({ ...draft, step: 4 })) setError(""); else setError("Your app choice could not be kept. Allow tab storage before continuing."); } : undefined}
      error={error} notice={draftNotice} help={draft.step === 0 ? "Use the name your customers know." : draft.step === 1 ? "A sentence or two is enough." : draft.step === 2 ? "Choose the timezone your business uses. You can change the suggested timezone." : draft.step === 3 ? "Optional. Choosing an app does not connect an account or grant access." : "Verify your email to save your private workspace. This does not connect an email app."}>
      {draft.step === 3 ? <div className="space-y-4"><fieldset disabled={blocked} className="space-y-3"><legend className="sr-only">Apps your business uses</legend>{providers.map(provider => <label key={provider.key} className="flex min-h-14 cursor-pointer items-start gap-3 rounded-xl border border-slate-200 px-4 py-3 text-sm focus-within:ring-2 focus-within:ring-blue-600"><input type="checkbox" checked={apps.includes(provider.key)} onChange={event => { setError(""); keepApps(event.target.checked ? [...apps, provider.key] : apps.filter(key => key !== provider.key)); }} className="mt-1" /><span><span className="block font-medium">{provider.label}</span><span className="mt-1 block text-xs leading-5 text-slate-500">{provider.key === "iphone_text" && provider.available ? "Paste a selected text after verification" : provider.available ? "Connection setup available after sign-in" : "Connection setup needed"}</span></span></label>)}</fieldset>{!providers.length ? <p className="text-center text-sm text-slate-500">You can choose apps later in your workspace.</p> : null}</div> : draft.step === 4 ? <div className="space-y-4"><label className="sr-only" htmlFor="guest-setup-email">Email address</label><input id="guest-setup-email" type="email" autoComplete="email" maxLength={254} value={email} disabled={blocked} onChange={event => { setError(""); setEmail(event.target.value); }} aria-invalid={!!error} className={inputClass} />{emailSent ? <p role="status" className="text-center text-sm leading-7 text-slate-600">Check your email and open the verification link in this browser to continue setup.</p> : !emailAvailable ? <p role="status" className="text-center text-sm leading-7 text-slate-500">Email sign-in setup is not available here yet. Your answers stay in this tab.</p> : null}{apps.includes("google_workspace") && googleAvailable ? <button type="button" disabled={blocked} onClick={() => void google()} className="min-h-12 w-full rounded-xl border border-blue-200 px-4 py-3 text-sm font-medium text-blue-800">Sign in with Google</button> : null}<p data-onboarding-next-phase className="text-center text-xs leading-6 text-slate-500">After sign-in: connect apps, optionally choose a personal assistant, review facts and set permissions.</p></div> : <>
        <label htmlFor={control.id} className="sr-only">{labels[draft.step]}</label>
        {field === "description" ? <textarea {...control} rows={4} minLength={10} maxLength={2000} className={inputClass} /> : field === "timezone" ? <TimezoneSelect id={control.id} value={control.value} disabled={busy} required aria-invalid={control["aria-invalid"]} aria-describedby={control["aria-describedby"]} onChange={value => { setError(""); keep({ ...draft, values: { ...draft.values, timezone: value } }); }} className={inputClass} /> : <input {...control} type="text" minLength={2} maxLength={100} autoComplete="organization" className={inputClass} />}
      </>}
      {notice ? <p role="status" className="mt-3 text-center text-sm text-slate-500">{notice.slice(0, 300)}</p> : null}
      {frozen || emailSent ? <div className="mt-4 text-center"><a href="/start" className="inline-flex min-h-11 items-center text-sm text-blue-700 underline">Reload setup</a></div> : null}
      {error ? <span id="guest-owner-error" className="sr-only">{error}</span> : null}
    </QuestionScreen>
  </form>;
}
