import fs from 'node:fs';
import {reader,session,frame} from './session.mjs';
import {loadBuild} from './build.mjs';
import {run} from './workflow.mjs';
import {runGatewayWorkflow} from './gateway-workflow.mjs';
import {runHybridWorkflow,probeAntigravityCapabilities} from './hybrid-workflow.mjs';
console.log=console.error;
const cfg=JSON.parse(fs.readFileSync('settings.json'));
if(process.platform!=='win32'||process.argv[2]?.replace(/\/$/,'')!==cfg.origin.replace(/\/$/,''))process.exit(2);
let connected=true;
const s=session({folder:cfg.folder,connect:()=>loadBuild(cfg.root,cfg.executable),run,runGateway:runGatewayWorkflow,runHybrid:runHybridWorkflow,probeAntigravity:probeAntigravityCapabilities,
 send(msg){if(connected)process.stdout.write(frame(msg))}});
function close(){connected=false;s.close();process.stdin.destroy()}
const accept=reader(m=>{void s.handle(m).catch(close)});
process.stdout.on('error',close);
process.stdin.on('end',close).on('error',close).on('data',chunk=>{try{accept(chunk)}catch{close()}});
