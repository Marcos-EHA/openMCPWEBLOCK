export class WebPromptDeliveryUnconfirmedError extends Error {
  readonly delivery = 'unconfirmed'

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WebPromptDeliveryUnconfirmedError'
  }
}

export function isWebPromptDeliveryUnconfirmedError(
  error: unknown,
): error is WebPromptDeliveryUnconfirmedError {
  return error instanceof WebPromptDeliveryUnconfirmedError
}
