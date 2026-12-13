const {test}=require('node:test');const assert=require('node:assert/strict');const http=require('node:http');const fs=require('node:fs');const path=require('node:path');const {chromium}=require('@playwright/test');const {PGlite}=require('@electric-sql/pglite');
const owner='00000000-0000-0000-0000-000000000001';
test('two actual browser profiles + SQL backend: bootstrap, add, offline conflict, explicit delete, network recovery, habits and backup unchanged',async()=>{
 const db=new PGlite();let browser;const errors=[];let cut=false,loseAck=false,pushes=0;let inbox=[];const pushDevices=[];
 const server=http.createServer(async(req,res)=>{
 try{
 if(req.url.startsWith('/jarvis.json')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({tasks:inbox}));return;}
 if(req.url==='/sync/config.js'){res.setHeader('Content-Type','text/javascript');res.end(`window.MYDAY_SYNC_CONFIG={enabled:true,url:'http://127.0.0.1:${server.address().port}',anonKey:'test-only',ownerId:'${owner}'};`);return;}
 if(req.url.startsWith('/rest/v1/rpc/')){
  let body='';for await(const chunk of req)body+=chunk;const args=JSON.parse(body);const pushing=req.url.endsWith('myday_push');if(pushing){pushes++;pushDevices.push(args.device_id);}
  if(cut){req.socket.destroy();return;}
  const params=pushing?[args.device_id,args.read_token,args.expected_version,args.incoming]:[args.device_id];const name=pushing?'myday_push':'myday_pull';const result=await db.query(`select public.${name}(${params.map((_,i)=>'$'+(i+1)).join(',')}) as result`,params);
  if(pushing&&loseAck){loseAck=false;req.socket.destroy();return;}
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify(result.rows[0].result));return;
 }
 const file=path.join(process.cwd(),req.url==='/'?'index.html':req.url.split('?')[0]);if(!file.startsWith(process.cwd())||!fs.existsSync(file)){res.statusCode=404;res.end();return;}
 res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.html')?'text/html':'application/json');res.end(fs.readFileSync(file));
 }catch(e){res.statusCode=500;res.end(JSON.stringify({message:e.message}));}
 });
 try{
 await db.exec("create role anon;create role authenticated;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;");await db.query('insert into auth.users values($1)',[owner]);await db.exec(fs.readFileSync('supabase/001_myday_sync.sql','utf8').replaceAll('OWNER_UUID',owner));await db.query("select set_config('request.jwt.claim.sub',$1,false)",[owner]);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({headless:true,executablePath:process.env.MYDAY_CHROME_PATH||(fs.existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':chromium.executablePath())});
 async function profile(seed){const c=await browser.newContext({serviceWorkers:'block'});const page=await c.newPage();page.on('pageerror',e=>errors.push(e.message));await page.route('https://**',r=>r.abort());await page.addInitScript(({owner,seed})=>{if(!localStorage.getItem('test_init')){localStorage.setItem('test_init','1');if(seed){localStorage.setItem('sc_tasks_v4',JSON.stringify(seed));localStorage.setItem('sc_habits_list_v1',JSON.stringify([{text:'Habit A'},{text:'Habit B'}]));localStorage.setItem('sc_habit_v4','[true,false]');const d=new Date();if(d.getHours()<5)d.setDate(d.getDate()-1);localStorage.setItem('sc_reset_v4',d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')+'-done');}}localStorage.setItem('myday_sync_session_v1',JSON.stringify({access_token:'test',refresh_token:'test',expires_at:9999999999,user:{id:owner}}));},{owner,seed});await page.goto(url);await page.waitForFunction(()=>!!document.getElementById('mydaySyncStatus'));await page.waitForFunction(()=>!document.getElementById('mydaySyncStatus').textContent.includes('Syncing'));return {page,c};}
 const seed=[{id:101,text:'Phone data must survive',completed:false,createdAt:new Date().toISOString(),notes:''},{id:102,text:'Unrelated phone task',completed:false,createdAt:new Date().toISOString(),notes:''}];
 const A=await profile(seed);const run=p=>p.evaluate(()=>MyDaySync.run());const tasks=p=>p.evaluate(()=>JSON.parse(localStorage.getItem('sc_tasks_v4')||'[]'));
 await run(A.page);const original=(await db.query('select records from public.myday_dataset')).rows[0].records;const pushBefore=pushes;
 const B=await profile(null);const bDevice=await B.page.evaluate(()=>localStorage.getItem('myday_sync_device_v1'));assert.equal(pushDevices.filter(d=>d===bDevice).length,0,'fresh profile only pulled');assert.deepEqual(await tasks(B.page),await tasks(A.page));assert.deepEqual((await db.query('select records from public.myday_dataset')).rows[0].records,original);
 await B.page.evaluate(()=>{tasks.push({id:103,text:'From B',completed:false});save();});await run(B.page);await run(A.page);assert.equal((await tasks(A.page)).length,3);
 cut=true;await A.page.evaluate(()=>{tasks.find(t=>t.id===101).text='Older offline';save();});await new Promise(r=>setTimeout(r,20));await B.page.evaluate(()=>{tasks.find(t=>t.id===101).text='Newer offline';save();});cut=false;await run(A.page);await run(B.page);await run(A.page);assert.equal((await tasks(A.page)).find(t=>t.id===101).text,'Newer offline');assert.equal((await tasks(A.page)).length,3);
 await B.page.evaluate(()=>deleteTask(103));await run(B.page);await run(A.page);assert.equal((await tasks(A.page)).length,2);assert((await db.query('select records from public.myday_dataset')).rows.some(row=>Object.values(row.records).some(r=>r.deleted)));
 loseAck=true;await B.page.evaluate(()=>{tasks.push({id:104,text:'Survives interrupted sync',completed:false});save();});await run(B.page);await run(B.page);await run(A.page);assert.equal((await tasks(A.page)).length,3);
 // Stable habit identity: remove one habit; the other check stays with Habit B.
 await B.page.evaluate(()=>{habitState[1]=true;save();deleteHabitFromSettings(0);});await run(B.page);await run(A.page);const habits=await A.page.evaluate(()=>({habits:getHabits(),checks:habitState}));assert.equal(habits.habits.length,1);assert.equal(habits.habits[0].text,'Habit B');assert.equal(habits.checks[0],true);
 await B.page.evaluate(()=>{toggleTask(101);localStorage.removeItem(K.RESET);checkReset();});await run(B.page);await run(A.page);assert(!(await tasks(A.page)).some(t=>t.id===101),'daily archive stays out of task list');const archived=(await db.query('select records from public.myday_dataset')).rows[0].records;assert(Object.values(archived).some(r=>r.path.includes('@101')&&r.path.at(-1)==='archived'&&r.value===true&&!r.deleted));
 inbox=[{id:999,text:'Controlled inbox task'}];await A.page.evaluate(()=>pullJarvisInbox());await run(A.page);await run(B.page);assert((await tasks(B.page)).some(t=>t.id===999));await B.page.evaluate(()=>deleteTask(999));await run(B.page);await run(A.page);const C=await profile(null);await run(C.page);await C.page.evaluate(()=>pullJarvisInbox());assert(!(await tasks(C.page)).some(t=>t.id===999),'inbox must not resurrect a tombstoned task on a fresh device');
 assert.deepEqual(errors,[]);
 }finally{if(browser)await browser.close();await new Promise(r=>server.close(r));await db.close();}
});
