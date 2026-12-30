// Neither a verified platform ID nor a configured channel can contain control
// characters. Main-channel rows retain their old keys, including across upgrades.
const separator = '\u001f';

export function channelKey(chatId: string, topicId?: string): string {
  return topicId === undefined ? chatId : chatId + separator + topicId;
}

export function deliveryRoute(key: string, allowed: readonly string[]) {
  const [chatId, topicId, extra] = key.split(separator);
  if (!chatId || !allowed.includes(chatId) || topicId === '' || extra !== undefined) return null;
  return topicId === undefined ? { chatId } : { chatId, topicId };
}
