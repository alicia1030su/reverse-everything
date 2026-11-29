export const NAMESPACE_RETRY_DELAYS_MS = Object.freeze([250, 500, 1000, 2000]);

export function isNamespaceUnavailable(result) {
  const details = [result?.error?.message, result?.stderr, result?.stdout].filter(Boolean).join('\n');
  return /bwrap:\s*Creating new namespace failed:\s*Resource temporarily unavailable/i.test(details);
}

export async function runWithNamespaceRetry(runAttempt, { maxRetries = NAMESPACE_RETRY_DELAYS_MS.length, onRetry } = {}) {
  let retries = 0;
  while (true) {
    const result = await runAttempt();
    if (!isNamespaceUnavailable(result) || retries >= maxRetries) return { ...result, namespaceRetries: retries };
    retries += 1;
    if (onRetry) await onRetry({ retry: retries, result });
    const delay = NAMESPACE_RETRY_DELAYS_MS[Math.min(retries - 1, NAMESPACE_RETRY_DELAYS_MS.length - 1)];
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}
