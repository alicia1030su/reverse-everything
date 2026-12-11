#!/usr/bin/env node
/**
 * Build the macOS arm64 zip with Developer ID signing and notarization enabled.
 *
 * Signing is deliberately opt-in. The caller must provide a signing identity, team id and one
 * supported notarization credential pair. Missing credentials fail closed instead of silently
 * producing an unsigned artifact under a "signed" label.
 */
import { spawn } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const desktopDir = path.join(root, 'apps', 'desktop');

function requiredEnv(name) {
  const value = process.env[name];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing required signing environment variable: ${name}`);
  return value.trim();
}

function absolutePath(base, value) {
  return path.resolve(base, value);
}

export function signedMacConfig(baseConfig, env, baseDir = desktopDir) {
  const identity = env.RE_MACOS_SIGNING_IDENTITY;
  const teamId = env.APPLE_TEAM_ID;
  if (!identity) throw new Error('Missing required signing environment variable: RE_MACOS_SIGNING_IDENTITY');
  if (!teamId) throw new Error('Missing required signing environment variable: APPLE_TEAM_ID');

  const useApiKey = Boolean(env.APPLE_API_ISSUER?.trim() && env.APPLE_API_KEY?.trim());
  const useAppleId = Boolean(env.APPLE_ID?.trim() && env.APPLE_APP_SPECIFIC_PASSWORD?.trim());
  if (!useApiKey && !useAppleId) {
    throw new Error('Missing notarization credentials: provide APPLE_API_ISSUER+APPLE_API_KEY or APPLE_ID+APPLE_APP_SPECIFIC_PASSWORD');
  }

  const config = structuredClone(baseConfig);
  config.electronDist = absolutePath(baseDir, config.electronDist);
  config.directories = {
    ...config.directories,
    output: absolutePath(baseDir, config.directories.output),
    buildResources: absolutePath(baseDir, config.directories.buildResources),
  };
  for (const resource of config.extraResources ?? []) resource.from = absolutePath(baseDir, resource.from);

  config.mac = {
    ...config.mac,
    sign: true,
    identity,
    teamId,
    notarize: true,
    notarize: useApiKey
      ? { apiKey: env.APPLE_API_KEY.trim(), apiIssuer: env.APPLE_API_ISSUER.trim() }
      : { appleId: env.APPLE_ID.trim(), appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD.trim() },
  };
  return config;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...(options.env ?? {}) }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const collect = chunk => { output = (output + chunk.toString()).slice(-4 * 1024 * 1024); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(output) : reject(new Error(`Command failed (${code}): ${output.slice(-2000)}`)));
  });
}

export async function main() {
  const baseConfig = parse(await readFile(path.join(desktopDir, 'electron-builder.yml'), 'utf8'));
  const config = signedMacConfig(baseConfig, process.env);
  const generated = path.join(desktopDir, 'electron-builder.signed.generated.json');
  await mkdir(desktopDir, { recursive: true });
  await writeFile(generated, `${JSON.stringify(config, null, 2)}\n`);
  try {
    await run(process.execPath, [path.join(root, 'node_modules', 'electron-builder', 'cli.js'), '--config', 'electron-builder.signed.generated.json', '--mac', 'zip', '--arm64', '--publish', 'never'], {
      cwd: desktopDir,
      env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
    });
  } finally {
    await rm(generated, { force: true });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
}
