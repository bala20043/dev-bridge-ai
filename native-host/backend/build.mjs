import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
export async function loadBuild(root,pinned){
 const launcher=path.join(root,'installer/dist/payload/devbridge-sandbox.exe');
 if(!fs.existsSync(launcher))throw Error('Missing sandbox. Use the built DevBridge folder containing phase2 and installer.');
 const load=name=>import(pathToFileURL(path.join(root,'phase2/dist/src',name+'.js')).href);
 const {resolveCodexExecutable}=await load('watcher/codex-exec-helper');
 const executable=pinned||resolveCodexExecutable();
 if(!executable||!path.isAbsolute(executable)||!fs.existsSync(executable))throw Error('Missing Codex CLI');
 const {createRealEngineAdapters}=await load('bridge/real-engine-adapters');
 const engine=createRealEngineAdapters({codexExecutable:executable,developmentMode:'codex',restrictedAutomatic:true,requirePreventiveIsolation:true,sandboxLauncherPathOverride:launcher});
 return {load,executable,launcher,probe:()=>engine.assertAutomaticExecutionAllowed()};
}
