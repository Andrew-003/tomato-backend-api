export interface ErrorCodeMeta {
  status: number;
  httpName: string;
  defaultMessage: string;
}

export const ErrorCode = {
  VALIDATION_ERROR: { status: 400, httpName: 'BAD_REQUEST', defaultMessage: 'Invalid request payload' },
  MALFORMED_REQUEST: { status: 400, httpName: 'BAD_REQUEST', defaultMessage: 'Malformed request body' },
  INVALID_COORDINATES: { status: 400, httpName: 'BAD_REQUEST', defaultMessage: 'Latitude/longitude out of range' },
  UNAUTHORIZED: { status: 401, httpName: 'UNAUTHORIZED', defaultMessage: 'Authentication required' },
  INVALID_CREDENTIALS: { status: 401, httpName: 'UNAUTHORIZED', defaultMessage: 'Invalid email or password' },
  FORBIDDEN: { status: 403, httpName: 'FORBIDDEN', defaultMessage: 'You do not have permission to perform this action' },
  RESOURCE_NOT_FOUND: { status: 404, httpName: 'NOT_FOUND', defaultMessage: 'Requested resource not found' },
  ENDPOINT_DISABLED: { status: 404, httpName: 'NOT_FOUND', defaultMessage: 'This endpoint is disabled in the current environment' },
  INVALID_STATE_TRANSITION: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Order status transition is not allowed' },
  PAYMENT_REQUIRED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Payment must succeed before accepting the order' },
  IDEMPOTENCY_KEY_MISSING: { status: 400, httpName: 'BAD_REQUEST', defaultMessage: 'Idempotency-Key header is required' },
  IDEMPOTENCY_KEY_REUSED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Idempotency-Key was already used with a different request payload' },
  CONFLICT: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Resource conflict' },
  EMAIL_ALREADY_EXISTS: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Email is already registered' },
  OFFER_EXPIRED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'This offer has expired' },
  OFFER_ALREADY_ACCEPTED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'This offer is no longer available' },
  OFFER_NOT_AVAILABLE: { status: 409, httpName: 'CONFLICT', defaultMessage: 'This offer cannot be accepted' },
  ORDER_ALREADY_ASSIGNED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'This order is already assigned to a rider' },
  RIDER_CAPACITY_EXCEEDED: { status: 409, httpName: 'CONFLICT', defaultMessage: 'Rider has reached maximum active delivery capacity' },
  INVALID_WEBHOOK_SIGNATURE: { status: 401, httpName: 'UNAUTHORIZED', defaultMessage: 'Invalid or missing webhook signature' },
  WEBHOOK_TIMESTAMP_EXPIRED: { status: 401, httpName: 'UNAUTHORIZED', defaultMessage: 'Webhook timestamp outside allowed tolerance' },
  PAYMENT_AMOUNT_MISMATCH: { status: 400, httpName: 'BAD_REQUEST', defaultMessage: 'Payment amount does not match order total' },
  PAYLOAD_TOO_LARGE: { status: 413, httpName: 'PAYLOAD_TOO_LARGE', defaultMessage: 'Request body exceeds maximum allowed size' },
  SERVICE_UNAVAILABLE: { status: 503, httpName: 'SERVICE_UNAVAILABLE', defaultMessage: 'Service temporarily unavailable' },
  INTERNAL_ERROR: { status: 500, httpName: 'INTERNAL_SERVER_ERROR', defaultMessage: 'An unexpected error occurred' },
} as const satisfies Record<string, ErrorCodeMeta>;

export type ErrorCodeKey = keyof typeof ErrorCode;

export class ApiError extends Error {
  public readonly codeKey: ErrorCodeKey;
  public readonly meta: ErrorCodeMeta;

  constructor(codeKey: ErrorCodeKey, message?: string) {
    const meta = ErrorCode[codeKey];
    super(message ?? meta.defaultMessage);
    this.codeKey = codeKey;
    this.meta = meta;
    this.name = 'ApiError';
  }
}

export interface ErrorResponseBody {
  timestamp: string;
  status: number;
  error: string;
  code: ErrorCodeKey;
  message: string;
  path: string;
}

export function buildErrorResponse(codeKey: ErrorCodeKey, message: string | undefined, path: string): ErrorResponseBody {
  const meta = ErrorCode[codeKey];
  return {
    timestamp: new Date().toISOString(),
    status: meta.status,
    error: meta.httpName,
    code: codeKey,
    message: message ?? meta.defaultMessage,
    path,
  };
}
