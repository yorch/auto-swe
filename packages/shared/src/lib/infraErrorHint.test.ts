import { describe, expect, it } from 'vitest';
import { classifyInfraError } from './infraErrorHint.js';

describe('classifyInfraError', () => {
  it.each([
    ['connect ECONNREFUSED 127.0.0.1:2375', 'connection-refused'],
    ['Cannot connect to the Docker daemon at tcp://docker-socket-proxy:2375', 'connection-refused'],
    ['getaddrinfo ENOTFOUND temporal', 'dns'],
    ['dial tcp: lookup temporal: no such host', 'dns'],
    ['connect ETIMEDOUT 10.0.0.4:7233', 'timeout'],
    ['context deadline exceeded', 'timeout'],
    ['permission denied while trying to connect to the Docker socket', 'permission-denied'],
    ['403 Forbidden', 'permission-denied'],
    ['self-signed certificate in certificate chain', 'tls'],
    ['something odd happened', 'unknown'],
  ])('classifies %s as %s', (raw, kind) => {
    expect(classifyInfraError(raw)?.kind).toBe(kind);
  });

  it('prefers a TLS verdict over the connection words around it', () => {
    expect(classifyInfraError('TLS handshake timeout')?.kind).toBe('tls');
  });

  it('returns null for empty text and always gives a next step otherwise', () => {
    expect(classifyInfraError('  ')).toBeNull();
    expect(classifyInfraError(undefined)).toBeNull();
    expect(classifyInfraError('ECONNREFUSED')?.nextStep).toBeTruthy();
  });
});
