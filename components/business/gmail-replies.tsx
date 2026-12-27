"use client";

import { useState } from "react";
import type { GmailCard, GmailCommand, GmailTask } from "../../lib/agents/gmail-review";

type Change = (cmd: Exclude<GmailCommand, { op: "list" }>) => void;
const secondary =
  "min-h-11 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 disabled:opacity-50";
const primary =
  "min-h-11 rounded-xl bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 focus-visible:ring-2 disabled:opacity-50";

export function ReplySetup({ card, change }: { card: GmailCard; change: Change }) {
  const { connection, guard, replies: r } = card;
  return (
    <div className="space-y-2 rounded-xl border border-blue-100 bg-blue-50/60 p-3">
      <h3 className="font-semibold text-slate-950">Replies in Meridian</h3>
      {(!r?.draft || !r.send) && (
        <details open={!!r?.opted}>
          <summary className="cursor-pointer font-medium text-blue-800">
            {!r?.draft ? "Set up drafting and sending" : "Enable approved sending"}
          </summary>
          <ol className="mt-2 list-decimal space-y-2 pl-5">
            {!r?.live && (
              <li>
                In{" "}
                <a className="underline" href="/client/apps">
                  Apps
                </a>
                , open Permissions for approved work on this Google account and allow email sending. Calendar
                changes are optional.
              </li>
            )}
            <li>
              Review and complete the{" "}
              <a className="underline" href="/client/launch">
                supervised beta checklist
              </a>{" "}
              before enabling live work.
            </li>
            <li>
              In{" "}
              <a className="underline" href="/client/activate">
                Team setup
              </a>
              , select email and this account, enable the selected assistants and use Check access. Recheck access
              every 24 hours before sending.
            </li>
            <li>
              In{" "}
              <a className="underline" href="/client/onboarding/details">
                Business facts and permissions
              </a>
              , confirm known facts. Set Email to Prepare drafts or Act after approval, then save Email.
            </li>
            {!r?.opted && (
              <li>
                Return to{" "}
                <a className="underline" href="/client/apps">
                  Apps
                </a>
                , start Gmail review again if needed and turn on AI drafts.
              </li>
            )}
          </ol>
        </details>
      )}
      {r && (
        <>
          {r.opted ? (
            <>
              <p>AI drafts are on for this mailbox. Only you can approve a send.</p>
              <button
                type="button"
                className={secondary}
                onClick={() => change({ op: "stop_replies", connection, guard })}
              >
                Turn off AI drafts
              </button>
            </>
          ) : (
            r.draft && (
              <>
                <p>
                  Share screened subjects and short email excerpts from this account with OpenAI to prepare
                  editable replies. Checks include existing requests and new mail. AI usage costs money and shares
                  a $10 monthly pilot limit. Nothing sends automatically.
                </p>
                <button
                  type="button"
                  disabled={!r.configured}
                  className={primary}
                  onClick={() => change({ op: "start_replies", connection, guard })}
                >
                  Turn on AI drafts for this account
                </button>
              </>
            )
          )}
          {r.draft && !r.configured && (
            <p>AI drafting is unavailable. Ask the workspace operator to check the OpenAI configuration.</p>
          )}
          {r.capped && <p>The monthly AI limit has been reached. Drafting can resume next month.</p>}
          {r.quota && (
            <p role="status">
              OpenAI reported no available quota. Automatic drafts are paused. Ask the operator to check billing
              and credits, then retry one draft after 30 seconds.
            </p>
          )}
          {r.receipts.map((item) => (
            <div key={item.id} className="border-t border-blue-100 pt-2 break-words" role="status">
              <strong>
                {item.status === "sent"
                  ? "Sent via Gmail"
                  : item.status === "rejected"
                    ? "Gmail rejected this send. Check access before replying in Gmail."
                    : "Delivery uncertain. Check Gmail Sent before replying. Meridian won’t retry."}
              </strong>
              <p className="text-xs">
                {item.recipient} · {new Date(item.at).toLocaleString()}
                {item.gmailId && " · " + item.gmailId}
              </p>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

export function ReplyEditor({ task, card, change }: { task: GmailTask; card: GmailCard; change: Change }) {
  const { connection, guard, version, replies } = card;
  const reply = task.reply;
  const [body, setBody] = useState(reply?.body ?? "");
  if (!reply || !version || !replies) return null;
  const { id, proof, status } = reply;
  const canEdit = id && (status === "ready" || status === "failed" || status === "quota");
  return (
    <div className="space-y-3">
      <blockquote className="border-l-2 border-slate-300 pl-3 text-sm [overflow-wrap:anywhere]">
        <p className="font-medium">{reply.subject}</p>
        <p>{reply.preview ? "Gmail excerpt · " + reply.preview : "Only the subject is available."}</p>
      </blockquote>
      {status === "waiting" && !replies.quota && (
        <p>Waiting for a draft. Refresh Gmail review to check the next requests.</p>
      )}
      {status === "preparing" && <p>Preparing a draft. Refresh in a moment.</p>}
      {status === "blocked" && (
        <p>Source changed or another review already exists. Check the original in Gmail.</p>
      )}
      {status === "waiting" && replies.quota && !replies.capped && replies.configured && (
        <button
          className={secondary}
          type="button"
          onClick={() => change({ op: "retry_reply", connection, guard, version, source: task.id })}
        >
          Retry draft after funding
        </button>
      )}
      {canEdit && (
        <>
          <div className="space-y-1 border-t border-slate-200 pt-3 text-sm break-all">
            <p>
              <strong>From</strong> {card.account}
            </p>
            <p>
              <strong>To</strong> {task.sender}
            </p>
            <p>
              <strong>Subject</strong> {reply.subject}
            </p>
          </div>
          {status === "failed" && <p>No safe draft was available. Write your own reply below.</p>}
          {status === "quota" && (
            <button
              type="button"
              className={secondary}
              disabled={replies.capped || !replies.configured}
              onClick={() => change({ op: "retry_reply", connection, guard, version, id, source: task.id })}
            >
              Retry draft after funding
            </button>
          )}
          <label className="block font-medium text-slate-900">
            {reply.body ? "AI draft · Review and edit" : "Write a reply"}
            <textarea
              className="mt-1 block min-h-40 w-full resize-y rounded-xl border border-slate-300 bg-white p-3 text-base font-normal text-slate-900"
              maxLength={2000}
              rows={6}
              value={body}
              onChange={(event) => setBody(event.target.value)}
            />
          </label>
          {replies.send ? (
            <>
              <p className="text-xs">
                Sends this exact text immediately to the recipient above. No signature is added.
              </p>
              <button
                type="button"
                className={primary}
                disabled={!body.trim() || /[\p{Cf}\r\u0000-\u0009\u000b-\u001f\u007f]/u.test(body)}
                onClick={() =>
                  change({
                    op: "approve_send",
                    connection,
                    guard,
                    version,
                    source: task.id,
                    id,
                    proof,
                    body,
                    recipient: task.sender,
                    mailbox: card.account,
                  })
                }
              >
                Approve &amp; send
              </button>
            </>
          ) : (
            <p>Sending is off. See Enable approved sending above.</p>
          )}
        </>
      )}
    </div>
  );
}
