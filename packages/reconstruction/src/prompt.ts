import type { CandidateRequest } from './types.js';

export function buildPrompt(request: CandidateRequest): string {
  const base = `Reconstruct the authorized function from the supplied static evidence and public ABI contract. Return standalone C source exporting exactly the declared symbol and signature. Preserve integer width, signedness, floating point behavior, byte order, buffer writes, state changes, return status and error paths. Do not use external libraries, process execution, file access or network. The verifier adapter and hidden vectors are not available to you.\n\nPublic contract:\n${JSON.stringify(request.contract, null, 2)}\n\nStatic evidence:\n${JSON.stringify(request.evidence, null, 2)}`;
  if (request.compilerDiagnostics) return `${base}\n\nThe previous candidate did not compile. Repair it using these diagnostics:\n${request.compilerDiagnostics.slice(0, 12_000)}\n\nPrevious candidate:\n${(request.previousSource ?? '').slice(0, 20_000)}`;
  if (request.previousSource) return `${base}\n\nThe previous candidate failed independent behavioral validation. Re-derive the implementation from static evidence. Hidden inputs and expected outputs are not disclosed.\n\nPrevious candidate:\n${request.previousSource.slice(0, 20_000)}`;
  return base;
}
