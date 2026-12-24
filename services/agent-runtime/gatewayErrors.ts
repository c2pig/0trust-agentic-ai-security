/** The gateway and the ERP server scale to zero, so a call may have to wait for a cold start. */
export const GATEWAY_TIMEOUT_MS = 20_000;

export const GATEWAY_UNAVAILABLE_CODE = 'MCP_GATEWAY_UNAVAILABLE';
export const GATEWAY_UNAVAILABLE_MESSAGE =
  'The security gateway did not answer in time. It may still be waking up after an idle period. Try again in a few seconds.';

/** The remote gateway did not return a decision, so there is no allow or block result to show. */
export class GatewayUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(GATEWAY_UNAVAILABLE_MESSAGE, { cause });
    this.name = 'GatewayUnavailableError';
  }
}
