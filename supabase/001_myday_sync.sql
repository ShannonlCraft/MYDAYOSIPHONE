-- Run only in the dedicated My Day Supabase project. No Chair OS resources.
-- Create Shannon's Auth user first, then substitute his UUID for OWNER_UUID below.
begin;
create table public.myday_dataset (
 singleton boolean primary key default true check(singleton),
 owner_id uuid not null references auth.users(id),
 version bigint not null default 0 check(version >= 0),
 records jsonb not null default '{}'::jsonb check(jsonb_typeof(records)='object'),
 receipts jsonb not null default '{}'::jsonb
);
create table public.myday_snapshots (
 version bigint primary key,
 records jsonb not null,
 created_at timestamptz not null default now()
);
alter table public.myday_dataset enable row level security;
alter table public.myday_snapshots enable row level security;
revoke all on public.myday_dataset,public.myday_snapshots from anon,authenticated;
-- All access passes through owner-checked RPCs. No public table policies or write grants.
insert into public.myday_dataset(owner_id) values ('OWNER_UUID'::uuid);
insert into public.myday_snapshots(version,records) values (0,'{}');

create function public.myday_validate(incoming jsonb) returns void
language plpgsql set search_path='' as $$
declare pair record; r jsonb; part jsonb;
begin
 if jsonb_typeof(incoming) is distinct from 'object' then raise exception 'Invalid records'; end if;
 for pair in select * from jsonb_each(incoming) loop
  r:=pair.value;
  if r->>'id' is distinct from pair.key or jsonb_typeof(r->'path') is distinct from 'array'
    or jsonb_array_length(r->'path') not between 1 and 32
    or (pair.key::jsonb) is distinct from r->'path'
    or jsonb_typeof(r->'updatedAt') is distinct from 'number'
    or (r->>'updatedAt')::numeric not between 0 and 9007199254740991
    or (r->>'updatedAt')::numeric <> trunc((r->>'updatedAt')::numeric)
    or jsonb_typeof(r->'clock') is distinct from 'number'
    or (r->>'clock')::numeric not between 0 and 9007199254740991
    or (r->>'clock')::numeric <> trunc((r->>'clock')::numeric)
    or jsonb_typeof(r->'device') is distinct from 'string'
    or jsonb_typeof(r->'tie') is distinct from 'string'
    or jsonb_typeof(r->'deleted') is distinct from 'boolean'
    or coalesce(r->>'kind','') not in ('object','array','value')
    or not(r ? 'value') then raise exception 'Invalid record'; end if;
  for part in select * from jsonb_array_elements(r->'path') loop
   if jsonb_typeof(part)<>'string' or part#>>'{}' in ('__proto__','constructor','prototype') then raise exception 'Invalid path'; end if;
  end loop;
 end loop;
end $$;

create function public.myday_merge(current_records jsonb, incoming jsonb) returns jsonb
language plpgsql set search_path='' as $$
declare pair record; old jsonb; r jsonb; merged jsonb:=current_records;
begin
 perform public.myday_validate(incoming);
 for pair in select * from jsonb_each(incoming) loop
  r:=pair.value;old:=merged->pair.key;
  if old is null or row((r->>'updatedAt')::bigint,(r->>'clock')::bigint,(r->>'device') collate "C",(r->>'deleted')::boolean,(r->>'tie') collate "C")
   > row((old->>'updatedAt')::bigint,(old->>'clock')::bigint,(old->>'device') collate "C",(old->>'deleted')::boolean,(old->>'tie') collate "C") then
   merged:=jsonb_set(merged,array[pair.key],r);
  end if;
 end loop;
 return merged;
end $$;

create function public.myday_pull(device_id text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.myday_dataset; token text:=gen_random_uuid()::text;
begin
 select * into d from public.myday_dataset where singleton for update;
 if auth.uid() is null or auth.uid() is distinct from d.owner_id then raise exception 'Not authorized' using errcode='42501'; end if;
 if length(device_id) not between 1 and 100 then raise exception 'Invalid device'; end if;
 update public.myday_dataset set receipts=jsonb_set(receipts,array[device_id],jsonb_build_object('token',token,'version',d.version)) where singleton;
 return jsonb_build_object('version',d.version,'records',d.records,'readToken',token);
end $$;

create function public.myday_push(device_id text, read_token text, expected_version bigint, incoming jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d public.myday_dataset; merged jsonb; token text:=gen_random_uuid()::text;
begin
 select * into d from public.myday_dataset where singleton for update;
 if auth.uid() is null or auth.uid() is distinct from d.owner_id then raise exception 'Not authorized' using errcode='42501'; end if;
 if length(device_id) not between 1 and 100 then raise exception 'Invalid device'; end if;
 if d.receipts->device_id->>'token' is distinct from read_token or read_token is null then raise exception 'Pull required before upload' using errcode='42501'; end if;
 if expected_version is distinct from d.version or (d.receipts->device_id->>'version')::bigint is distinct from d.version then
  update public.myday_dataset set receipts=jsonb_set(receipts,array[device_id],jsonb_build_object('token',token,'version',d.version)) where singleton;
  return jsonb_build_object('conflict',true,'version',d.version,'records',d.records,'readToken',token);
 end if;
 merged:=public.myday_merge(d.records,incoming);
 if merged is distinct from d.records then
  d.version:=d.version+1;
  insert into public.myday_snapshots(version,records) values(d.version,merged);
  delete from public.myday_snapshots where version not in (select version from public.myday_snapshots order by version desc limit 20);
 end if;
 update public.myday_dataset set version=d.version,records=merged,receipts=jsonb_set(receipts,array[device_id],jsonb_build_object('token',token,'version',d.version)) where singleton;
 return jsonb_build_object('conflict',false,'version',d.version,'records',merged,'readToken',token);
end $$;

-- Administrative restore: creates NEW winning records/tombstones so stale devices
-- cannot undo a rollback. Never expose this operation to the browser.
create function public.myday_restore(snapshot_version bigint) returns bigint
language plpgsql set search_path='' as $$
declare d public.myday_dataset; restored jsonb; pair record; stamp bigint;
begin
 select * into strict d from public.myday_dataset where singleton for update;
 select records into strict restored from public.myday_snapshots where version=snapshot_version;
 select greatest((extract(epoch from clock_timestamp())*1000)::bigint,coalesce(max((value->>'updatedAt')::bigint),0)+1) into stamp from jsonb_each(d.records);
 for pair in select * from jsonb_each(d.records || restored) loop
  restored:=jsonb_set(restored,array[pair.key],pair.value || jsonb_build_object('updatedAt',stamp,'clock',0,'device','admin-restore','deleted',case when restored ? pair.key then (pair.value->>'deleted')::boolean else true end));
 end loop;
 d.version:=d.version+1;
 insert into public.myday_snapshots(version,records) values(d.version,restored);
 update public.myday_dataset set records=restored,version=d.version,receipts='{}' where singleton;
 delete from public.myday_snapshots where version not in (select version from public.myday_snapshots order by version desc limit 20);
 return d.version;
end $$;
revoke all on function public.myday_validate(jsonb),public.myday_merge(jsonb,jsonb),public.myday_pull(text),public.myday_push(text,text,bigint,jsonb),public.myday_restore(bigint) from public,anon,authenticated;
grant execute on function public.myday_pull(text),public.myday_push(text,text,bigint,jsonb) to authenticated;
commit;
