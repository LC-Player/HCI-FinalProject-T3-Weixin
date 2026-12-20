export function inboundMessageId(message, ownerId, seen) {
  if (message.from_user_id !== ownerId || message.message_type !== 1 || message.message_state !== 2) return null;
  const id = String(message.message_id ?? message.client_id ?? "");
  return id && !seen.has(id) ? id : null;
}
