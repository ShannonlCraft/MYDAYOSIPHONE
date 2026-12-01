const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const {PGlite}=require('@electric-sql/pglite');const {Replica,merge}=require('../sync/core');
const owner='00000000-0000-0000-0000-000000000001',other='00000000-0000-0000-0000-000000000002';
class Memory{constructor(){this.data=new Map()}getItem(k){return this.data.get(k)||null}setItem(k,v){this.data.set(k,v)}}
test('SQL: owner-only access, pull receipts, CAS, snapshots, JS/SQL parity and restore',async()=>{
 const db=new PGlite();try{
 await db.exec("create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;");
 await db.query('insert into auth.users values ($1),($2)',[owner,other]);
 await db.exec(fs.readFileSync('supabase/001_myday_sync.sql','utf8').replaceAll('OWNER_UUID',owner));
 const asUser=async id=>{await db.query("select set_config('request.jwt.claim.sub',$1,false)",[id]);};
 const rpc=async(name,args=[])=>{const p=args.map((_,i)=>'$'+(i+1)).join(',');return (await db.query(`select public.${name}(${p}) as result`,args)).rows[0].result;};
 await asUser('');await assert.rejects(rpc('myday_pull',['A']),/Not authorized/);await asUser(other);await assert.rejects(rpc('myday_pull',['A']),/Not authorized/);await asUser(owner);
 await db.exec('set role authenticated');await assert.rejects(db.query('select * from public.myday_dataset'),/permission denied/);await assert.rejects(rpc('myday_restore',[0]),/permission denied/);await db.exec('reset role');
 await assert.rejects(rpc('myday_push',['A','invented',0,{}]),/Pull required/);
 const mem=new Memory(),a=new Replica({storage:mem,device:'A',now:()=>1000});a.capture('tasks',[{id:1,text:'Real-shape fixture',done:false},{id:2,text:'Keep me'}]);
 const first=await rpc('myday_pull',['A']);const result=await rpc('myday_push',['A',first.readToken,first.version,a.state.records]);assert.equal(result.version,1);assert.deepEqual(result.records,merge({},a.state.records));
 const bPull=await rpc('myday_pull',['B']);const aPull=await rpc('myday_pull',['A']);a.now=()=>2000;a.capture('tasks',[{id:1,text:'New edit',done:false},{id:2,text:'Keep me'}]);const second=await rpc('myday_push',['A',aPull.readToken,aPull.version,a.state.records]);
 const stale=await rpc('myday_push',['B',bPull.readToken,bPull.version,{}]);assert.equal(stale.conflict,true);assert.equal(stale.version,second.version);assert.deepEqual(stale.records,second.records);
 const empty=await rpc('myday_push',['B',stale.readToken,stale.version,{}]);assert.deepEqual(empty.records,second.records);assert.equal(empty.version,second.version);
 // Invalid payload causes no changes to either table.
 const before=await db.query('select version,records from public.myday_dataset');const snapBefore=await db.query('select count(*) from public.myday_snapshots');
 await assert.rejects(rpc('myday_push',['B',empty.readToken,empty.version,{'bad':{}}]));assert.deepEqual(await db.query('select version,records from public.myday_dataset'),before);assert.deepEqual(await db.query('select count(*) from public.myday_snapshots'),snapBefore);
 // More than ten automatic transactionally committed snapshots remain available.
 for(let i=0;i<24;i++){const p=await rpc('myday_pull',['A']);a.now=()=>3000+i;a.capture('counter',i);await rpc('myday_push',['A',p.readToken,p.version,a.state.records]);}
 const snaps=await db.query('select version from public.myday_snapshots order by version desc');assert.equal(snaps.rows.length,20);const target=snaps.rows[4].version;
 const saved=(await db.query('select records from public.myday_snapshots where version=$1',[target])).rows[0].records;
 const old=await rpc('myday_pull',['A']);await rpc('myday_restore',[target]);const restored=await rpc('myday_pull',['A']);assert(restored.version>old.version);assert.equal(restored.records[JSON.stringify(['counter'])].value,saved[JSON.stringify(['counter'])].value);
 const tried=await rpc('myday_push',['A',restored.readToken,restored.version,old.records]);assert.deepEqual(tried.records,restored.records,'stale device cannot undo restore');
 }finally{await db.close();}
});
