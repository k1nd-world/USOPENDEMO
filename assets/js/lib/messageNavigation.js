export const CHAT_ID = /^dm_[0-9a-f]{32}$/;
const HANDLE = /^[a-z][a-z0-9]{2,23}$/;

export const validMessageHandle = value => typeof value === "string" && HANDLE.test(value);

export function messagesSelection(search) {
  const query = new URLSearchParams(search);
  const chats = query.getAll("chat");
  const targets = query.getAll("to");
  if (!chats.length && !targets.length) return {};
  if (chats.length === 1 && !targets.length && CHAT_ID.test(chats[0])) return {chat:chats[0]};
  const handle = targets[0]?.toLowerCase();
  if (targets.length === 1 && !chats.length && validMessageHandle(handle)) return {to:handle};
  return null;
}

export function messagesHref(target) {
  const params = target ? new URLSearchParams(target).toString() : "";
  return params ? "/messages?" + params : "/messages";
}
