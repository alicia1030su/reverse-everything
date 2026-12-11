export const COMPATIBILITY_SCHEMA_VERSION = 1 as const;
export type CompatibilityStatus = 'VERIFIED' | 'PARTIAL' | 'UNVERIFIED' | 'BLOCKED' | 'UNSUPPORTED';
export type SignatureStatus = 'SIGNED_AND_VALID' | 'UNSIGNED' | 'INVALID';
export type NotarizationStatus = 'VERIFIED' | 'UNVERIFIED' | 'BLOCKED';
export type NotarizationAssessment = 'ACCEPTED' | 'REJECTED' | 'NOT_RUN' | 'UNKNOWN';
export type CompatibilityCategory = 'desktop' | 'game-client' | 'physical-device' | 'platform';
export interface CompatibilityEvidenceRef { path: string; sha256: string; kind: 'log' | 'screenshot' | 'report' | 'signature-output' | 'notarization-output' | 'test-result' }
export interface CompatibilityNotarization {
  status: NotarizationStatus;
  assessment: NotarizationAssessment;
  stapled: boolean;
  ticketId: string | null;
  reasonCode?: string;
  evidence: CompatibilityEvidenceRef[];
}
export interface CompatibilityCheck { id: string; required: boolean; result: 'PASSED' | 'FAILED' | 'NOT_RUN' | 'BLOCKED'; steps: string[]; evidence: CompatibilityEvidenceRef[] }
export interface CompatibilityCase {
  id: string; category: CompatibilityCategory;
  subject: { kind: 'product' | 'open-source-client' | 'commercial-client' | 'physical-device'; name: string; version: string; commit?: string; sha256: string | null; license?: string };
  scope: { platform: string; arch: string; claim: string };
  authorization: { id: string; scope: string; expiresAt?: string };
  status: CompatibilityStatus; reasonCode?: string; limitations: string[]; checks: CompatibilityCheck[];
  signature?: { status: SignatureStatus | null; verificationStatus: 'VERIFIED' | 'UNVERIFIED' | 'BLOCKED'; signer?: string; evidence: CompatibilityEvidenceRef[] };
  notarization?: CompatibilityNotarization;
  provenance: { productVersion: string; commit: string; runId: string; runner: string; startedAt: string; finishedAt: string };
}
export interface CompatibilityMatrix {
  schemaVersion: typeof COMPATIBILITY_SCHEMA_VERSION; productVersion: string; commit: string;
  cases: CompatibilityCase[];
  summary: Record<CompatibilityStatus, number>;
  signatures: Record<SignatureStatus, number>;
}

const STATUSES: CompatibilityStatus[] = ['VERIFIED','PARTIAL','UNVERIFIED','BLOCKED','UNSUPPORTED'];
const SIGNATURES: SignatureStatus[] = ['SIGNED_AND_VALID','UNSIGNED','INVALID'];
const safeRelativePath = (value: string): boolean => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\\') && !value.startsWith('/') && !value.split('/').some(part => part === '..' || part === '');
const sha = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);

