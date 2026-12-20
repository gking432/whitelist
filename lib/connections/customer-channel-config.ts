import { getMetaOAuthClient } from "../env.ts";

export type MetaChannel = "instagram_messaging" | "facebook_messenger";
export function graphVersion() { return process.env.META_GRAPH_VERSION || "v24.0"; }
export function metaChannelReady(kind: MetaChannel) {
  const enabled = kind === "instagram_messaging" ? process.env.META_INSTAGRAM_INBOX_ENABLED : process.env.META_PAGE_INBOX_ENABLED;
  const client = getMetaOAuthClient();
  return enabled === "true" && !!client && /^\d+$/.test(client.clientId) && /^v\d{2}\.0$/.test(graphVersion());
}
