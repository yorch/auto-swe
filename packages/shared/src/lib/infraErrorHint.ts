/**
 * Turn the raw error text of an infrastructure probe (Docker, Temporal, the egress proxy) into a
 * short plain message with a next step. The raw text stays available to the caller for a
 * "Details" disclosure; this only classifies, it never hides.
 */

export type InfraErrorKind =
  | 'connection-refused'
  | 'dns'
  | 'timeout'
  | 'permission-denied'
  | 'tls'
  | 'unknown';

export interface InfraErrorHint {
  kind: InfraErrorKind;
  /** One short sentence saying what went wrong. */
  message: string;
  /** One short sentence saying what to do about it. */
  nextStep: string;
}

const RULES: { kind: Exclude<InfraErrorKind, 'unknown'>; test: RegExp; hint: InfraErrorHint }[] = [
  {
    hint: {
      kind: 'tls',
      message: 'A secure connection could not be verified.',
      nextStep:
        'Check the certificate on the target service and that the worker trusts its certificate authority.',
    },
    kind: 'tls',
    test: /\b(?:certificate|cert_|x509|self[- ]signed|ssl|tls|handshake|unable to verify)\b|ERR_TLS|DEPTH_ZERO/i,
  },
  {
    hint: {
      kind: 'dns',
      message: 'The service name could not be resolved.',
      nextStep: 'Check the hostname in the configuration and that the worker can reach DNS.',
    },
    kind: 'dns',
    test: /ENOTFOUND|EAI_AGAIN|getaddrinfo|no such host|name or service not known|could not resolve|dns/i,
  },
  {
    hint: {
      kind: 'connection-refused',
      message: 'The service is not accepting connections.',
      nextStep: 'Check that the service is running and that the address and port are correct.',
    },
    kind: 'connection-refused',
    test: /ECONNREFUSED|connection refused|cannot connect to the docker daemon|ECONNRESET|connection reset/i,
  },
  {
    hint: {
      kind: 'timeout',
      message: 'The service did not answer in time.',
      nextStep: 'Check that the service is healthy and reachable, then try again.',
    },
    kind: 'timeout',
    test: /ETIMEDOUT|timed? ?out|deadline exceeded|ESOCKETTIMEDOUT|context deadline/i,
  },
  {
    hint: {
      kind: 'permission-denied',
      message: 'The worker is not permitted to do this.',
      nextStep:
        'Check the worker’s permissions on the Docker socket proxy or cluster, and that the operation is allowed.',
    },
    kind: 'permission-denied',
    test: /EACCES|EPERM|permission denied|forbidden|\b403\b|operation not permitted|not allowed/i,
  },
];

/** Classify raw probe text; null when the text is empty. Unrecognised text yields `unknown`. */
export function classifyInfraError(raw: string | null | undefined): InfraErrorHint | null {
  const text = raw?.trim();
  if (!text) {
    return null;
  }
  for (const rule of RULES) {
    if (rule.test.test(text)) {
      return rule.hint;
    }
  }
  return {
    kind: 'unknown',
    message: 'The check failed for a reason the platform does not recognise.',
    nextStep: 'Open Details for the full message and check the worker logs.',
  };
}
