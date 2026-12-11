import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyCodesign, classifyNotarization } from '../../scripts/lib/macos-signature.mjs';
import { signedMacConfig } from '../../scripts/package-macos-signed.mjs';

describe('macOS signature classifiers', () => {
  it('fails closed on unreadable codesign output', () => {
    expect(classifyCodesign('', 1)).toBe('INVALID');
    expect(classifyCodesign('ambiguous output', 0)).toBe('INVALID');
  });

  it('recognizes explicit unsigned and ad-hoc signatures', () => {
    expect(classifyCodesign('code object is not signed at all', 1)).toBe('UNSIGNED');
    expect(classifyCodesign('Authority=ad-hoc', 0)).toBe('UNSIGNED');
  });

  it('requires a captured authority or team for a signed result', () => {
    expect(classifyCodesign('Authority=Developer ID Application: Example\nTeamIdentifier=EXAMPLE', 0)).toBe('SIGNED_AND_VALID');
  });

  it('accepts notarization only when Gatekeeper explicitly accepts', () => {
    expect(classifyNotarization('/Applications/Example.app: accepted', 0)).toEqual({ status: 'VERIFIED', assessment: 'ACCEPTED' });
    expect(classifyNotarization('rejected', 1)).toEqual({ status: 'BLOCKED', assessment: 'REJECTED', reasonCode: 'NOTARIZATION_REJECTED' });
    expect(classifyNotarization('', 1).status).toBe('UNVERIFIED');
    expect(classifyNotarization('', null).status).toBe('BLOCKED');
  });
});

describe('signed macOS packaging configuration', () => {
  const base = {
    electronDist: '../../node_modules/electron/dist',
    directories: { output: '../../dist/desktop', buildResources: 'build' },
    extraResources: [{ from: '../../apps/api/dist', to: 'apps/api/dist' }],
    mac: { sign: false },
  };

  it('fails closed when signing or notarization credentials are missing', () => {
    expect(() => signedMacConfig(base, {})).toThrow(/RE_MACOS_SIGNING_IDENTITY/);
    expect(() => signedMacConfig(base, { RE_MACOS_SIGNING_IDENTITY: 'ID', APPLE_TEAM_ID: 'TEAM' })).toThrow(/notarization credentials/);
  });

  it('enables signing and notarization with absolute resource paths', () => {
    const config = signedMacConfig(base, {
      RE_MACOS_SIGNING_IDENTITY: 'Developer ID Application: Example',
      APPLE_TEAM_ID: 'TEAM123456',
      APPLE_API_ISSUER: 'issuer',
      APPLE_API_KEY: 'key',
    }, path.resolve('apps/desktop'));
    expect(config.mac.sign).toBe(true);
    expect(config.mac.notarize).toEqual({ apiKey: 'key', apiIssuer: 'issuer' });
    expect(path.isAbsolute(config.electronDist)).toBe(true);
    expect(path.isAbsolute(config.directories.output)).toBe(true);
    expect(path.isAbsolute(config.extraResources[0].from)).toBe(true);
  });
});
