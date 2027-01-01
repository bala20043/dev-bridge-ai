'use strict';
const el=id=>document.getElementById(id);
const key='dbLocalHistoryV1';
let port,nonce,finished=false,paused=false;
const status=(title,note,state='')=>{el('status').textContent=title;el('status').dataset.state=state;el('note').textContent=note};
function log(message){const item=document.createElement('li');item.textContent=message;el('log').appendChild(item)}
async function historyList(add){
 let rows=(await chrome.storage.local.get(key))[key]||[];
 if(add){rows=[add,...rows].slice(0,12);await chrome.storage.local.set({[key]:rows})}
 el('recent').replaceChildren();
 for(const r of rows){const p=document.createElement('p');p.textContent=r.name+'\n'+r.path;el('recent').appendChild(p)}
 el('clear').hidden=!rows.length;
}
el('clear').addEventListener('click',async()=>{await chrome.storage.local.remove(key);historyList()});
historyList();
const updateLimit=()=>el('limit').textContent=el('repair').checked?'4':'3';
el('repair').addEventListener('change',updateLimit);
if(/^#[a-f0-9-]{36}$/.test(location.hash)){
 const k='db-local-'+location.hash.slice(1);
 chrome.storage.session.get(k).then(d=>{
  chrome.storage.session.remove(k);
  if(d[k]?.expires>Date.now()){
   el('name').value=d[k].name;el('description').value=d[k].description;
   if(d[k].description.length>3800||d[k].name.length>80)status('Shorten the brief','Use up to 80 characters for the name and 3,800 for the description.');
  }
 });
}
function reset(){
 finished=true;port?.disconnect();port=null;nonce=null;
 for(const id of ['check','fields'])el(id).disabled=false;
 el('approve').disabled=true;el('approve').checked=false;el('start').disabled=true;
 el('edit').hidden=el('controls').hidden=true;
}
el('edit').addEventListener('click',()=>{reset();status('Edit your brief','Check the connection again when ready.')});
el('again').addEventListener('click',()=>location.replace('build.html?new='+Date.now()));
function end(ok,message){
 const started=!!nonce&&el('approve').checked;
 reset();
 if(ok){
  status('Delivery accepted',message,'done');
  log('Open this folder in File Explorer for the files and Delivery.json. Review code before running it.');
  historyList({name:el('name').value,path:message});
 }else{
  status('Build stopped',message,'stop');
  if(started)log('Check the output folder before starting another build. No automatic restart.');
 }
 if(started||ok){el('check').disabled=el('fields').disabled=true;el('again').hidden=false}
}
el('brief').addEventListener('submit',e=>{
 e.preventDefault();if(port||el('check').disabled)return;
 const data={action:'check',name:el('name').value.trim(),description:el('description').value.trim(),kind:el('kind').value,repair:el('repair').checked};
 if(!data.name||data.name.length>80||data.description.length<12||data.description.length>3800)return status('Check your brief','Name 1–80 characters. Description 12–3,800 characters.');
 el('log').replaceChildren();el('fields').disabled=el('check').disabled=true;
 finished=false;status('Checking connection','No generation requested.');
 try{
 const p=port=chrome.runtime.connectNative('com.devbridge.custom_v1');
 p.onMessage.addListener(m=>{
  if(port!==p||finished)return;
  if(m.type==='ready'){
   nonce=m.nonce;el('approve').disabled=false;el('edit').hidden=false;
   status('Ready to build',m.message);
  }else if(m.type==='progress')log(m.message);
  else end(m.type==='done',m.message);
 });
 p.onDisconnect.addListener(()=>{
  const reason=chrome.runtime.lastError?.message;
  if(port===p&&!finished)end(false,reason||'Host disconnected. Check the local setup.');
 });
 p.postMessage(data);
 }catch{end(false,'Unable to connect. Check extension setup.')}
});
el('approve').addEventListener('change',()=>el('start').disabled=!nonce||!el('approve').checked);
el('start').addEventListener('click',()=>{
 if(!port||!nonce||el('start').disabled||!el('approve').checked)return;
 el('start').disabled=el('approve').disabled=el('edit').hidden=true;
 el('controls').hidden=false;status('Building','Keep this tab open until delivery.');
 port.postMessage({action:'start',nonce,approved:true});
});
el('pause').addEventListener('click',()=>{
 paused=!paused;port.postMessage({action:paused?'pause':'resume'});
 el('pause').textContent=paused?'Resume':'Pause';
 status(paused?'Pause requested':'Building',paused?'Pauses at the next stage boundary for up to 10 minutes.':'Keep this tab open.');
});
el('stop').addEventListener('click',()=>{
 port.postMessage({action:'stop'});el('controls').hidden=true;
 status('Stop requested','Waiting for the current stage to finish.');
});
