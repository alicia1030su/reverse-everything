import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const launcher = 'scripts/ghidra-analyze-headless.mjs';
const version = (await readFile('VERSION', 'utf8')).trim();

function adapterLauncher(adapter: string) {
  return new URL('../../../../' + launcher, pathToFileURL(adapter));
}

describe('Ghidra release package layout', () => {
  it('places the launcher at the path resolved by the packaged server adapter', async () => {
    const source = await readFile('scripts/package-server.mjs', 'utf8');
    const serverAdapter = path.resolve('dist/release/server/packages/core/dist/adapters/ghidra.js');
    expect(adapterLauncher(serverAdapter).href).toBe(pathToFileURL(path.resolve('dist/release/server', launcher)).href);
    expect(source).toContain("path.join(root,'scripts/ghidra-analyze-headless.mjs')");
    expect(source).toContain("path.join(stage,'scripts/ghidra-analyze-headless.mjs')");
    expect(source).toContain("'packages/hardware'");
    expect(source).toContain("'packages/firmware'");
    expect(source).toContain("'packages/console'");
    expect(source).toContain("'packages/planner'");
    expect(source).toContain("'packages/program-ir'");
    expect(source).toContain("'packages/game-revival'");
    expect(source).toContain("'packages/language-matrix'");
    expect(source).toContain("'packages/algorithm-recovery'");
  });

  it('copies Autopilot into the standalone server and declares every direct workspace import', async () => {
    const source = await readFile('scripts/package-server.mjs', 'utf8');
    const apiPackage = JSON.parse(await readFile('apps/api/package.json', 'utf8')) as { dependencies: Record<string, string> };
    const apiSources = await readdir('apps/api/src', { recursive: true });
    expect(source).toContain("'packages/autopilot'");
    expect(source).toContain("'packages/program-ir'");
    expect(source).toContain("'packages/program-semantics'");
    expect(source).toContain("'packages/binary-diff'");
    expect(source).toContain("'packages/dynamic-analysis'");
    expect(source).toContain("'packages/symbolic-execution'");
    expect(source).toContain("scripts/symbolic_execute.py");
    for (const file of apiSources.filter(file => String(file).endsWith('.ts'))) {
      const text = await readFile(path.join('apps/api/src', String(file)), 'utf8');
      for (const match of text.matchAll(/from '(@reverse\/[^']+)'/g)) {
        expect(apiPackage.dependencies[match[1]], `${file} imports ${match[1]}`).toBe(version);
      }
    }
  });

  it('declares and resolves Program IR as a core production dependency', async () => {
    const corePackage = JSON.parse(await readFile('packages/core/package.json', 'utf8')) as { dependencies: Record<string, string> };
    expect(corePackage.dependencies['@reverse/program-ir']).toBe(version);
    const source = await readFile('scripts/package-runtime.mjs', 'utf8');
    expect(source).toContain("'packages/program-ir'");
    expect(source).toContain("'packages/binary-diff'");
    expect(source).toContain("'packages/dynamic-analysis'");
    expect(source).toContain("'packages/symbolic-execution'");
    expect(source).toContain("scripts/symbolic_execute.py");
    expect(source).toContain("scripts/pidfd_cleanup.py");
    expect(source).toContain("scripts/secure_fs.py");
  });

  it('places the launcher at the path resolved by the desktop runtime adapter', async () => {
    const source = await readFile('scripts/package-runtime.mjs', 'utf8');
    const desktopAdapter = path.resolve('dist/desktop-runtime/node_modules/@reverse/core/dist/adapters/ghidra.js');
    expect(adapterLauncher(desktopAdapter).href).toBe(pathToFileURL(path.resolve('dist/desktop-runtime/node_modules', launcher)).href);
    expect(source).toContain("path.join(out,'scripts')");
    expect(source).toContain("path.join(out,'scripts/ghidra-analyze-headless.mjs')");
    expect(source).toContain("path.join(out,'scripts/pidfd_cleanup.py')");
    expect(source).toContain("path.join(out,'scripts/secure_fs.py')");
    expect(source).toContain("path.join(path.dirname(out),'scripts')");
    const dynamicAdapter = path.resolve('dist/desktop-runtime/node_modules/@reverse/dynamic-analysis/dist/mi-client.js');
    expect(new URL('../../../scripts/pidfd_cleanup.py', pathToFileURL(dynamicAdapter)).href)
      .toBe(pathToFileURL(path.resolve('dist/desktop-runtime/node_modules/scripts/pidfd_cleanup.py')).href);
    const autopilotAdapter = path.resolve('dist/desktop-runtime/node_modules/@reverse/autopilot/dist/secure-fs.js');
    expect(new URL('../../../scripts/secure_fs.py', pathToFileURL(autopilotAdapter)).href)
      .toBe(pathToFileURL(path.resolve('dist/desktop-runtime/node_modules/scripts/secure_fs.py')).href);
  });

  it('copies both runtime launcher layouts into desktop extraResources', async () => {
    const config = await readFile('apps/desktop/electron-builder.yml', 'utf8');
    expect(config).toMatch(/from:\s*\.\.\/\.\.\/dist\/desktop-runtime\/scripts\s+to:\s*scripts/);
    expect(config).toMatch(/from:\s*\.\.\/\.\.\/dist\/desktop-runtime\/node_modules\s+to:\s*node_modules/);
  });

  it('finalizes the Windows portable zip after electron-builder uses the shared setup name', async () => {
    const pkg = JSON.parse(await readFile('apps/desktop/package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.dist).toContain('scripts/finalize-desktop-artifacts.mjs');
    const finalizer = await readFile('scripts/finalize-desktop-artifacts.mjs', 'utf8');
    expect(finalizer).toContain('Reverse-Everything-Portable-');
    // electron-builder 26 rejects per-target artifactName; the rename must happen after packaging.
    const config = await readFile('apps/desktop/electron-builder.yml', 'utf8');
    expect(config).not.toMatch(/artifactName:\s*Reverse-Everything-Portable/);
  });
});
