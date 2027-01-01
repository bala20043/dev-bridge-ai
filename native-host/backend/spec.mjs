import assert from 'node:assert/strict';
export function resolveProjectStrategy(input){
 return input&&input.developmentStrategy==='dynamic'?'dynamic':'classic';
}
export function spec(input){
 const {name,description,kind,repair}=input;
 if(typeof name!=='string'||!name.trim()||name.length>80||typeof description!=='string'||description.trim().length<12||description.length>3800||!['web','node'].includes(kind)||typeof repair!=='boolean')throw Error('INVALID_BRIEF');
 if(/-----BEGIN |\b(?:sk-|sb_secret_|AIza|ghp_|github_pat_)[\w-]{12,}|\bBearer\s+\S+|(?:password|token|api[_-]?key|secret)\s*[:=]\s*\S+/i.test(name+' '+description))throw Error('POSSIBLE_SECRET');
 const web=kind==='web';
 const targets=web?['index.html','style.css','app.js','test/app.test.cjs']:['src/app.js','test/app.test.cjs'];
 const goal=[
 'Create one small self-contained '+(web?'static browser app':'Node.js CommonJS module')+'. Name: '+name,
 'User requirements: '+description,
 'Use requirement REQ-1. Plan up to six related steps as one release. The complete set of targets must be exactly '+targets.join(', ')+'. Use only these paths and write all of them.',
 web?'Link style.css and app.js from index.html. No external resources or network calls. Guard DOM access for Node. Export core logic with conditional CommonJS exports for Node tests.':'Use module.exports for the public API. No server, filesystem or network access.',
 'Use no packages. Include at least two meaningful node:test cases with node:assert/strict covering the brief and an edge case. No skipped tests. Keep all files together under 120 KiB.'
 ].join('\n');
 const guard='test/independent.test.cjs';
 const independent=`const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const read=f=>fs.readFileSync(path.resolve(__dirname,'..',f),'utf8');
test('DB_PROJECT_CONTRACT',()=>{
 ${web?`const html=read('index.html');
 assert.match(html,/<script[^>]+src=["'](?:\\.\\/)?app\\.js["']/i);
 assert.match(html,/<link[^>]+href=["'](?:\\.\\/)?style\\.css["']/i);
 assert.ok(read('style.css').trim());
 const api=require('../app.js');`:"const api=require('../src/app.js');"}
 assert.ok(typeof api==='function'||Object.keys(api).length>0,'Export testable logic');
});
require('./app.test.cjs');`;
 return {goal,guard,independent,targets};
}
export function combine(plan,targets,goal){
 if(!plan.tasks.length||plan.tasks.length>6)throw Error('PLAN_SIZE');
 const fileSet=new Set(plan.tasks.flatMap(t=>t.targetFiles));
 if(fileSet.size!==targets.length||targets.some(f=>!fileSet.has(f)))throw Error('UNEXPECTED_PLAN_TARGETS');
 const todo=[...plan.tasks],ordered=[],seen=new Set();
 while(todo.length){
  const i=todo.findIndex(t=>t.dependsOn.every(k=>seen.has(k)));
  if(i<0)throw Error('INVALID_DEPENDENCIES');
  const [task]=todo.splice(i,1);
  ordered.push(task);seen.add(task.taskKey);
 }
 const steps=ordered.map(t=>t.title);
 const instructions=[goal,...ordered.map(t=>t.title+' — '+t.instructions)].join('\n');
 const acceptanceCriteria=ordered.flatMap(t=>t.acceptanceCriteria);
 assert.ok(instructions.length<60000&&acceptanceCriteria.length<=200);
 return {steps,title:plan.title.slice(0,160),instructions,acceptanceCriteria,requirementIds:['REQ-1'],priority:'HIGH'};
}
