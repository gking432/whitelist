import { z } from "zod";
import type { Moment } from "./customer-discovery.ts";

export const sourceLabels = { instagram_messaging: "Instagram business DMs", facebook_messenger: "Facebook Page Messenger", stripe: "Stripe" };
export type SourceKind = keyof typeof sourceLabels;
export type Directory = {
  version: string; ready: boolean; external: boolean;
  contacts: { id: string; approved: boolean; name: string; email: string; phone: string; timeline: Moment[] }[];
  accounts: { id: string; kind: SourceKind; label: string; revision: string; at: string; stale: boolean; limited: boolean;
    stripe: string | null; candidates: { peer: string; hint: string; entries: Moment[] }[] }[];
};
const target = z.object({ key: z.uuid(), version: z.string().regex(/^[a-f0-9]{64}$/), contact: z.uuid().nullable(),
  name: z.string().trim().max(100).regex(/^[^\p{Cc}\p{Cf}<>]*$/u) });
const source = z.object({ account: z.uuid(), revision: z.uuid() });
const selection = z.object({ kind: z.enum(["instagram_messaging", "facebook_messenger"]), page: z.string().regex(/^\d{1,30}$/), owner: z.string().regex(/^\d{1,30}$/) });
export const phone = z.string().regex(/^\+[1-9]\d{7,14}$/);
export const textSelection = z.string().trim().min(1).max(500)
  .refine(value => !/^(?:please\s+)?(?:stop(?:all)?|unsubscribe|cancel|end|quit|opt[ -]?out|revoke|do not (?:contact|text|message) me)\b|[\p{Cf}]|(?:ignore (?:all |the )?(?:previous|prior|above)|system (?:prompt|message)|api[ _-]?key|sk_(?:live|test)|rk_(?:live|test)|BEGIN [A-Z ]*PRIVATE KEY|[a-zA-Z0-9_-]{36,})|(?:password|passcode|verification code|security code|one.time code|bearer |token=|secret=|https?:\/\/)|\b\d{6,}\b|(?:\d[ -]?){13,}/iu.test(value));
export const channelInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("read") }).strict(),
  z.object({ op: z.literal("authorize"), kind: selection.shape.kind, onboarding: z.boolean() }).strict(),
  selection.extend({ op: z.literal("bind") }).strict(),
  z.object({ op: z.literal("stripe"), stripe: z.uuid() }).strict(),
  source.extend({ op: z.enum(["refresh","remove"]) }).strict(),
  target.extend({ ...source.shape, op: z.literal("link"), peer: selection.shape.owner.or(z.string().regex(/^cus_[A-Za-z0-9]{1,160}$/)) }).strict(),
  target.extend({ op: z.literal("text"), peer: phone, at: z.iso.datetime(), excerpt: textSelection }).strict(),
]).refine(input => !("contact" in input) || (input.contact ? !input.name : !!input.name))
  .refine(input => input.op !== "text" || (Date.parse(input.at) <= Date.now()+60000 && Date.parse(input.at) >= Date.UTC(2007,0,1)));
export type ChannelInput = z.infer<typeof channelInput>;
