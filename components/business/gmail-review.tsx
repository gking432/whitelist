"use client";

import { ReplySetup, ReplyEditor } from "./gmail-replies";
import { useEffect, useRef, useState } from "react";
import type { GmailCard, GmailCommand } from "../../lib/agents/gmail-review";

const button =
  "min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 focus-visible:ring-2 disabled:opacity-50";
const primary =
  "min-h-11 rounded-xl bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 focus-visible:ring-2 disabled:opacity-50";
const time = (value: string | null) =>
  value
    ? new Date(value).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : "Not yet";

async function request(scope: string, input: GmailCommand, signal: AbortSignal) {
  const response = await fetch("/api/business/gmail-review", {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal,
    headers: { "Content-Type": "application/json", "X-Workstation-Scope": scope },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw response.status;
  const result: { accounts?: GmailCard[]; account?: GmailCard } = await response.json();
  return { ...result, received: Date.now() };
}

export function GmailReview({
  scope,
  today = false,
  disabled = false,
}: {
  scope: string;
  today?: boolean;
  disabled?: boolean;
}) {
  const [cards, setCards] = useState<GmailCard[]>([]);
  const [asOf, setAsOf] = useState(0);
  const [busy, setBusy] = useState("Checking Gmail review…");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, update] = useState(0);
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    request(scope, { op: "list" }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setAsOf(result.received);
          setCards(result.accounts ?? []);
          setError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCards([]);
          setError("Couldn’t check Gmail review. Reload to verify the current account and import.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          current.current = null;
          setBusy("");
        }
      });
    return () => {
      controller.abort();
      current.current?.abort();
      current.current = null;
    };
  }, [scope, reload]);

  // Expire an open tab locally. Never poll or keep pulling an idle mailbox.
  useEffect(() => {
    const deadlines = cards.flatMap((c) =>
      c.active && c.fresh && c.imported ? [Date.parse(c.imported) + 45 * 60000] : [],
    );
    if (!deadlines.length) return;
    const timer = setTimeout(
      () =>
        setCards((old) =>
          old.map((c) =>
            c.imported && Date.parse(c.imported) + 45 * 60000 <= Date.now()
              ? { ...c, fresh: false, tasks: [] }
              : c,
          ),
        ),
      Math.max(100, Math.min(...deadlines) - Date.now() + 50),
    );
    return () => clearTimeout(timer);
  }, [cards]);

  async function change(command: Exclude<GmailCommand, { op: "list" }>) {
    if (current.current || disabled) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(
      command.op === "approve_send"
        ? "Checking the latest Gmail thread and sending your approved reply…"
        : command.op === "start_replies" || command.op === "retry_reply"
          ? "Preparing your drafts…"
          : command.op === "enable" || command.op === "refresh"
            ? "Checking the selected Gmail account…"
            : "Saving your choice…",
    );
    setError("");
    setNotice("");
    try {
      const { account, received } = await request(scope, command, controller.signal);
      if (controller.signal.aborted) return;
      if (!account || account.connection !== command.connection) throw 503;
      if (command.op === "observe") {
        // Observation is a workspace permission. Keep controls locked until
        // all accounts have the new revision, even on a very fast second tap.
        const latest = await request(scope, { op: "list" }, controller.signal);
        if (controller.signal.aborted) return;
        setCards(latest.accounts ?? []);
        setNotice("Email observation allowed. Choose which account to review.");
      } else setCards((old) => old.map((c) => (c.connection === account.connection ? account : c)));
      setAsOf(received);
      if (command.op === "decide")
        setNotice(
          command.decision === "dismissed"
            ? "Dismissed. Gmail is unchanged."
            : "Marked reviewed. Nothing was sent.",
        );
      else if (command.op === "disable")
        setNotice(
          "Review stopped for this account. Your Gmail connection and workspace permissions are unchanged.",
        );
    } catch (status) {
      if (controller.signal.aborted) return;
      setCards([]);
      setError(
        command.op === "approve_send"
          ? "Delivery could not be confirmed. Reload to check the receipt and Gmail Sent before replying. The thread, account or permissions may have changed."
          : status === 409
            ? "The account or message changed. Reload before deciding."
            : "Couldn’t confirm the result. Reload to check your permissions and the last review.",
      );
    } finally {
      if (!controller.signal.aborted) {
        current.current = null;
        setBusy("");
      }
    }
  }

  if (!cards.length && !busy && !error) return null;
  return (
    <section
      aria-label="Gmail review"
      className="my-4 min-w-0 space-y-3 rounded-2xl border border-slate-200 bg-white p-4 text-left text-sm leading-6 text-slate-700"
    >
      <h2 className="text-base font-semibold text-slate-950">
        {today ? "Gmail requests" : "Review Gmail on Today"}
      </h2>
      {busy && <p role="status">{busy}</p>}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <div role="alert">
          <p>{error}</p>
          <button
            className={button}
            type="button"
            onClick={() => {
              setBusy("Checking Gmail review…");
              update((n) => n + 1);
            }}
          >
            Reload review
          </button>
        </div>
      )}
      {!!cards.length && (
        <p>
          Rules check up to 100 direct emails from the past week for quote, appointment and service requests. Only
          fresh imports count. Drafting is optional. Sending always needs your approval.
        </p>
      )}
      {cards.map((card) => {
        const { connection, guard } = card;
        const action = (op: "observe" | "enable" | "disable" | "refresh") =>
          void change({ op, connection, guard });
        const expired = !!card.next && Date.parse(card.next) < asOf - 300000;
        return (
          <fieldset key={connection} disabled={disabled || !!busy} className="min-w-0 space-y-2 border-t pt-3">
            <legend className="float-left w-full break-all font-medium text-slate-950">{card.account}</legend>
            <div className="clear-both" />
            <ReplySetup card={card} change={change} />
            {!card.eligible ? (
              <p>Review unavailable. Check this account’s read access and pause status in Apps.</p>
            ) : card.observe ? (
              <>
                <p>
                  Email observation is off for this workspace. Allowing observation changes the email setting for
                  the workspace and keeps the team’s current pause in place. Account reviews stay off until you
                  start them.
                </p>
                <button type="button" className={button} onClick={() => action("observe")}>
                  Allow workspace email observation
                </button>
              </>
            ) : !card.active ? (
              <>
                <p>
                  Start private review for this account and check for new requests about every 15 minutes. Stop
                  here at any time.
                </p>
                <button type="button" className={primary} onClick={() => action("enable")}>
                  Start Gmail review
                </button>
              </>
            ) : (
              <>
                <p className="text-xs leading-5">
                  Gmail import · {time(card.imported)}
                  <br />
                  Last review · {time(card.lastRun)}
                  <br />
                  {card.busy
                    ? "Check in progress"
                    : card.queued && !expired
                      ? "Next check expected · " + time(card.next)
                      : "Automatic checks unavailable. Refresh to retry."}
                </p>
                {card.blocked ? (
                  <p>Import stopped. Check the connection in Apps before retrying.</p>
                ) : !card.fresh ? (
                  <p>
                    {card.waiting
                      ? "Import incomplete or out of date. Refresh runs up to three due mail pages and respects retry delays."
                      : "No complete current import. Check the Gmail connection in Apps."}{" "}
                    Tasks stay hidden until the import is current.
                  </p>
                ) : !card.tasks.length ? (
                  <p>No open requests in the latest review.</p>
                ) : (
                  <p>{card.tasks.length} to review · Check Gmail for newer replies before acting.</p>
                )}
                {card.tasks.map((task) => (
                  <article key={task.id} className="space-y-2 rounded-xl bg-slate-50 p-3">
                    <h3 className="font-medium text-slate-950">{task.title}</h3>
                    <p className="break-all text-xs">
                      {task.sender} · {time(task.at)}
                    </p>
                    {today && task.reply ? (
                      <ReplyEditor
                        key={task.reply.proof + task.reply.status}
                        task={task}
                        card={card}
                        change={change}
                      />
                    ) : task.reply ? (
                      <a href="/client" className="block underline">
                        Review replies on Today
                      </a>
                    ) : (
                      <p>{task.step}</p>
                    )}
                    <a
                      href={task.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex min-h-11 items-center font-medium text-blue-700 underline"
                    >
                      Open thread in Gmail
                    </a>
                    <div className="flex flex-wrap gap-2">
                      {(["reviewed", "dismissed"] as const).map((decision) => (
                        <button
                          key={decision}
                          className={button}
                          type="button"
                          onClick={() =>
                            card.version &&
                            void change({
                              op: "decide",
                              connection,
                              guard,
                              version: card.version,
                              source: task.id,
                              decision,
                            })
                          }
                        >
                          {decision === "reviewed" ? "Mark reviewed" : "Dismiss"}
                        </button>
                      ))}
                    </div>
                  </article>
                ))}
                {card.busy ? (
                  <button
                    type="button"
                    className={button}
                    onClick={() => {
                      setBusy("Checking Gmail review…");
                      update((n) => n + 1);
                    }}
                  >
                    Check status
                  </button>
                ) : (
                  <button type="button" className={button} onClick={() => action("refresh")}>
                    Refresh Gmail review
                  </button>
                )}{" "}
              </>
            )}
            {card.enabled && (
              <button className={button} type="button" onClick={() => action("disable")}>
                Stop Gmail review
              </button>
            )}
          </fieldset>
        );
      })}
    </section>
  );
}
