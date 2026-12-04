export const ownerDisplayName = 'owner';

const mentionPattern = /@([\p{L}\p{N}._-]+(?:\/[\p{L}\p{N}._-]+)*)/gu;
const peerBoardWakeLimit = 3;

export function extractBoardMentions(text, explicitMentions) {
  const found = new Set(typeof text === 'string' ? Array.from(text.matchAll(mentionPattern), match => match[1]) : []);
  for (const item of Array.isArray(explicitMentions) ? explicitMentions : []) {
    if (typeof item === 'string' && item.trim()) found.add(item.trim().replace(/^@/, ''));
  }
  return [...found];
}

export function resolveBoardMention(mention, candidates, pathOf) {
  const byPath = candidates.filter(record => pathOf(record) === mention);
  const matches = byPath.length ? byPath : candidates.filter(record => record.name === mention);
  return matches.length === 1 ? matches[0] : undefined;
}

export function nextPeerBoardWake(previous, { authorId, targetId, isPeer, reset = false }) {
  const state = reset ? null : previous;
  if (!isPeer || authorId === targetId) return { wake: true, state };
  if (state?.rounds > peerBoardWakeLimit) return { wake: false, state };

  const rounds = state && state.lastAuthorId !== authorId ? state.rounds + 1 : 1;
  return { wake: rounds <= peerBoardWakeLimit, state: { lastAuthorId: authorId, rounds } };
}

export function boardPrompt(author, message) {
  return `[团队黑板点名 · 来自 ${author}]\n${message}\n\n仅在收到明确提问或接口变更必须同步时，用 futureaide_board 的 message 参数回帖。纯确认或待命时禁止礼貌互相 @。原任务未完成时继续原任务。原任务已结案且无需回复时，结束待命。`;
}

export function isDescendant(store, record, ancestorId) {
  const seen = new Set();
  for (let next = record; next?.parentAgentId && !seen.has(next.agentId); next = store.get(next.parentAgentId)) {
    if (next.parentAgentId === ancestorId) return true;
    seen.add(next.agentId);
  }
  return false;
}
