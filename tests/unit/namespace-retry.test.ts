import { describe, expect, it } from 'vitest';
import { isNamespaceUnavailable, runWithNamespaceRetry } from '../../scripts/namespace-retry.mjs';

const namespaceError = {
  status: 1,
  stdout: '',
  stderr: '/usr/bin/prlimit failed: bwrap: Creating new namespace failed: Resource temporarily unavailable\n',
};

describe('blind sandbox namespace retry', () => {
  it('recognizes only bubblewrap namespace exhaustion as retryable', () => {
    expect(isNamespaceUnavailable(namespaceError)).toBe(true);
    expect(isNamespaceUnavailable({ status: 1, stderr: 'candidate compilation failed' })).toBe(false);
    expect(isNamespaceUnavailable({ status: 1, stderr: 'bwrap: permission denied' })).toBe(false);
  });

  it('retries transient namespace exhaustion and returns the successful result', async () => {
    let attempts = 0;
    const result = await runWithNamespaceRetry(async () => {
      attempts += 1;
      return attempts < 3 ? namespaceError : { status: 0, stdout: 'PASS 80\n', stderr: '' };
    }, { maxRetries: 3 });
    expect(attempts).toBe(3);
    expect(result.status).toBe(0);
    expect(result.namespaceRetries).toBe(2);
  });

  it('stops after the configured retry budget', async () => {
    let attempts = 0;
    const result = await runWithNamespaceRetry(async () => {
      attempts += 1;
      return namespaceError;
    }, { maxRetries: 1 });
    expect(attempts).toBe(2);
    expect(result.status).toBe(1);
    expect(result.namespaceRetries).toBe(1);
  });
});
