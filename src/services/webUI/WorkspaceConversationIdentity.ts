export function isProvisionalConversationId(id: string): boolean {
  return id === 'main' || id === 'new'
}

export function shouldMoveExchangeToActiveConversation(
  storedConversationId: string,
  activeConversationId: string,
): boolean {
  return activeConversationId.trim() !== '' &&
    activeConversationId !== storedConversationId &&
    !isProvisionalConversationId(activeConversationId) &&
    isProvisionalConversationId(storedConversationId)
}
