"use client";

import { useEffect, useRef, useState } from "react";
import {
  replyText,
  replyWindow,
  type InboxCommand,
  type InboxView,
  type Turn,
} from "../../lib/agents/meta-inbox-contract";
import { sourceLabels } from "../../lib/connections/customer-channel-contract";
import type { DiscoveryResult } from "../../lib/connections/customer-discovery";
import { CustomerTimeline } from "./customer-discovery";

const button =
  "min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 focus-visible:ring-2 disabled:opacity-50";
const primary =
  "min-h-11 rounded-xl bg-blue-700 px-4 py-2 font-medium text-white focus-visible:ring-2 disabled:opacity-50";
const modeName = { off: "Off", observe: "Read only", draft: "Drafts", require_approval: "Approval required" };
type Run = (command: InboxCommand) => void;

async function post(scope: string, input: object, signal: AbortSignal, path = "/api/business/meta-inbox") {
  const response = await fetch(path, {
    method: "POST",
    signal,
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-Workstation-Scope": scope },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw response.status;
  return response.json();
}

function LinkedProfile({ scope, contact }: { scope: string; contact: string }) {
  const [person, setPerson] = useState<DiscoveryResult["profiles"][number]>();
  const [notice, setNotice] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function show() {
    if (request.current) return;
    if (person) {
      setPerson(undefined);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setNotice("Checking profile…");
    try {
      const { result }: { result: DiscoveryResult } = await post(
        scope,
        { action: "profiles" },
        controller.signal,
        "/api/business/customers",
      );
      const match = result.profiles.find((p) => p.id === contact);
      if (!match) throw 409;
      setPerson(match);
      setNotice("");
    } catch {
      if (!controller.signal.aborted) setNotice("This link may have changed. Reload customer sources.");
    } finally {
      request.current = null;
    }
  }
  return (
    <>
      <button type="button" className="min-h-11 text-blue-700 underline" aria-expanded={!!person} onClick={show}>
        {person ? "Hide profile" : "View linked profile"}
      </button>
      {notice && <p role="status">{notice}</p>}
      {person && (
        <div className="space-y-2 rounded-lg border p-3">
          <p>{[person.name, person.email, person.phone].filter(Boolean).join(" · ")}</p>
          <CustomerTimeline entries={person.timeline} />
        </div>
      )}
    </>
  );
}

function Message({ row, box, scope, run }: { row: Turn; box: InboxView; scope: string; run: Run }) {
  const [body, setBody] = useState(row.draft ?? "");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const until = Math.min(Date.parse(row.at) + replyWindow, Date.parse(box.at) + 45 * 60000);
    const timer = setTimeout(() => setExpired(true), Math.max(0, until - Date.now()));
    return () => clearTimeout(timer);
  }, [row.at, box.at]);
  if (expired) return <p>Review expired. Refresh to check current messages.</p>;
  const selection = { account: box.account, guard: box.guard, source: row.source, proof: row.proof };
  const canDraft = box.mine && box.drafting && (box.mode === "draft" || box.mode === "require_approval");
  const editable = canDraft && row.id && ["ready", "failed", "quota"].includes(row.status);
  return (
    <article className="space-y-2 rounded-xl border border-slate-200 bg-white p-4">
      <h4 className="font-semibold text-slate-950">
        {row.customer} · {sourceLabels[box.kind]}
      </h4>
      <p>
        From {row.hint || "Sender"} · {row.peer} · {new Date(row.at).toLocaleString()}
      </p>
      <blockquote className="whitespace-pre-wrap rounded-xl bg-slate-100 p-3" dir="auto">
        {row.text}
      </blockquote>
      <LinkedProfile scope={scope} contact={row.contact} />
      {canDraft && row.status === "preparing" && <p>Preparing a draft. Check again shortly.</p>}
      {canDraft && row.status === "waiting" && !box.quota && !box.capped && <p>Refresh to check for a draft.</p>}
      {canDraft && box.ai && !box.capped && (row.status === "quota" || (!row.id && box.quota)) && (
        <button type="button" className={button} onClick={() => run({ ...selection, op: "retry" })}>
          Retry after restoring credit
        </button>
      )}
      {editable && (
        <>
          {!row.draft && <p>No verified draft available. You can write a reply here.</p>}
          <p>
            Reply from {box.label} to {row.hint || "sender"} · {row.peer}
          </p>
          <label className="block font-medium">
            Exact reply
            <textarea
              rows={4}
              className="mt-1 block w-full rounded-xl border border-slate-300 p-3 text-base"
              value={body}
              onChange={(e) => setBody(e.target.value)}
              maxLength={1000}
              dir="auto"
            />
          </label>
          {body && !replyText.safeParse(body).success && <p>Use plain text up to 1,000 UTF-8 bytes.</p>}
          {box.mode === "require_approval" && box.sending ? (
            <button
              type="button"
              className={primary}
              disabled={box.issue || box.busy || !replyText.safeParse(body).success}
              onClick={() => run({ ...selection, op: "approve", id: row.id!, body })}
            >
              Approve &amp; send
            </button>
          ) : (
            <p>Sending is off for this inbox.</p>
          )}
        </>
      )}
    </article>
  );
}

function Account({ box, run, scope }: { box: InboxView; run: Run; scope: string }) {
  const instagram = box.kind === "instagram_messaging";
  const key = { account: box.account, guard: box.guard };
  const on = box.mode !== "off";
  const active = on && box.mine;
  const hasNext = box.queued && box.next;
  return (
    <div className="space-y-3 border-t pt-4">
      <h3 className="font-semibold text-slate-950">
        {sourceLabels[box.kind]} · {box.label}
      </h3>
      <p>
        {modeName[box.mode]} · Last read {new Date(box.at).toLocaleString()}
        {box.limited ? " · Partial history" : ""}
      </p>
      {!box.configured ? (
        <p>Meridian needs Meta approval and configuration for this inbox. Ask your operator to enable access.</p>
      ) : (
        <>
          {(!box.readable || !box.drafting || !box.sending) && (
            <div className="space-y-2 rounded-xl bg-amber-50 p-3">
              {!box.readable && (
                <p>
                  In{" "}
                  <a className="underline" href="/client/team">
                    Team controls
                  </a>
                  , select Activate team and Customer conversations, then save team settings.
                </p>
              )}
              {box.planBlocked && (
                <p>
                  Resume customer inquiries{instagram ? " and Instagram" : ""} on your{" "}
                  <a href="/client/activate" className="underline">
                    existing activation plan
                  </a>
                  .
                </p>
              )}
              {!box.drafting && (
                <p>
                  For drafts,{" "}
                  <a className="underline" href="/client/onboarding/details">
                    confirm known facts
                  </a>
                  , resolve conflicts and check your customer records.
                </p>
              )}
              {instagram ? (
                <p>
                  In{" "}
                  <a href="/client/onboarding/details" className="underline">
                    Permissions
                  </a>
                  , save Instagram as Prepare drafts or Act after approval. Use the inbox connected here for DMs.
                </p>
              ) : (
                <p>Choose Messenger access here. No website, widget or email account is required.</p>
              )}
              {!box.sending && (
                <p>
                  For approved sends, check your{" "}
                  <a href="/client/launch" className="underline">
                    supervised beta acceptance
                  </a>
                  .
                </p>
              )}
            </div>
          )}
          {on && !box.mine && (
            <p>Enabled in another owner session. Choose a mode here to replace that session’s access.</p>
          )}
          {box.readable && (
            <>
              <p>
                Check this inbox every 15 minutes for recent messages. Only confirmed senders update saved customer
                timelines. Review new senders under{" "}
                <a href="#sources" className="underline">
                  customer sources
                </a>
                .
              </p>
              <p>
                Enabling drafts shares screened, linked message text with OpenAI. Usage counts toward the shared
                $10 monthly pilot limit. Each send needs your approval. We check for a newer message and close
                replies ten minutes before the 24-hour deadline.
              </p>
              {!box.ai && <p>AI drafting needs operator setup.</p>}
              {box.capped ? (
                <p>The monthly drafting limit has been reached.</p>
              ) : (
                box.quota && <p>Drafts paused. Ask the operator to restore OpenAI credit before retrying.</p>
              )}
              <div className="flex flex-wrap gap-2">
                {(!active || box.mode !== "observe") && (
                  <button
                    type="button"
                    className={button}
                    onClick={() => run({ ...key, op: "configure", mode: "observe" })}
                  >
                    Enable read-only checks
                  </button>
                )}
                {box.ai && box.drafting && (!active || box.mode !== "draft") && (
                  <button
                    type="button"
                    className={button}
                    onClick={() => run({ ...key, op: "configure", mode: "draft" })}
                  >
                    Enable AI drafts only
                  </button>
                )}
                {box.ai && box.sending && (!active || box.mode !== "require_approval") && (
                  <button
                    type="button"
                    className={primary}
                    onClick={() => run({ ...key, op: "configure", mode: "require_approval" })}
                  >
                    Enable AI drafts and approved sending
                  </button>
                )}
              </div>
            </>
          )}
          {active &&
            (box.issue ? (
              <p role="alert">
                Check failed. Refresh or reconnect the same Page above if access expired. Reconnecting turns checks
                off until you enable them again.
              </p>
            ) : box.busy ? (
              <p>Checking messages. Reload shortly.</p>
            ) : hasNext ? (
              <p>Next check due {new Date(hasNext).toLocaleString()}. If overdue, refresh to restart.</p>
            ) : (
              <p>Automatic checks unavailable. Refresh manually.</p>
            ))}
          {active && box.readable && (
            <button
              type="button"
              className={button}
              disabled={box.busy}
              onClick={() => run({ ...key, op: "refresh" })}
            >
              Refresh inbox
            </button>
          )}
        </>
      )}
      {on && (
        <button type="button" className={button} onClick={() => run({ ...key, op: "stop" })}>
          Stop checks and replies
        </button>
      )}
      {box.configured && box.readable && !box.turns.length && (
        <p>
          {box.stale
            ? "Refresh required to see recent messages."
            : "No eligible unanswered messages from linked customers. Only recent one-to-one text conversations with complete history qualify."}
        </p>
      )}
      {box.turns.map((row) => (
        <Message key={row.proof + box.guard + row.status} row={row} scope={scope} box={box} run={run} />
      ))}
      {box.receipts.length > 0 && (
        <>
          <h4 className="font-semibold">Recent approvals</h4>
          <ul>
            {box.receipts.map((r) => (
              <li key={r.id}>
                {r.customer} · {new Date(r.at).toLocaleString()} ·{" "}
                {r.status === "sent"
                  ? "Sent · " + r.provider
                  : r.status === "uncertain"
                    ? "Delivery uncertain. Check the native inbox. Do not resend."
                    : "Rejected by Meta. Check Page access. No retry."}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function MetaInbox({ scope, onActivity }: { scope: string; onActivity: () => void }) {
  const [boxes, setBoxes] = useState<InboxView[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const initial = new AbortController();
    post(scope, { op: "list" }, initial.signal)
      .then((data) => {
        if (!initial.signal.aborted) setBoxes(data.inboxes);
      })
      .catch(() => {
        if (!initial.signal.aborted) setError("Couldn’t load inbox access. Check your session and reload.");
      });
    return () => {
      initial.abort();
      controller.current?.abort();
    };
  }, [scope]);
  async function run(input: InboxCommand) {
    if (controller.current || input.op === "list") return;
    const call = new AbortController();
    controller.current = call;
    setBusy(true);
    try {
      const { inbox } = await post(scope, input, call.signal);
      if (call.signal.aborted) return;
      setBoxes((old) => old?.map((b) => (b.account === input.account ? inbox : b)));
      onActivity();
    } catch {
      if (call.signal.aborted) return;
      setBoxes(undefined);
      setError(
        input.op === "approve"
          ? "Approval could not be confirmed. Check recent approvals and the native inbox before taking any other action."
          : "Access, source or review changed. Check your session and reload.",
      );
    } finally {
      controller.current = null;
      if (!call.signal.aborted) setBusy(false);
    }
  }
  return (
    <section
      id="inboxes"
      aria-label="Inbox reviews"
      className="scroll-mt-20 space-y-3 rounded-2xl border border-slate-200 p-4 text-sm leading-6 text-slate-700 [overflow-wrap:anywhere]"
    >
      <h2 className="text-lg font-semibold text-slate-950">Instagram and Messenger replies</h2>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button className={button} type="button" onClick={() => location.reload()}>
            Reload
          </button>
        </p>
      ) : !boxes ? (
        <p role="status">Loading inboxes…</p>
      ) : !boxes.length ? (
        <p>
          Connect an inbox and choose your Page above. Review customer sources to link each new sender before
          enabling drafts.
        </p>
      ) : (
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          {boxes.map((box) => (
            <Account key={box.account} box={box} scope={scope} run={run} />
          ))}
        </fieldset>
      )}
      {busy && <p role="status">Checking inbox…</p>}
    </section>
  );
}