export function validateCompatibilityMatrix(value: unknown): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['Compatibility matrix must be an object'];
  const matrix = value as CompatibilityMatrix;
  if (matrix.schemaVersion !== COMPATIBILITY_SCHEMA_VERSION) errors.push('Unsupported compatibility schemaVersion');
  if (typeof matrix.productVersion !== 'string' || !matrix.productVersion || matrix.productVersion.length > 80) errors.push('productVersion is invalid');
  if (typeof matrix.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(matrix.commit)) errors.push('Matrix commit is invalid');
  if (!Array.isArray(matrix.cases) || matrix.cases.length > 1000) return [...errors, 'cases must be a bounded array'];
  const ids = new Set<string>(); const summary: Record<CompatibilityStatus, number> = { VERIFIED: 0, PARTIAL: 0, UNVERIFIED: 0, BLOCKED: 0, UNSUPPORTED: 0 };
  const signatures: Record<SignatureStatus, number> = { SIGNED_AND_VALID: 0, UNSIGNED: 0, INVALID: 0 };
  for (const [index, item] of matrix.cases.entries()) {
    const label = `cases[${index}]`; const itemErrors: string[] = [];
    if (!item || typeof item !== 'object') { errors.push(`${label} must be an object`); continue; }
    if (typeof item.id !== 'string' || !item.id || item.id.length > 160 || ids.has(item.id)) itemErrors.push('id is invalid or duplicated'); else ids.add(item.id);
    if (!['desktop','game-client','physical-device','platform'].includes(item.category)) itemErrors.push('category is invalid');
    if (!STATUSES.includes(item.status)) itemErrors.push('status is invalid'); else summary[item.status]++;
    if (!item.subject || !['product','open-source-client','commercial-client','physical-device'].includes(item.subject.kind) || typeof item.subject.name !== 'string' || !item.subject.name || typeof item.subject.version !== 'string' || !item.subject.version || (item.subject.sha256 !== null && !sha(item.subject.sha256))) itemErrors.push('subject identity is incomplete');
    if (typeof item.subject?.sha256 === 'string' && /^0{64}$/i.test(item.subject.sha256)) itemErrors.push('subject hash must not be a placeholder');
    if (item.subject?.commit !== undefined && (typeof item.subject.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(item.subject.commit))) itemErrors.push('subject commit is invalid');
    if (!item.scope || typeof item.scope.platform !== 'string' || !item.scope.platform || typeof item.scope.arch !== 'string' || !item.scope.arch || typeof item.scope.claim !== 'string' || !item.scope.claim) itemErrors.push('scope is incomplete');
    if (!item.authorization || typeof item.authorization.id !== 'string' || !item.authorization.id || typeof item.authorization.scope !== 'string' || !item.authorization.scope) itemErrors.push('authorization is incomplete');
    if ((item.status === 'BLOCKED' || item.status === 'UNSUPPORTED') && (typeof item.reasonCode !== 'string' || !item.reasonCode)) itemErrors.push('reasonCode is required');
    if (!Array.isArray(item.limitations) || item.limitations.some(entry => typeof entry !== 'string' || entry.length > 2000)) itemErrors.push('limitations are invalid');
    if (!Array.isArray(item.checks) || item.checks.length > 256) itemErrors.push('checks are invalid');
    const passed: CompatibilityCheck[] = [];
    for (const check of item.checks ?? []) {
      if (!check || typeof check.id !== 'string' || !check.id || !['PASSED','FAILED','NOT_RUN','BLOCKED'].includes(check.result) || typeof check.required !== 'boolean') { itemErrors.push('check shape is invalid'); continue; }
      if (!Array.isArray(check.steps) || check.steps.length === 0 || check.steps.some(step => typeof step !== 'string' || !step || step.length > 2000)) itemErrors.push(`check ${check.id} has no bounded steps`);
      if (!Array.isArray(check.evidence) || check.evidence.length > 64) { itemErrors.push(`check ${check.id} evidence is invalid`); continue; }
      for (const evidence of check.evidence) if (!evidence || !safeRelativePath(evidence.path) || !sha(evidence.sha256) || !['log','screenshot','report','signature-output','test-result'].includes(evidence.kind)) itemErrors.push(`check ${check.id} has invalid evidence`);
      if (check.result === 'PASSED') { passed.push(check); if (check.evidence.length === 0) itemErrors.push(`passed check ${check.id} lacks evidence`); }
    }
    if (item.status === 'VERIFIED') {
      if (typeof item.subject?.sha256 !== 'string' || /^0{64}$/i.test(item.subject.sha256)) itemErrors.push('VERIFIED requires a real subject hash, not a placeholder');
      if (!item.authorization?.id || /^(pending|not-provided)/i.test(item.authorization.id)) itemErrors.push('VERIFIED requires a resolved authorization id');
      const required = (item.checks ?? []).filter(check => check.required);
      if (required.length === 0 || required.some(check => check.result !== 'PASSED')) itemErrors.push('VERIFIED requires every required check to pass');
      if (passed.length === 0) itemErrors.push('VERIFIED requires passed evidence');
    }
    if (item.status === 'PARTIAL' && passed.length === 0) itemErrors.push('PARTIAL requires at least one passed check');
    if (!item.provenance || item.provenance.productVersion !== matrix.productVersion || item.provenance.commit !== matrix.commit || typeof item.provenance.runId !== 'string' || !item.provenance.runId || typeof item.provenance.runner !== 'string' || !item.provenance.runner || !Number.isFinite(Date.parse(item.provenance.startedAt)) || !Number.isFinite(Date.parse(item.provenance.finishedAt)) || Date.parse(item.provenance.finishedAt) < Date.parse(item.provenance.startedAt)) itemErrors.push('provenance is incomplete or bound to another build');
    if (item.signature) {
      if (item.signature.status !== null && !SIGNATURES.includes(item.signature.status)) itemErrors.push('signature status is invalid');
      if (item.signature.status !== null) signatures[item.signature.status]++;
      if (!['VERIFIED','UNVERIFIED','BLOCKED'].includes(item.signature.verificationStatus)) itemErrors.push('signature verificationStatus is invalid');
      if (item.signature.status === 'SIGNED_AND_VALID' && (item.signature.verificationStatus !== 'VERIFIED' || !item.signature.signer || item.signature.evidence.length === 0)) itemErrors.push('SIGNED_AND_VALID requires verified signer evidence');
      if (item.signature.status === 'UNSIGNED' && (item.signature.verificationStatus !== 'VERIFIED' || item.signature.evidence.length === 0)) itemErrors.push('UNSIGNED requires platform verifier evidence');
      if (item.signature.status === 'INVALID' && (item.signature.verificationStatus !== 'VERIFIED' || item.signature.evidence.length === 0)) itemErrors.push('INVALID requires completed verifier evidence');
      if (!Array.isArray(item.signature.evidence) || item.signature.evidence.some(evidence => !evidence || !safeRelativePath(evidence.path) || !sha(evidence.sha256) || evidence.kind !== 'signature-output')) itemErrors.push('signature evidence is invalid');
    }
    if (item.notarization !== undefined) {
      const notarization = item.notarization;
      if (!notarization || typeof notarization !== 'object') itemErrors.push('notarization is invalid');
      else {
        if (!['VERIFIED','UNVERIFIED','BLOCKED'].includes(notarization.status)) itemErrors.push('notarization status is invalid');
        if (!['ACCEPTED','REJECTED','NOT_RUN','UNKNOWN'].includes(notarization.assessment)) itemErrors.push('notarization assessment is invalid');
        if (typeof notarization.stapled !== 'boolean') itemErrors.push('notarization stapled flag is invalid');
        if (notarization.ticketId !== null && (typeof notarization.ticketId !== 'string' || !notarization.ticketId || notarization.ticketId.length > 200)) itemErrors.push('notarization ticketId is invalid');
        if (notarization.status !== 'VERIFIED' && (typeof notarization.reasonCode !== 'string' || !notarization.reasonCode)) itemErrors.push('non-VERIFIED notarization requires reasonCode');
        if (notarization.status === 'VERIFIED' && (notarization.assessment !== 'ACCEPTED' || !Array.isArray(notarization.evidence) || notarization.evidence.length === 0)) itemErrors.push('VERIFIED notarization requires an accepted assessment and evidence');
        if (!Array.isArray(notarization.evidence) || notarization.evidence.some(evidence => !evidence || !safeRelativePath(evidence.path) || !sha(evidence.sha256) || evidence.kind !== 'notarization-output')) itemErrors.push('notarization evidence is invalid');
      }
    }
    errors.push(...itemErrors.map(error => `${label}: ${error}`));
  }
  for (const status of STATUSES) if (matrix.summary?.[status] !== summary[status]) errors.push(`summary.${status} does not match cases`);
  for (const status of SIGNATURES) if (matrix.signatures?.[status] !== signatures[status]) errors.push(`signatures.${status} does not match cases`);
  return errors;
}
