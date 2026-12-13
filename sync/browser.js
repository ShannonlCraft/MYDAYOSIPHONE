/* Legacy-storage adapter. The envelope is the durable journal; projections recover on open. */
(function(){
'use strict';
const C=window.MyDaySyncCore,config=window.MYDAY_SYNC_CONFIG;
const keys=['sc_tasks_v4','sc_wins_v4','sc_conf_v4','sc_grat_v4','sc_habit_v4','sc_streak_v4','sc_total_v4','sc_notes_v4','sc_habits_list_v1','sc_playbook_state_v1','sc_playbook_notes_v1','sc_study_state_v1','sc_study_notes_v1','sc_soap_v1','sc_custom_conf_v1','sc_settings_v2','sc_thoughts_v1','sc_recurring_v1','sc_prayers_v1','sc_intention_v1','sc_custom_cats_v1','sc_vision_v1','sc_ghost_v1','sc_alarm_sound_v1','sc_daily_reminder_v1'];
const allowed=new Set(keys),nativeSet=Storage.prototype.setItem,nativeRemove=Storage.prototype.removeItem;
const rawSet=(k,v)=>nativeSet.call(localStorage,k,v),parse=(v)=>{try{return JSON.parse(v);}catch{return v;}};
let device=localStorage.getItem('myday_sync_device_v1');if(!device){device=crypto.randomUUID();rawSet('myday_sync_device_v1',device);}
let replica,ready=false,applying=false,deleteKeys=new Set(),timer,busy=false,again=false,error='',session=parse(localStorage.getItem('myday_sync_session_v1')||'null');
const shadows=new Map(keys.map(k=>[k,localStorage.getItem(k)]));
const initial=keys.filter(k=>localStorage.getItem(k)!==null);
function normalizeHabits(list){return list.map((h,i)=>({...h,_syncId:h._syncId||String(h.id||h.recurId||('habit:'+h.text+':'+list.slice(0,i).filter(x=>x.text===h.text).length))}));}
function day(){const d=new Date();if(d.getHours()<5)d.setDate(d.getDate()-1);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
function encode(k,v){if(k==='sc_habit_v4'&&Array.isArray(v)){const habits=parse(localStorage.getItem('sc_habits_list_v1')||'[]');return {[day()]:Object.fromEntries(v.map((b,i)=>[habits[i]?._syncId||String(i),b]))};}if(k==='sc_conf_v4')return {[day()]:v};return v;}
function project(data){
 applying=true;
 try{
  // Habits first: check-state slots must follow the corresponding stable habit IDs.
  if(data.sc_habits_list_v1)rawSet('sc_habits_list_v1',JSON.stringify(data.sc_habits_list_v1.filter(h=>!h.tempToday||h.syncDay===day())));
  for(const k of keys){if(!(k in data)){const root=replica.state.records[JSON.stringify([k])];if(root?.deleted)nativeRemove.call(localStorage,k);continue;}let v=data[k];if(k==='sc_tasks_v4')v=v.filter(t=>!t.archived);if(k==='sc_habits_list_v1')v=v.filter(h=>!h.tempToday||h.syncDay===day());if(k==='sc_conf_v4')v=v[day()]||[false,false,false,false,false];if(k==='sc_habit_v4')v=v[day()]||{};if(k==='sc_habit_v4'&&!Array.isArray(v)){const habits=parse(localStorage.getItem('sc_habits_list_v1')||'[]');v=habits.map((h,i)=>!!v[h._syncId||String(i)]);}rawSet(k,JSON.stringify(v));}
 }finally{applying=false;}
 for(const k of keys)shadows.set(k,localStorage.getItem(k));
 if(ready){load();pbState=parse(localStorage.getItem('sc_playbook_state_v1')||'{}');pbNotes=parse(localStorage.getItem('sc_playbook_notes_v1')||'{}');applySettingsToDOM(loadSettings());renderAll();renderVision();renderPrayers();renderFolders();}
}
try{
 const habits=localStorage.getItem('sc_habits_list_v1');if(habits)rawSet('sc_habits_list_v1',JSON.stringify(normalizeHabits(parse(habits))));
 replica=new C.Replica({storage:localStorage,device});
 if(!localStorage.getItem('myday_sync_migrated_v1')){for(const k of initial)replica.capture(k,encode(k,parse(localStorage.getItem(k))),{baseline:true});rawSet('myday_sync_migrated_v1','1');}
 project(C.materialize(replica.state.records));
}catch(e){error='Sync paused: '+e.message;}
function changed(){clearTimeout(timer);timer=setTimeout(run,1200);paint();}
Storage.prototype.setItem=function(k,v){
 if(this!==localStorage||!allowed.has(k)||applying||!replica)return nativeSet.call(this,k,v);
 let value=parse(String(v));if(k==='sc_habits_list_v1'){value=normalizeHabits(value);v=JSON.stringify(value);}
 // Startup defaults on a fresh profile are never submitted as user data.
 if(ready||initial.length){replica.capture(k,encode(k,value),{explicitDelete:deleteKeys.has(k),previous:encode(k,parse(shadows.get(k)||'null'))});nativeSet.call(this,k,v);shadows.set(k,String(v));changed();}
 else {nativeSet.call(this,k,v);shadows.set(k,String(v));}
};
Storage.prototype.removeItem=function(k){
 if(this===localStorage&&allowed.has(k)&&replica&&ready&&!applying&&deleteKeys.has(k))replica.remove(k);
 return nativeRemove.call(this,k);
};
window.MyDaySync={
 explicit(keys,fn){const prior=deleteKeys;deleteKeys=new Set(keys);try{return fn();}finally{deleteKeys=prior;}},
 // The task delete animation is asynchronous, so it calls this around the actual save.
 deleting(key,fn){return this.explicit([key],fn);},
 run,
 inboxReady(){return !config.enabled||!!(session&&replica?._wasPulled);},
 hasTaskRecord(id){return !!replica?.state.records[JSON.stringify(['sc_tasks_v4','@'+String(id)])];},
 recurringId(id,date){let h=2166136261;for(const c of String(id)+':'+date){h^=c.charCodeAt(0);h=Math.imul(h,16777619);}return 8000000000000000+(h>>>0);},
 numericId(){const a=new Uint32Array(2);crypto.getRandomValues(a);return (a[0]&0x1fffff)*4294967296+a[1];}
};
async function request(path,body,authenticated=true){
 const ctl=new AbortController(),t=setTimeout(()=>ctl.abort(),20000);
 try{const res=await fetch(config.url+path,{method:'POST',headers:{apikey:config.anonKey,'Content-Type':'application/json',...(authenticated?{Authorization:'Bearer '+session.access_token}:{})},body:JSON.stringify(body),signal:ctl.signal,cache:'no-store'});const data=await res.json();if(!res.ok)throw Error(data.msg||data.message||data.error_description||'Sync request failed');return data;}finally{clearTimeout(t);}
}
async function auth(){session=parse(localStorage.getItem('myday_sync_session_v1')||'null');if(!session)throw Error('Sign in to sync');if(session.expires_at*1000<Date.now()+60000){session=await request('/auth/v1/token?grant_type=refresh_token',{refresh_token:session.refresh_token},false);session.expires_at=Math.floor(Date.now()/1000)+session.expires_in;rawSet('myday_sync_session_v1',JSON.stringify(session));}if(session.user.id!==config.ownerId)throw Error('This login is not the My Day owner');}
async function run(){
 if(!config.enabled||!replica||!session)return;
 if(busy){again=true;return;}busy=true;error='';paint();
 const work=async()=>{await auth();let receipt;await replica.sync({pull:async()=>{const r=await request('/rest/v1/rpc/myday_pull',{device_id:device});receipt=r.readToken;return r;},push:async(version,records)=>{const r=await request('/rest/v1/rpc/myday_push',{device_id:device,read_token:receipt,expected_version:version,incoming:records});receipt=r.readToken;return r;}},{apply:project});await pullJarvisInbox();};
 try{if(navigator.locks)await navigator.locks.request('myday-sync',work);else await work();}catch(e){error='Sync paused: '+e.message;}finally{busy=false;paint();if(again){again=false;changed();}}
}
function paint(){const s=document.getElementById('mydaySyncStatus');if(s)s.textContent=error||(!config.enabled?'Sync is awaiting the dedicated My Day backend.':busy?'Syncing…':!session?'Sign in once on this device.':replica?.state.lastSynced?'Last synced '+new Date(replica.state.lastSynced).toLocaleString():'Shared data downloaded. Tap Sync to finish.');}
window.addEventListener('DOMContentLoaded',()=>{
 ready=true;
 // Seed built-in habits with stable IDs locally; a fresh profile does not capture defaults.
 const list=parse(localStorage.getItem('sc_habits_list_v1')||'null');if(!list&&typeof getHabits==='function')rawSet('sc_habits_list_v1',JSON.stringify(normalizeHabits(getHabits())));
 const target=document.getElementById('settingsView');
 if(target){const panel=document.createElement('section');panel.style.cssText='padding:20px 0;border-top:1px solid var(--sep)';panel.innerHTML='<h3>Device sync</h3><p id="mydaySyncStatus" style="font-size:13px;color:var(--l2)" role="status"></p><form id="mydaySyncLogin"><input id="mydaySyncEmail" type="email" autocomplete="username" placeholder="Email" aria-label="Sync email" required><input id="mydaySyncPassword" type="password" autocomplete="current-password" placeholder="Password" aria-label="Sync password" required><button type="submit">Sign in</button></form><button id="mydaySyncNow" type="button">Sync now</button><button id="mydaySyncOut" type="button">Sign out</button>';target.append(panel);
 document.getElementById('mydaySyncLogin').onsubmit=async e=>{e.preventDefault();if(!config.enabled)return;try{session=await request('/auth/v1/token?grant_type=password',{email:document.getElementById('mydaySyncEmail').value,password:document.getElementById('mydaySyncPassword').value},false);if(session.user.id!==config.ownerId){session=null;throw Error('This login is not the My Day owner');}session.expires_at=Math.floor(Date.now()/1000)+session.expires_in;rawSet('myday_sync_session_v1',JSON.stringify(session));document.getElementById('mydaySyncPassword').value='';await run();}catch(e){error=e.message;paint();}};
 document.getElementById('mydaySyncNow').onclick=run;document.getElementById('mydaySyncOut').onclick=()=>{session=null;nativeRemove.call(localStorage,'myday_sync_session_v1');paint();};}
 paint();run();
});
window.addEventListener('storage',e=>{if(e.key==='myday_sync_state_v1'&&e.newValue&&replica&&ready){try{const latest=JSON.parse(e.newValue);replica.state={...replica.state,records:C.merge(replica.state.records,latest.records)};project(C.materialize(replica.state.records));}catch(err){error='Sync paused: '+err.message;paint();}}});
window.addEventListener('online',run);window.addEventListener('pageshow',e=>{if(ready&&e.persisted)run();});document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')run();});
})();
