import { getMetaOAuthClient } from "../env.ts";

export type MetaChannel = "instagram_messaging" | "facebook_messenger";
export function graphVersion() {
  return process.env.META_GRAPH_VERSION || "v24.0";
}
export function inboxClient() {
  const clientId = process.env.META_INBOX_APP_ID?.trim(),
    clientSecret = process.env.META_INBOX_APP_SECRET?.trim();
  if (process.env.META_INBOX_APP_ID !== undefined || process.env.META_INBOX_APP_SECRET !== undefined)
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  return getMetaOAuthClient();
}
export function inboxConfig(kind: MetaChannel) {
  return (
    kind === "instagram_messaging"
      ? process.env.META_INSTAGRAM_INBOX_CONFIG_ID
      : process.env.META_PAGE_INBOX_CONFIG_ID
  )?.trim();
}
export function inboxScopes(kind: MetaChannel) {
  return [
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_metadata",
    ...(kind === "instagram_messaging" ? ["instagram_basic", "instagram_manage_messages"] : ["pages_messaging"]),
  ];
}
export function metaChannelReady(kind: MetaChannel) {
  const enabled =
    kind === "instagram_messaging"
      ? process.env.META_INSTAGRAM_INBOX_ENABLED
      : process.env.META_PAGE_INBOX_ENABLED;
  const client = inboxClient(),
    config = inboxConfig(kind);
  return (
    enabled === "true" &&
    (!config || /^\d{1,30}$/.test(config)) &&
    !!client &&
    /^\d+$/.test(client.clientId) &&
    /^v\d{2}\.0$/.test(graphVersion())
  );
}
