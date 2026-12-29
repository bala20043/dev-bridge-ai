import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';

function check(ok,message){if(!ok)throw Error(message)}
function run(command,args,cwd,env=process.env){
  return execFileSync(command,args,{cwd,env,timeout:90000,encoding:'utf8',maxBuffer:32*1024*1024,windowsHide:true});
}
const win=process.platform==='win32';

const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function regular(file){
  const stat=fs.lstatSync(file);
  check(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>0,'Missing or invalid file '+file);
  return file;
}
export function verifyPayload(payload,installed){
  const files=['backend/antigravity-server.mjs','backend/chatgpt-server.mjs','backend/native-host.mjs','backend/worker-cli.mjs',
    'devbridge-native-host.exe','devbridge-sandbox.exe','devbridge-worker-broker.exe',
    'extension/manifest.json','runtime/node.exe','skills/devbridge-run/SKILL.md'];
  const hashes={};
  for(const name of files){
    hashes[name]=hash(regular(path.join(installed,name)));
    check(hashes[name]===hash(regular(path.join(payload,name))),'Installed file mismatch: '+name);
  }
  check(!fs.existsSync(path.join(installed,'worker-test-only.exe')),'Test broker in release');
  const server=fs.readFileSync(path.join(installed,files[0]),'utf8');
  for(const token of ['submit_code_proposal','DEVBRIDGE_AUTO_REVIEW','AUTHORIZATION_OR_BILLING_REQUIRED'])
    check(server.includes(token),'Check installed backend for '+token);
  check(!/live-autorev-mul|e2e-add-test|live-v1-smoke/i.test(server),'Temporary test path in installed backend');
  return hashes;
}
function verifyInstaller(root){
  check(win,'Installer testing needs Windows.');
  const dist=path.join(root,'installer','dist'),exe=regular(path.join(dist,'DevBridge-AI-Setup.exe'));
  const payload=path.join(dist,'payload');
  const cs=fs.readFileSync(path.join(root,'installer/windows/DevBridgeSetup.cs'),'utf8');
  for(const flag of ['/silent','/no-registry','/install-dir=','/mode=','/ext-id='])check(cs.includes(flag),'Missing installer option '+flag);
  check(/ConfigureCodexMcp\s*=\s*false/.test(cs),'Verify the installer does not configure the user Codex profile.');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'db-rc-')),dest=path.join(tmp,'DevBridge AI Test');
  const env={};
  for(const k of ['SystemRoot','WINDIR','ComSpec','TEMP','TMP','PATH','PATHEXT','LOCALAPPDATA','APPDATA','USERPROFILE'])
    if(process.env[k])env[k]=process.env[k];
  const copy=path.join(tmp,'DevBridge-AI-Setup.exe');
  fs.copyFileSync(exe,copy,fs.constants.COPYFILE_EXCL);
  const digest=hash(copy);
  const mode=m=>run(copy,['/silent','/no-registry','/mode='+m,'/install-dir='+dest,
    '/ext-id=abcdefghijklmnopabcdefghijklmnop','/codex-config='+path.join(tmp,'test.toml')],tmp,env);
  console.log('Disposable installer check in '+tmp);
  mode('install');
  check(fs.realpathSync(dest)===dest||fs.realpathSync(dest).toLowerCase()===path.join(fs.realpathSync(tmp),'DevBridge AI Test').toLowerCase(),'Unexpected installer destination');
  const meta=JSON.parse(fs.readFileSync(regular(path.join(dest,'install-meta.json')),'utf8').replace(/^\uFEFF/,''));
  check(meta.selfContained===true,'Expected embedded payload');
  regular(path.join(dest,'install-inventory.json'));
  const files=verifyPayload(payload,dest);
  mode('health');
  mode('repair');
  mode('health');
  verifyPayload(payload,dest);
  check(!fs.existsSync(path.join(tmp,'test.toml')),'Installer unexpectedly wrote Codex config');
  const sentinel=path.join(dest,'release-check-user-note.txt');
  fs.writeFileSync(sentinel,'keep',{flag:'wx'});
  mode('uninstall');
  check(fs.readFileSync(sentinel,'utf8')==='keep','Uninstall removed a user file');
  for(const n of Object.keys(files))check(!fs.existsSync(path.join(dest,n)),'Uninstall left '+n);
  check(hash(copy)===digest&&hash(exe)===digest,'Build changed during testing');

  fs.unlinkSync(sentinel);
  fs.unlinkSync(copy);
  for(const dir of [dest,tmp])try{fs.rmdirSync(dir)}catch{}
  return {sha256:digest,files,checks:['embedded install','health','repair','health','uninstall','user file preserved']};
}
// Run from a clean extraction only. This verifier does not configure an active plugin.
function main(){
  check(win,'Run this verifier on Windows 11 with Node 24 and npm.');
  check(Number(process.versions.node.split('.')[0])>=24,'Use Node.js 24 or later.');
  const root=path.dirname(fileURLToPath(import.meta.url));
  const phase=path.join(root,'phase2');
  check(!fs.existsSync(path.join(root,'.git')), 'Use a separate, freshly extracted source ZIP.');
  for(const p of ['phase2/node_modules','phase2/dist','installer/dist']){
    check(!fs.existsSync(path.join(root,p)), 'Use a fresh extraction to preserve existing build files.');
  }
  regular(path.join(root,'.agents/skills/devbridge-run/SKILL.md'));
  const env={...process.env};
  for(const k of Object.keys(env)){
    if (/^(DEVBRIDGE_|OPENAI_|GEMINI_|GOOGLE_|SUPABASE_|CODEX_|ANTHROPIC_|NODE_OPTIONS$)/i.test(k)) delete env[k];
  }
  const call=(cmd,args,cwd=phase)=>execFileSync(cmd,args,{cwd,env,stdio:'inherit',windowsHide:true,timeout:900000});
  const npm=cmd=>call(process.env.ComSpec || 'cmd.exe',['/d','/s','/c',cmd]);
  npm('npm ci --ignore-scripts --no-audit --no-fund --include=dev --include=optional');
  npm('npm run build:bundles');
  call(process.execPath,[path.join(root,'installer/windows/build-installer.mjs')],root);
  env.DEVBRIDGE_SANDBOX_EXE=regular(path.join(root,'installer/dist/payload/devbridge-sandbox.exe'));
  // Keep default store writes, if any, in a fresh, private test directory.
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'db-rc-tests-'));
  env.HOME=env.USERPROFILE=home;
  env.DEVBRIDGE_AUTO_REVIEW='0';
  call(process.execPath,['scripts/test-mcp-bundles.mjs']);
  const suites=['unit','communication','mcp-integration','watcher','resilience'].map(n=>'dist/tests/'+n+'.test.js');
  for(const name of ['review-commit-reconciliation','release-review-safety','auto-review-dispatcher','review-evidence-forwarding',
    'execution-policy-v3','restricted-session','proposal-fingerprint-parity','installer-safety',
    'brief-identity-and-proposal-pipeline','stale-worker-promotion-guard','recovery-confirmation',
    'execution-screen','v1-sample-task-manager-e2e','native-windows-appcontainer','submit-code-proposal-mcp']){
    suites.push('scripts/test-'+name+'.mjs');
  }
  const out=runTests(['--test','--test-concurrency=1','--test-reporter=tap','--test-skip-pattern=PGlite',...suites]);
  check(/# skipped 0\b/.test(out) && /# fail 0\b/.test(out),'Some required Windows tests were skipped or failed.');
  fs.rmSync(home,{recursive:true,force:true,maxRetries:5});
  const checks=verifyInstaller(root);
  const report={scope:'Disposable Windows build and local tests only',node:process.version,
    tests:out.match(/# pass (\d+)/)?.[1],installer:checks,hostedBilling:'UNTESTED',liveProviders:'UNTESTED'};
  fs.writeFileSync(path.join(root,'installer/dist/windows-results.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log('Local Windows checks passed. See installer/dist/windows-results.json');
  function runTests(args){
    let result;
    try {
      result=execFileSync(process.execPath,args,{cwd:phase,env,encoding:'utf8',timeout:900000,maxBuffer:64*1024*1024});
    } catch (e) {
      console.error(e.stdout?.slice(-5000));
      throw e;
    } finally {
      if(result)console.log(result.slice(-550));
    }
    return result;
  }
}
if(process.argv[1] && !path.relative(process.argv[1],fileURLToPath(import.meta.url)))main();
