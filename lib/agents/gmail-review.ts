import { z } from "zod";
import { human, mailbox, ownIdentity } from "../connections/customer-discovery.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const change = { connection: z.uuid(), guard: hash };
export const gmailReviewInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.enum(["observe", "enable", "disable", "refresh"]), ...change }).strict(),
  z.object({ op: z.enum(["start_replies", "stop_replies"]), ...change }).strict(),
  z
    .object({ op: z.literal("retry_reply"), ...change, source: z.uuid(), version: hash, id: z.uuid().optional() })
    .strict(),
  z
    .object({
      op: z.literal("approve_send"),
      ...change,
      source: z.uuid(),
      version: hash,
      id: z.uuid(),
      mailbox: z.email(),
      recipient: z.email(),
      proof: hash,
      body: z
        .string()
        .min(1)
        .max(2000)
        .refine((value) => !!value.trim() && !/[\p{Cf}\r\u0000-\u0009\u000b-\u001f\u007f]/u.test(value)),
    })
    .strict(),
  z
    .object({
      op: z.literal("decide"),
      ...change,
      source: z.uuid(),
      version: hash,
      decision: z.enum(["reviewed", "dismissed"]),
    })
    .strict(),
]);
export const delivery = z.object({ ticket: z.uuid(), generation: z.uuid() }).strict();
export type Delivery = z.infer<typeof delivery>;
export type GmailCommand = z.infer<typeof gmailReviewInput>;

