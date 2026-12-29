import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SETUP_CS = path.join(REPO_ROOT, 'installer', 'windows', 'DevBridgeSetup.cs');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

function compileSetupExe(outDir) {
  const exe = path.join(outDir, 'DevBridgeSetupTest.exe');
  const res = spawnSync(
    CSC,
    [
      '/nologo',
      '/target:exe',
      '/optimize+',
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      `/out:${exe}`,
      SETUP_CS
    ],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 0, `csc compile failed: ${res.stdout} ${res.stderr}`);
  return exe;
}

function makeFakePayload(dir) {
  const write = (rel, content = 'x') => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  };
  write('devbridge-native-host.exe', 'HOST_EXE');
  write('devbridge-sandbox.exe', 'SANDBOX_EXE');
  write('runtime/node.exe', 'NODE_EXE');
  write('devbridge-worker-broker.exe','BROKER');
  write('backend/worker-cli.mjs','// worker');
  write('skills/devbridge-run/SKILL.md','skill');
  write('backend/native-host.mjs', '// host');
  write('backend/chatgpt-server.mjs', '// chatgpt');
  write('backend/antigravity-server.mjs', '// ag');
  write('extension/manifest.json', '{}');
}

function runSetup(exe, args) {
  return spawnSync(exe, ['/silent', '/no-registry', ...args], {
    encoding: 'utf8',
    timeout: 15000
  });
}

test('Installer safety: canonical validation, sandbox health check, owned-file uninstall, spaces/Unicode, and legacy uninstall', { skip: process.platform !== 'win32' || !fs.existsSync(CSC) }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-inst-safe-'));
  try {
    const exe = compileSetupExe(root);
    const payload = path.join(root, 'payload');
    makeFakePayload(payload);
    const sentinel = path.join(root, 'external-sentinel.txt');
    fs.writeFileSync(sentinel, 'DO_NOT_DELETE', 'utf8');

    // 1. Refuse drive root and unknown non-empty directory on uninstall & install
    const rDrive = runSetup(exe, ['/mode=uninstall', '/install-dir=C:\\']);
    assert.notEqual(rDrive.status, 0, 'Must refuse drive root');

    const unknownDir = path.join(root, 'unrelated-folder');
    fs.mkdirSync(unknownDir, { recursive: true });
    fs.writeFileSync(path.join(unknownDir, 'keep.txt'), 'IMPORTANT', 'utf8');
    const rUnkUninst = runSetup(exe, ['/mode=uninstall', `/install-dir=${unknownDir}`]);
    assert.notEqual(rUnkUninst.status, 0, 'Must refuse uninstall on unknown directory');
    assert.equal(fs.readFileSync(path.join(unknownDir, 'keep.txt'), 'utf8'), 'IMPORTANT');

    const rUnkInst = runSetup(exe, ['/mode=install', `/payload-dir=${payload}`, `/ext-id=${EXT_ID}`, `/install-dir=${unknownDir}`]);
    assert.notEqual(rUnkInst.status, 0, 'Must refuse install into non-empty unknown directory');

    // 2. Install into path with spaces and Unicode
    const installDir = path.join(root, 'DevBridge AI Test — தமிழ்');
    const rInst = runSetup(exe, ['/mode=install', `/payload-dir=${payload}`, `/ext-id=${EXT_ID}`, `/install-dir=${installDir}`]);
    assert.equal(rInst.status, 0, `Install failed: ${rInst.stderr}`);
    assert.ok(fs.existsSync(path.join(installDir, 'install-inventory.json')), 'Must write install-inventory.json');
    assert.ok(fs.existsSync(path.join(installDir, 'devbridge-sandbox.exe')));

    // 3. Health check passes when complete, FAILS when devbridge-sandbox.exe is missing
    const rHealthOk = runSetup(exe, ['/mode=health', `/install-dir=${installDir}`]);
    assert.equal(rHealthOk.status, 0, `Health should pass: ${rHealthOk.stderr}`);
    const skill = path.join(installDir,'skills','devbridge-run','SKILL.md');
    fs.unlinkSync(skill);
    assert.notEqual(runSetup(exe, ['/mode=health', `/install-dir=${installDir}`]).status,0);
    fs.writeFileSync(skill,'skill');
    const sandboxPath = path.join(installDir, 'devbridge-sandbox.exe');
    fs.unlinkSync(sandboxPath);
    assert.equal(fs.existsSync(sandboxPath), false, 'sandbox exe must be deleted before health check');
    const rHealthBad = runSetup(exe, ['/mode=health', `/install-dir=${installDir}`]);
    assert.notEqual(rHealthBad.status, 0, `Health check MUST fail when devbridge-sandbox.exe is missing (instOut=${rInst.stdout}, hcOut=${rHealthBad.stdout}, hcErr=${rHealthBad.stderr})`);

    // 4. Repair restores devbridge-sandbox.exe and passes health
    const rRepair = runSetup(exe, ['/mode=repair', `/payload-dir=${payload}`, `/ext-id=${EXT_ID}`, `/install-dir=${installDir}`]);
    assert.equal(rRepair.status, 0, `Repair failed: ${rRepair.stderr}`);
    assert.ok(fs.existsSync(path.join(installDir, 'devbridge-sandbox.exe')));

    // 5. Add unknown user file & modify an owned file -> uninstall preserves BOTH and removes clean owned files
    const userNote = path.join(installDir, 'user-notes.txt');
    fs.writeFileSync(userNote, 'MY_NOTES', 'utf8');
    const metaFile = path.join(installDir, 'install-meta.json');
    fs.appendFileSync(metaFile, '\n// user customized\n', 'utf8');

    const rUninst = runSetup(exe, ['/mode=uninstall', `/install-dir=${installDir}`]);
    assert.equal(rUninst.status, 0, `Uninstall failed: ${rUninst.stderr}`);
    assert.equal(fs.existsSync(path.join(installDir, 'devbridge-native-host.exe')), false, 'Owned exe should be removed');
    assert.equal(fs.existsSync(path.join(installDir, 'devbridge-sandbox.exe')), false, 'Owned sandbox exe should be removed');
    assert.equal(fs.readFileSync(userNote, 'utf8'), 'MY_NOTES', 'Unknown user file MUST be preserved');
    assert.ok(fs.existsSync(metaFile), 'Modified file MUST be preserved');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'DO_NOT_DELETE', 'External sentinel MUST remain untouched');

    // 6. Legacy install without install-inventory.json removes known owned files only and preserves unknown file
    const legacyDir = path.join(root, 'legacy-install');
    makeFakePayload(legacyDir);
    fs.mkdirSync(path.join(legacyDir, 'manifests'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'manifests', 'com.devbridge.ai.host.json'), '{"name":"com.devbridge.ai.host"}', 'utf8');
    const legacyUserFile = path.join(legacyDir, 'custom.dat');
    fs.writeFileSync(legacyUserFile, 'KEEP_ME', 'utf8');
    const rLegUninst = runSetup(exe, ['/mode=uninstall', `/install-dir=${legacyDir}`]);
    assert.equal(rLegUninst.status, 0, `Legacy uninstall failed: ${rLegUninst.stderr}`);
    assert.equal(fs.existsSync(path.join(legacyDir, 'devbridge-native-host.exe')), false);
    assert.equal(fs.readFileSync(legacyUserFile, 'utf8'), 'KEEP_ME');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
