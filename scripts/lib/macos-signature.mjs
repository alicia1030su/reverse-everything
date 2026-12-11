/**
 * Pure classifiers for macOS codesign and notarization verifier output.
 *
 * The functions deliberately fail closed: an unreadable or ambiguous verifier result is never
 * promoted to SIGNED_AND_VALID or VERIFIED notarization.
 */

export function classifyCodesign(output, exitCode) {
  const lower = String(output ?? '').toLowerCase();
  if (/not signed at all|adhoc|ad-hoc/.test(lower)) return 'UNSIGNED';
  if (exitCode !== 0) return 'INVALID';
  if (/authority=|teamidentifier=/.test(lower)) return 'SIGNED_AND_VALID';
  return 'INVALID';
}

export function classifyNotarization(output, exitCode) {
  const lower = String(output ?? '').toLowerCase();
  if (exitCode === 0 && /\baccepted\b/.test(lower)) {
    return { status: 'VERIFIED', assessment: 'ACCEPTED' };
  }
  if (/\brejected\b/.test(lower)) {
    return { status: 'BLOCKED', assessment: 'REJECTED', reasonCode: 'NOTARIZATION_REJECTED' };
  }
  if (exitCode === null || exitCode === undefined) {
    return { status: 'BLOCKED', assessment: 'UNKNOWN', reasonCode: 'NOTARIZATION_PROBE_UNAVAILABLE' };
  }
  return { status: 'UNVERIFIED', assessment: 'UNKNOWN', reasonCode: 'NOTARIZATION_ASSESSMENT_INCONCLUSIVE' };
}