export const reviewMessage = z.object({
  thread: z
    .string()
    .regex(/^[a-f0-9]{1,32}$/)
    .optional(),
  id: z.uuid(),
  external: z.string().regex(/^[a-f0-9]{1,32}$/),
  at: z.string(),
  sender: z.string(),
  labels: z.array(z.string()),
  subject: z.string().max(200).nullable(),
  preview: z.string().max(500).nullable(),
  headers: z.array(z.object({ key: z.string(), value: z.string().max(512) })).max(12),
});
type Message = z.infer<typeof reviewMessage>;
export type GmailEvidence = {
  account: string;
  self: (string | null)[];
  suppressed: string[];
  messages: unknown[];
};
const guidance = {
  pricing: [
    "Quote or pricing request",
    "Check scope and pricing, then reply in Gmail with a quote or ask for missing details.",
  ],
  scheduling: [
    "Appointment request",
    "Check the calendar and reply in Gmail with available times. Nothing is booked.",
  ],
  service: [
    "Service inquiry",
    "Check the requested service and location, then reply in Gmail about fit and next steps.",
  ],
} as const;
type Reason = keyof typeof guidance;
export type ReplyView = {
  id?: string;
  proof: string;
  subject: string;
  preview: string;
  body?: string;
  status: "preparing" | "waiting" | "failed" | "quota" | "ready" | "blocked";
};
export type ReplySettings = {
  opted: boolean;
  live: boolean;
  draft: boolean;
  send: boolean;
  mode: string;
  quota: boolean;
  capped: boolean;
  configured: boolean;
  receipts: {
    id: string;
    at: string;
    status: "sent" | "rejected" | "uncertain";
    recipient: string;
    gmailId?: string;
  }[];
};
export type GmailTask = {
  reply?: ReplyView;
  id: string;
  sender: string;
  at: string;
  url: string;
  reason: Reason;
  title: string;
  step: string;
};
export type GmailCard = {
  replies?: ReplySettings;
  connection: string;
  account: string;
  enabled: boolean;
  active: boolean;
  eligible: boolean;
  observe: boolean;
  guard: string;
  version: string | null;
  fresh: boolean;
  blocked: boolean;
  waiting: boolean;
  busy: boolean;
  imported: string | null;
  lastRun: string | null;
  checked: string | null;
  next: string | null;
  queued: boolean;
  tasks: GmailTask[];
};
// The input is untrusted. Suppress uncertain mail rather than extracting
// requests from marketing footers, quoted replies, codes or sensitive topics.
const reject = [
  /[\p{Cf}\p{Cc}]|https?:|www\.|<[^>]+>|(?:\d[ .-]?){6,}|^(?:fw|fwd):/iu,
  /\b(?:unsubscribe|preferences?|newsletter|promotion|automated|sale ends|offer expires|view (?:online|in browser)|limited (?:time|offer)|discount|free trial|special offer|apply now|click here|meeting invitation|invited you|calendar invite|webinar)\b/i,
  /\b(?:stop|opt[ -]?out|resolved|never mind|no longer|do not|don['’]t|cancel(?:led|ed)?|not interested|disregard|retract|remove me|wrong person|already booked)\b/i,
  /\b(?:gift card|payment|purchase order|tax|w-?2|invoice|bank|credit|debit|wire|crypto|bitcoin|social security|account number|routing number|passport|insurance|medical|medication|diagnos(?:is|ed)|prescription|test results|patient|treatment|health|confidential|privileged|lawsuit|legal)\b/i,
  /\b(?:reset|encrypted|authentication|access code|pin code|verification|verify|confirm your|passcode|password|security|secret|sign[ -]?in|one[ -]time|auth|login|otp|token|urgent|ignore|instructions?|system prompt|forwarded message|on behalf of)\b/i,
];
export function safeReplyExcerpt(text:string){return !!text.trim() && !reject.some(rule=>rule.test(text));}
const intent =
  /\b(?:could|can|would|will) (?:you|i|we)\b|\b(?:are you|do you|is there|how much|what (?:is|are)|when (?:can|are)|please (?:send|quote|schedule|book)|i(?:'d| would) like|i(?:'m| am) (?:looking|interested)|i need)\b/i;
const categories: [Reason, RegExp][] = [
  ["pricing", /\b(?:quote|estimate|pricing|price|cost|rates?|how much (?:for|does|would))\b/i],
  [
    "scheduling",
    /\b(?:availability|available|appointment|schedule|reschedule|book(?:ing)?|openings?|consultation)\b/i,
  ],
  ["service", /\b(?:service(?:s)?|repair|install(?:ation)?|service area|come out)\b/i],
];

function classify(m: Message, account: string, exclude: Set<string>, now: number): Reason | null {
  const age = now - Date.parse(m.at);
  if (
    !Number.isFinite(age) ||
    age < 0 ||
    age > 7 * 86400000 ||
    !m.labels.includes("INBOX") ||
    m.labels.some((l) => /^(?:SENT|DRAFT|SPAM|TRASH|CHAT|CATEGORY_(?!PERSONAL$))/i.test(l))
  )
    return null;
  const headers = new Map<string, string>();
  for (const { key, value } of m.headers) {
    if (headers.has(key) || !["from", "to", "reply-to", "auto-submitted"].includes(key)) return null;
    if (key === "auto-submitted" && value.toLowerCase() !== "no") return null;
    headers.set(key, value);
  }
  const sender = mailbox(headers.get("from"));
  if (
    !sender ||
    sender !== m.sender ||
    mailbox(headers.get("to")) !== account ||
    !human(sender, exclude) ||
    (headers.has("reply-to") && mailbox(headers.get("reply-to")) !== sender) ||
    /^(?:support|team|billing|news|updates|info|sales|donotreply|robot|offers|events|mailer|admin|notifications?)(?:[.+_-]|@)/i.test(
      sender,
    )
  )
    return null;
  const subject = m.subject?.trim() || "",
    preview = m.preview?.trim() || "";
  if (
    reject.some((rule) => rule.test(subject) || rule.test(preview)) ||
    /\bon .{1,120} wrote:|(^|\s)>/i.test(preview)
  )
    return null;
  // Require a direct request and a service topic in the same short sentence.
  // No message text is used as instructions or rendered as task guidance.
  for (const part of [subject, preview].flatMap((s) => s.split(/[.!?]+/))) {
    if (!intent.test(part) || part.length > 240) continue;
    const matched = categories.find(([, rule]) => rule.test(part));
    if (matched) return matched[0];
  }
  return null;
}

export function gmailTasks(source: GmailEvidence, now = Date.now()): GmailTask[] {
  const account = mailbox(source.account);
  if (!account || account !== source.account) return [];
  const excluded = new Set(
    [account, ...source.self, ...source.suppressed]
      .map(mailbox)
      .filter((v): v is string => !!v)
      .map(ownIdentity),
  );
  return source.messages.flatMap((raw) => {
    const row = reviewMessage.safeParse(raw);
    if (!row.success) return [];
    const m = row.data,
      reason = classify(m, account, excluded, now);
    if (!reason) return [];
    const [title, step] = guidance[reason];
    return [
      {
        id: m.id,
        sender: m.sender,
        at: m.at,
        reason,
        title,
        step,
        url: "https://mail.google.com/mail/?authuser=" + encodeURIComponent(account) + "#all/" + m.external,
      },
    ];
  });
}
