/* Pure, dependency-free record protocol. Missing records are never deletions. */
(function(root){
'use strict';
const clone=x=>JSON.parse(JSON.stringify(x));

function compare(a,b){return a.updatedAt-b.updatedAt || a.clock-b.clock || (a.device<b.device?-1:a.device>b.device?1:0) || Number(a.deleted)-Number(b.deleted) || ((a.tie||'')<(b.tie||'')?-1:(a.tie||'')>(b.tie||'')?1:0);}
function validate(records){
 if(!records||typeof records!=='object'||Array.isArray(records))throw Error('Invalid sync records');
 for(const [id,r] of Object.entries(records)){
  if(!r||r.id!==id||!Array.isArray(r.path)||JSON.stringify(r.path)!==id||r.path.length<1||r.path.length>32||r.path.some(p=>typeof p!=='string'||['__proto__','constructor','prototype'].includes(p)))throw Error('Invalid record identity');
  if(!Number.isSafeInteger(r.updatedAt)||r.updatedAt<0||!Number.isSafeInteger(r.clock)||r.clock<0||typeof r.device!=='string'||typeof r.tie!=='string'||typeof r.deleted!=='boolean'||!['object','array','value'].includes(r.kind)||!Object.hasOwn(r,'value'))throw Error('Invalid record stamp');
 }
 return records;
}
function merge(a,b){validate(a);validate(b);const out=clone(a);for(const [id,r]of Object.entries(b))if(!out[id]||compare(r,out[id])>0)out[id]=clone(r);return out;}
function hash(s){let h=2166136261;for(const c of s){h^=c.charCodeAt(0);h=Math.imul(h,16777619);}return (h>>>0).toString(16);}
function flatten(key,value){
 const out={};
 function walk(v,path){
  const scalarArray=Array.isArray(v)&&((key==='sc_recurring_v1'&&path.at(-1)==='days')||(key==='sc_custom_cats_v1'&&path.at(-1)==='keywords'));
  const id=JSON.stringify(path),kind=scalarArray?'value':Array.isArray(v)?'array':v!==null&&typeof v==='object'?'object':'value';
  out[id]={id,path,kind,value:kind==='value'?v:null,tie:JSON.stringify(kind==='value'?v:null)};
  if(kind==='object')for(const k of Object.keys(v).sort())walk(v[k],[...path,k]);
  if(kind==='array'){
   const seen=new Set();v.forEach((item,i)=>{
    // Object IDs are preserved by the app. Primitive check arrays have stable slots.
    let token=typeof item==='string'?'$'+encodeURIComponent(item)+':'+v.slice(0,i).filter(x=>x===item).length:item&&typeof item==='object'&&!Array.isArray(item)?'@'+String(item._syncId??item.id??('legacy-'+hash(JSON.stringify(item)))):'#'+i;
    if(seen.has(token))throw Error('Duplicate record ID in '+key);seen.add(token);
    walk(item,[...path,token]);
   });
  }
 }
 walk(value,[key]);return out;
}
function materialize(records){
 validate(records);const byParent=new Map();
 for(const r of Object.values(records)){const p=JSON.stringify(r.path.slice(0,-1));if(!byParent.has(p))byParent.set(p,[]);byParent.get(p).push(r);}
 function read(r){
  if(r.kind==='value')return clone(r.value);
  const children=(byParent.get(r.id)||[]).filter(x=>!x.deleted).sort((a,b)=>{const x=a.path.at(-1),y=b.path.at(-1);return x[0]==='#'&&y[0]==='#'?Number(x.slice(1))-Number(y.slice(1)):x<y?-1:x>y?1:0;});
  if(r.kind==='array')return children.map(read);
  const o=Object.create(null);for(const c of children)o[c.path.at(-1)]=read(c);return o;
 }
 const out=Object.create(null);for(const r of byParent.get('[]')||[])if(!r.deleted)out[r.path[0]]=read(r);return out;
}
class Replica{
 constructor({storage,device,now=Date.now,key='myday_sync_state_v1'}){this.storage=storage;this.device=device;this.now=now;this.key=key;const raw=storage.getItem(key);this.state=raw?JSON.parse(raw):{records:{},pulled:false,version:0,lastSynced:null};validate(this.state.records);this._wasPulled=false;}
 persist(next){const raw=this.storage.getItem(this.key);if(raw){const latest=JSON.parse(raw);next={...next,records:merge(next.records,latest.records)};}this.storage.setItem(this.key,JSON.stringify(next));this.state=next;}
 capture(key,value,{explicitDelete=false,previous=undefined,baseline=false}={}){
  const latest=this.storage.getItem(this.key);if(latest)this.state={...this.state,records:merge(this.state.records,JSON.parse(latest).records)};
  const nodes=flatten(key,value),before=previous===undefined?this.state.records:flatten(key,previous),records=clone(this.state.records);let n=0,maxTime=this.now(),maxClock=0;for(const r of Object.values(records)){maxTime=Math.max(maxTime,r.updatedAt);maxClock=Math.max(maxClock,r.clock);}const stamp=()=>({updatedAt:baseline?1:maxTime,clock:baseline?0:maxClock+(++n),device:baseline?'legacy':this.device,deleted:false});
  for(const [id,node]of Object.entries(nodes)){const old=records[id];if(previous!==undefined&&before[id]&&before[id].kind===node.kind&&JSON.stringify(before[id].value)===JSON.stringify(node.value))continue;if(!old||old.deleted||old.kind!==node.kind||JSON.stringify(old.value)!==JSON.stringify(node.value))records[id]={...node,...stamp()};}
  if(explicitDelete)for(const [id,r]of Object.entries(records))if(r.path[0]===key&&before[id]&&!nodes[id]&&!r.deleted)records[id]={...r,...stamp(),deleted:true};
  const changed=Object.values(records).filter(r=>JSON.stringify(r)!==JSON.stringify(this.state.records[r.id]));
  // A task/vision/step is a complete item. Touch its own fields together,
  // while nested items and independent study/playbook checks keep separate stamps.
  const touched=new Set();for(const r of changed)for(let i=1;i<r.path.length;i++)if(r.path[i].startsWith('@'))touched.add(JSON.stringify(r.path.slice(0,i+1)));
  for(const prefix of touched){const path=JSON.parse(prefix);for(const [id,node] of Object.entries(nodes))if(node.path.length>=path.length&&path.every((part,i)=>node.path[i]===part)&&!node.path.slice(path.length).some(part=>part.startsWith('@')))records[id]={...node,...stamp()};}
  for(const r of changed)for(let i=1;i<r.path.length;i++){const id=JSON.stringify(r.path.slice(0,i));if(nodes[id]&&records[id])records[id]={...records[id],...stamp()};}
  this.persist({...this.state,records});
 }
 remove(key){const records=clone(this.state.records);let clock=Math.max(0,...Object.values(records).map(r=>r.clock));const updatedAt=Math.max(this.now(),...Object.values(records).map(r=>r.updatedAt));for(const [id,r]of Object.entries(records))if(r.path[0]===key)records[id]={...r,updatedAt,clock:++clock,device:this.device,deleted:true};this.persist({...this.state,records});}
 async sync(transport,{apply=()=>{}}={}){
  // Always pull. The first successful call is unconditionally download-only.
  const remote=await transport.pull();if(!Number.isSafeInteger(remote.version)||remote.version<0)throw Error('Invalid server version');validate(remote.records);
  let records=merge(this.state.records,remote.records);
  this.persist({...this.state,records,version:remote.version,pulled:true,lastDownloaded:new Date(this.now()).toISOString()});apply(materialize(records));
  if(!this._wasPulled){this._wasPulled=true;const pending=Object.keys(records).length!==Object.keys(remote.records).length||Object.entries(records).some(([id,r])=>!remote.records[id]||compare(r,remote.records[id])!==0);if(!pending)this.persist({...this.state,lastSynced:new Date(this.now()).toISOString()});return {downloadOnly:true,pending};}
  for(let attempt=0;attempt<4;attempt++){
   // Include writes made while the pull request was in flight.
   records=merge(records,this.state.records);
   const response=await transport.push(this.state.version,records);
   validate(response.records);if(!Number.isSafeInteger(response.version)||response.version<0)throw Error('Invalid server version');
   records=merge(this.state.records,response.records);
   this.persist({...this.state,records,version:response.version,lastSynced:response.conflict?this.state.lastSynced:new Date(this.now()).toISOString()});apply(materialize(records));
   if(!response.conflict)return {downloadOnly:false};
  }
  throw Error('Another device is syncing. Retry shortly.');
 }
}
const api={merge,flatten,materialize,validate,compare,Replica};root.MyDaySyncCore=api;if(typeof module!=='undefined')module.exports=api;
})(typeof globalThis!=='undefined'?globalThis:this);
