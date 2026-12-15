export function messageText(message) {
  if (typeof message?.content === 'string') return message.content.trim();
  if (typeof message?.content?.text === 'string') return message.content.text.trim();
  if (!Array.isArray(message?.content)) return '';
  return message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n').trim();
}

export function messageProvenance(message) {
  if (message?.role === 'user') {
    const text = messageText(message);
    if (/^<agent-message(?:\s[^>]*)?>[\s\S]*<\/agent-message>$/i.test(text)) return 'subagent';
    if (/^<(task-notification|system_notification|system_reminder)(?:\s[^>]*)?>[\s\S]*<\/\1>$/i.test(text)) return 'background';
    return 'user';
  }
  if (['assistant', 'system', 'tool'].includes(message?.role)) return message.role;
  return 'unknown';
}

export const isUserRequest = message => messageProvenance(message) === 'user';
