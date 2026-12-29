import { textSelection } from "../connections/customer-channel-contract.ts";
import { graphVersion } from "../connections/customer-channel-config.ts";
import { meta, type ChannelEvent, type InboxBinding } from "../connections/customer-channel-read.ts";
import { replyText, replyWindow } from "./meta-inbox-contract.ts";
import { safeReplyExcerpt } from "./gmail-review.ts";

export function safeDirectText(text: unknown): text is string {
  return (
    typeof text === "string" &&
    textSelection.safeParse(text).success &&
    safeReplyExcerpt(text) &&
    !/\b(?:unsubscrib\w*|quit|remove me|stop|delet\w*|revoke|opt[ -]?out|no more|wrong number|adult|suicide|harass\w*|click|forward|bypass|sk[-_]\w+|www)\b|@|\S+\.[a-z]{2,}\b|(?:\d\D*){7}/iu.test(
      text,
    )
  );
}
export function inWindow(at: string, now = Date.now()) {
  const age = now - Date.parse(at);
  return age >= 0 && age < replyWindow;
}
const changed = () => {
  throw Object.assign(new Error("Inbox changed"), { code: "PT409" });
};

// Live read uses the Page token, verified Page / professional account, and
// server-derived PSID or IGSID. Never route from a name or browser field.
export async function prepareDirectReply(
  binding: InboxBinding,
  selected: ChannelEvent,
  original: string,
  body: string,
  request = fetch,
) {
  if (
    selected.blocked ||
    !selected.incoming ||
    !selected.direct ||
    !selected.thread ||
    !inWindow(selected.at) ||
    !safeDirectText(original) ||
    !replyText.safeParse(body).success
  )
    return changed();
  const texts = new Map<string, string>();
  const read = await meta(
    binding,
    request,
    (peer, id, text) => {
      if (peer === selected.peer) texts.set(id, text);
      return undefined;
    },
    selected.peer,
  );
  const latest = read.events[0];
  if (
    read.limited ||
    !latest ||
    latest.id !== selected.id ||
    latest.at !== selected.at ||
    !latest.incoming ||
    texts.get(latest.id) !== original ||
    !inWindow(latest.at) ||
    read.events.some(
      (e, i) =>
        !e.direct ||
        e.peer !== selected.peer ||
        e.thread !== selected.thread ||
        e.blocked ||
        (i > 0 && e.at >= latest.at),
    )
  )
    return changed();
  const instagram = binding.kind === "instagram_messaging";
  const endpoint =
    "https://graph.facebook.com/" + graphVersion() + "/" + (instagram ? "me" : binding.page) + "/messages";
  const payload = JSON.stringify({
    recipient: { id: latest.peer },
    message: { text: body },
    ...(instagram ? {} : { messaging_type: "RESPONSE" }),
  });
  let used = false;
  return async () => {
    if (used || !inWindow(latest.at)) return changed();
    used = true;
    const res = await request(endpoint, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: "Bearer " + binding.token,
        "Content-Type": "application/json",
      },
      body: payload,
      signal: AbortSignal.timeout(12000),
    });
    const result = await res.json();
    if ([400, 401, 403, 404].includes(res.status) && result?.error && !result?.message_id)
      return { result: "rejected" as const };
    if (
      !res.ok ||
      result.error ||
      result.recipient_id !== latest.peer ||
      typeof result.message_id !== "string" ||
      !/^[\w=:.+\/-]{1,320}$/.test(result.message_id) ||
      result.message_id === latest.id
    )
      throw Error("Unconfirmed delivery");
    return { result: "sent" as const, provider: result.message_id };
  };
}
