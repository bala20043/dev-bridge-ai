(()=>{
 const link=()=>{
  const a=document.createElement('a');
  a.href=chrome.runtime.getURL('local-codex/build.html');
  a.target='_blank';a.rel='noopener';a.className='btn btn-primary';
  a.textContent='Local Codex · 0 DevBridge credits';return a;
 };
 if(document.querySelector('.popup-main')){
  document.querySelector('.popup-main').prepend(link());return;
 }
 const pages=window.DevBridge?.Pages;
 if(!pages)return;
 for(const key of ['CreateProject','Projects','Home','ProjectWorkspace']){
  const original=pages[key];
  if(typeof original!=='function')continue;
  pages[key]=function(...args){
   const root=original.apply(this,args);
   const header=root?.querySelector?.('.page-header');
   if(header&&!root.querySelector('#btn-confirm-start-building')){
    const launch=link();
    if(key==='CreateProject')launch.addEventListener('click',async event=>{
     const read=id=>root.querySelector('#prj-'+id)?.value?.trim()||'';
     const brief=[read('desc'),read('features'),read('instructions')].filter(Boolean).join('\n');
     if(!brief&&!read('name'))return;
     event.preventDefault();
     const key=crypto.randomUUID();
     // Only a random key goes in the URL. Clear unused drafts after one minute.
     const draft={name:read('name'),description:brief,expires:Date.now()+60000};
     await chrome.storage.session.set({['db-local-'+key]:draft});
     await chrome.tabs.create({url:chrome.runtime.getURL('local-codex/build.html#'+key)});
     setTimeout(()=>chrome.storage.session.remove('db-local-'+key),60000);
    });
    header.appendChild(launch);
   }
   return root;
  };
 }
})();
