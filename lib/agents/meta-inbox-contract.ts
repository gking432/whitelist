import { z } from "zod";
import type { MetaChannel } from "../connections/customer-channel-config.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const account = { account: z.uuid(), guard: hash };
const selection = { ...account, source: hash, proof: hash };
const mode = z.enum(["observe", "draft", "require_approval"]);
export const replyText = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (v) =>
      !!v.trim() &&
      !/[\p{Cf}\p{Cs}\r\u0000-\u0009\u000b-\u001f\u007f]/u.test(v) &&
      new TextEncoder().encode(v).length <= 1000,
  );
export const inboxInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("configure"), ...account, mode }).strict(),
  z.object({ op: z.enum(["refresh", "stop"]), ...account }).strict(),
  z.object({ op: z.literal("retry"), ...selection }).strict(),
  z.object({ op: z.literal("approve"), ...selection, id: z.uuid(), body: replyText }).strict(),
]);
export type InboxCommand = z.infer<typeof inboxInput>;
export type Turn = {
  source: string;
  proof: string;
  customer: string;
  contact: string;
  peer: string;
  hint?: string;
  text: string;
  at: string;
  id?: string;
  status: "waiting" | "ready" | "failed" | "quota" | "preparing";
  draft?: string;
};
export type InboxView = {
  account: string;
  label: string;
  kind: MetaChannel;
  guard: string;
  mode: "off" | z.infer<typeof mode>;
  mine: boolean;
  planBlocked: boolean;
  readable: boolean;
  drafting: boolean;
  sending: boolean;
  configured: boolean;
  ai: boolean;
  at: string;
  limited: boolean;
  stale: boolean;
  busy: boolean;
  queued: boolean;
  issue: boolean;
  next: string | null;
  quota: boolean;
  capped: boolean;
  turns: Turn[];
  receipts: {
    id: string;
    at: string;
    customer: string;
    status: "sent" | "uncertain" | "rejected";
    provider?: string;
  }[];
};
export const replyWindow = (24 * 60 - 10) * 60000;
