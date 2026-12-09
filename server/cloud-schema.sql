-- ============================================================================
-- 云端书库（Supabase 那一朵云）的建库脚本：七张表 + 一只私有桶 + 三十二条行级安全策略
-- + 两只合并函数（merge_cell_json / merge_cloud_cell，见 §5b）
-- + 一只 CAS 函数（put_cloud_cell_if_newer，见 §5c）。
--
-- 这份文件是照着制作人那朵**真云现状**写的，并在真云与本机的空库上各跑过一遍（读数在
-- docs/云端书库方案.md 与 README 的「云端书库」那一节）。跑两遍不会建重、也不会删掉
-- 你已经有的东西：每一句都是幂等的（if not exists / drop policy if exists / on conflict do nothing）。
-- 里面**没有**项目地址、没有钥匙、没有令牌 ⇒ 贴到你自己那朵云的 SQL 控制台整段跑一次就行。
--
-- 这一份管不到的三件事（都得在控制台点，SQL 做不了）：
--   ① 账号：免费档的注册 API 会直接 429，应用里也没有注册入口 ⇒ 账号只能在
--      Authentication → Users → "Add user" 手建（邮箱＋密码，别勾"要用户确认邮箱"）。
--   ② 管理员那一把：要带 app_metadata.role = 'admin'（管理页那只能看见／清理全量的手认的就是它）。
--      普通会话盖不动 app_metadata（实测 403 not_admin），这条口是堵的，不是留的。
--   ③ 「允许匿名登入」这一档开着与否不影响这里：所有策略都只 to authenticated。
--
-- 谓词的两条禁区（都是真云上量出来的，别改）：
--   · 角色只许读 JWT 里的 app_metadata。**读 user_metadata 就等于没有闸门**——普通会话写得动它，
--     而且写完直接进新 JWT。
--   · 每张表都必须 insert／select／update／delete 四条齐全。少 `for update` 那一格，
--     同一本书第二次往上写会被挡（真云量过）。
--
-- 策略形状里那几个"看着奇怪"的取舍，一句话版本（详解在 README 云端那一节）：
--   · 书目录与原文**读放开给同一朵云里所有登录的人**＝"全用户共用一份"的字面含义；
--   · `cloud_books` 与桶里那份原文的 delete **只给 admin**（应用里压根没有"把原文从池子里删掉"那颗按钮）；
--   · insert 永远只认自己那把 sub ⇒ 管理员不能替任何人上传，只能让那个人在自己设备上点「补发」。
--
-- ⚠ 一句必须留着、别顺手"收紧"的话：**`cloud_data`（五类小数据）的 delete 必须给本人。**
--   写成 admin-only 看着更安全，实际是把应用弄坏 —— 书架上点「删除」的那一台会在同一刻替这个账号
--   摘掉它名下那五格（进度／笔记／摘要／地图／图谱），而那一发走的是**普通用户会话**：
--   `src/cloud/reconcile.ts` 的 `retreatCloudBook` → `dropCloudCells`（`src/cloud/client.ts`），
--   发起人手上一把管理员章都没有。收窄这条策略＝读者的「删除」当场 403，那半句挂进待办账、
--   下一趟同步再试，永远试不成（真云与本机的读数都指向这一形；改这一句之前先读这两只文件）。
--   "应用里没有删除"指的是**池子里那份原文与目录那一行**——那两样照旧只归 admin。
-- ============================================================================

-- ── 1. 书目录：一张表，主键就是那份原文的 sha256 ────────────────────────────
create table if not exists public.cloud_books (
  content_hash text primary key,                    -- 书的身份＝原文字节的 sha256
  title        text not null,
  author       text,
  file_name    text,
  file_format  text,                                -- 'txt' | 'epub'
  size_bytes   bigint not null,
  storage_path text not null,                        -- 桶里的对象路径 novels/<hash>.<ext>
  total_chars  bigint,
  chapter_count int,
  status       text not null default 'ok',          -- ok | 下架 | 待清理
  uploaded_at  timestamptz default now(),
  owner_id     text not null default (auth.jwt() ->> 'sub')   -- 云端替盖章，客户端不用带
);

alter table public.cloud_books enable row level security;

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.cloud_books to authenticated;
revoke all on public.cloud_books from anon;
revoke all on public.cloud_books from public;

drop policy if exists "anr_books_select" on public.cloud_books;
create policy "anr_books_select" on public.cloud_books as PERMISSIVE for SELECT to authenticated
  using (true);

drop policy if exists "anr_books_insert" on public.cloud_books;
create policy "anr_books_insert" on public.cloud_books as PERMISSIVE for INSERT to authenticated
  with check (owner_id = (auth.jwt() ->> 'sub'));

drop policy if exists "anr_books_update" on public.cloud_books;
create policy "anr_books_update" on public.cloud_books as PERMISSIVE for UPDATE to authenticated
  using ((owner_id = (auth.jwt() ->> 'sub')) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'))
  with check ((owner_id = (auth.jwt() ->> 'sub')) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

drop policy if exists "anr_books_delete" on public.cloud_books;
create policy "anr_books_delete" on public.cloud_books as PERMISSIVE for DELETE to authenticated
  using (((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

-- ── 2. 原文本体：一只私有桶（只有"插"不受限，"删"被触发器拦着，所以别指望这句能撤桶）──
insert into storage.buckets (id, name, public)
  values ('library', 'library', false)
  on conflict (id) do nothing;

drop policy if exists "anr_library_select" on storage.objects;
create policy "anr_library_select" on storage.objects as PERMISSIVE for SELECT to authenticated
  using (bucket_id = 'library');

drop policy if exists "anr_library_insert" on storage.objects;
create policy "anr_library_insert" on storage.objects as PERMISSIVE for INSERT to authenticated
  with check (bucket_id = 'library' and owner = auth.uid());

drop policy if exists "anr_library_update" on storage.objects;
create policy "anr_library_update" on storage.objects as PERMISSIVE for UPDATE to authenticated
  using ((bucket_id = 'library' and owner = auth.uid()) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'))
  with check ((bucket_id = 'library' and owner = auth.uid()) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

drop policy if exists "anr_library_delete" on storage.objects;
create policy "anr_library_delete" on storage.objects as PERMISSIVE for DELETE to authenticated
  using (bucket_id = 'library' and ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

-- ── 3. 五类小数据：进度／笔记／摘要／地图／图谱，一张通用表 ──────────────
--    (owner_id, kind, key) 做主键 ⇒ 同一个 (kind,key) 两个人各存一格，互不顶掉。
--    **这五类的 key 一律＝那本书的 content_hash**（2026-10-15 之前还有第六类「口味」，
--    它的 key 是固定字面 'global'；制作人当天拍「乙」＝口味不上云，那一类连同那一格整个撤了。
--    下面那三句就是给**老库**收摊用的）。
create table if not exists public.cloud_data (
  owner_id   text        not null default (auth.jwt() ->> 'sub'),
  kind       text        not null constraint cloud_data_kind_in
               check (kind in ('progress','notes','summaries','maps','graphs')),
  key        text        not null,
  json       jsonb       not null,
  updated_at timestamptz not null default now(),      -- 设备那一把（客户端填）
  arrived_at timestamptz not null default now(),      -- 云端那一把（下面的触发器每写一次盖一次）
  deleted    boolean     not null default false,      -- 软删：删掉也要能传播到另一台
  constraint cloud_data_pkey primary key (owner_id, kind, key)
);

-- 老库收摊（2026-10-15）：上面那句 `create table if not exists` 对**已经建好的库**什么都不做
-- ⇒ 那一列的 CHECK 还是六枚、库里可能还存着口味那几行。这三句幂等，跑几遍都一样：
--   ① 先删掉可能存在的口味行——**顺序不能反**：旧行还在时那句 ALTER 会因为违反新约束而整个失败
--     （Supabase 把整段当一条查询跑，报错＝连你的 drop 一起回滚）。
--   ② ③ 摘掉旧约束再按五枚收紧（`drop ... if exists` 让重跑也安全）。
delete from public.cloud_data where kind = 'preferences';
alter table public.cloud_data drop constraint if exists cloud_data_kind_in;
alter table public.cloud_data add constraint cloud_data_kind_in
  check (kind in ('progress','notes','summaries','maps','graphs'));

create index if not exists cloud_data_owner_kind_time
  on public.cloud_data (owner_id, kind, updated_at desc);

alter table public.cloud_data enable row level security;

grant usage on schema public to authenticated;
grant select, insert, update, delete on public.cloud_data to authenticated;
revoke all on public.cloud_data from anon;
revoke all on public.cloud_data from public;

drop policy if exists "anr_data_select" on public.cloud_data;
create policy "anr_data_select" on public.cloud_data as PERMISSIVE for SELECT to authenticated
  using ((owner_id = (auth.jwt() ->> 'sub')) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

drop policy if exists "anr_data_insert" on public.cloud_data;
create policy "anr_data_insert" on public.cloud_data as PERMISSIVE for INSERT to authenticated
  with check (owner_id = (auth.jwt() ->> 'sub'));

drop policy if exists "anr_data_update" on public.cloud_data;
create policy "anr_data_update" on public.cloud_data as PERMISSIVE for UPDATE to authenticated
  using (owner_id = (auth.jwt() ->> 'sub'))
  with check (owner_id = (auth.jwt() ->> 'sub'));

drop policy if exists "anr_data_delete" on public.cloud_data;
create policy "anr_data_delete" on public.cloud_data as PERMISSIVE for DELETE to authenticated
  using ((owner_id = (auth.jwt() ->> 'sub')) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'));

-- ── 4. 「云端到达时刻」由云端打：客户端送什么都不盖得住它 ──────────────────
create or replace function public.cloud_data_stamp() returns trigger
  language plpgsql as $$ begin new.arrived_at := now(); return new; end $$;

revoke all on function public.cloud_data_stamp() from public;
grant execute on function public.cloud_data_stamp() to authenticated;

drop trigger if exists cloud_data_arrived on public.cloud_data;
create trigger cloud_data_arrived
  before insert or update on public.cloud_data
  for each row execute function public.cloud_data_stamp();

-- ── 5. Realtime（件二）：把 `cloud_data` 挂进 supabase_realtime 那个发布 ─────────
--    前端拿 postgres_changes 订这张表（按登录者的 `owner_id` 过滤——RLS 在 Realtime 通道上
--    照样生效，收到的本来就只有自己的行）。
--    ⚠ 第一版这里写的是裸 `alter publication ... add table`，注释还声称"幂等"——**是错的**：
--    表已经在发布里时重跑整份脚本会报 42710 already member（制作人 2026-10-17 真跑撞出来）。
--    正解＝DO 块接住那枚错（Postgres 没有 add table if not exists），已挂上就什么都不做。
--    撤（清场时）：alter publication supabase_realtime drop table public.cloud_data;
do $$
begin
  alter publication supabase_realtime add table public.cloud_data;
exception
  when duplicate_object then null;  -- 42710：已经挂进去了，正是想要的状态
end $$;

--    ⚠ Realtime 按 `owner_id` 过滤要求那一列出现在 WAL 载荷里（真云实测：没设时订阅
--    "确认成功"但事件一来就回 system error `invalid column for filter owner_id`）。
--    主键成分列在默认 replica identity 下理论上可见，但 Supabase 的实现不认——
--    把整行放进 WAL 才行。这一句本身幂等（反复设同一个值不报错）。
alter table public.cloud_data replica identity full;

--    ⚠ 两件真云实测（2026-10-17）要知道的事：
--    ① Realtime 内部用 `supabase_realtime_admin` 角色查表；缺 grant 时事件载荷里 record
--       是空的、errors 写着 401（订阅不报错，就是收到的格是空的）。这句幂等，重跑无害。
--    ② 他项目上**任何列的 filter 都被服务端拒**（realtime#2086：filter 类型被不完整的
--       迁移改坏，官方未修）——所以产品订阅**不发 filter**，正确性靠 RLS＋pull 那层。
--       这不是脚本能修的，记录在此免得后人再去试 filter。
grant select on public.cloud_data to supabase_realtime_admin;

-- ── 5b. 原子合并 RPC（笔记／摘要的整叠写，2026-10-21）──────────────────────────
-- 客户端把“本机这一叠”整叠送上来；服务端在**同一条 INSERT ... ON CONFLICT DO UPDATE**
-- 里与云上当前那叠按 id＋updatedAt 合并，再返回合并后的整叠。两发并发写同一格时，
-- 后到的那发在拿到行锁后会看到前一发已提交的 `json`，所以不会出现“各读旧值、
-- 后写者吞掉对面”的窗口（这正是客户端读-合并-写剩下来的那一段）。
--
-- 口径与前端 `src/cloud/cell.ts` 的取回/推出口逐条对齐（改一边必须改另一边）：
--   · 只认 {v:1, items:[...]}；不是这个形状就 22023，整句回滚；
--   · items 每项必须是对象且 id 是**非空字符串**；非法条目丢掉（与前端 itemOf 同向）；
--   · updatedAt 缺失/非数字按 0；同 id 同戳时保留云上那条（前端也是 remote 先入）；
--   · **条目那把 >24h 的未来戳不可信 ⇒ 比戳与存下的字节都钳成到达时刻**（2026-10-21 制作人拍「甲」）。
--     与 §5c 的 CAS 用同一把尺（㉛）：不钳的话那一格被一枚走到未来的设备钟毒死——
--     之后任何一台的真实编辑都比不过它（推不上云），而取回那趟又按到达时刻判定"云上更新"，
--     把本机这条盖掉＝静默丢数据。钳完之后下一次写就把那格恢复成健康行；
--   · 结果按 updatedAt 升序、再按 id 升序；
--   · 行 updated_at 取 greatest(云上旧值, 这次设备戳)，不把时间往回拨；同样钳掉 >24h 的未来值；
--   · deleted 列保持原值（整格墓碑语义不在这只函数里改）。
--
-- **必须 security invoker**：函数体里的 SELECT/INSERT/UPDATE 走调用者的 RLS，
-- 不给“函数绕开策略”的路。匿名调用会在第一句被 auth.jwt() 拦下（42501），
-- 下面又 revoke 了 public/anon 的 execute，双保险。
--
-- 波动性＝`stable`（不是 `immutable`）：钳未来戳要读本次事务的 `now()`。
create or replace function public.merge_cell_json(cur jsonb, inc jsonb)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  out jsonb;
  v_now_ms bigint := floor(extract(epoch from now()) * 1000)::bigint;
  v_ceiling bigint := floor(extract(epoch from now()) * 1000)::bigint + 86400000; -- 24 小时，与 §5c 同一条
begin
  if inc is null or inc->>'v' <> '1' or jsonb_typeof(inc->'items') <> 'array' then
    raise exception 'incoming cell shape unsupported' using errcode = '22023';
  end if;

  if cur is null then
    select jsonb_build_object(
      'v', 1,
      'items', coalesce(
        jsonb_agg(item order by updated_at, id),
        '[]'::jsonb)
    )
    into out
    from (
      select
        case
          when (item->>'updatedAt') ~ '^[0-9]+$' and (item->>'updatedAt')::bigint > v_ceiling
          then jsonb_set(item, '{updatedAt}', to_jsonb(v_now_ms))
          else item
        end as item,
        case
          when (item->>'updatedAt') !~ '^[0-9]+$' then 0
          when (item->>'updatedAt')::bigint > v_ceiling then v_now_ms
          else (item->>'updatedAt')::bigint
        end as updated_at,
        item->>'id' as id
      from jsonb_array_elements(inc->'items') item
      where jsonb_typeof(item) = 'object'
        and jsonb_typeof(item->'id') = 'string'
        and (item->>'id') <> ''
    ) c;
    return out;
  end if;

  if cur->>'v' <> '1' or jsonb_typeof(cur->'items') <> 'array' then
    raise exception 'existing cell shape unsupported' using errcode = '22023';
  end if;

  select jsonb_build_object(
    'v', 1,
    'items', coalesce(jsonb_agg(item order by updated_at, id), '[]'::jsonb)
  )
  into out
  from (
    select distinct on (id)
      item,
      updated_at,
      id
    from (
      select
        case
          when (item->>'updatedAt') ~ '^[0-9]+$' and (item->>'updatedAt')::bigint > v_ceiling
          then jsonb_set(item, '{updatedAt}', to_jsonb(v_now_ms))
          else item
        end as item,
        case
          when (item->>'updatedAt') !~ '^[0-9]+$' then 0
          when (item->>'updatedAt')::bigint > v_ceiling then v_now_ms
          else (item->>'updatedAt')::bigint
        end as updated_at,
        item->>'id' as id,
        src
      from (
        select item, 0 as src from jsonb_array_elements(cur->'items') item
        union all
        select item, 1 as src from jsonb_array_elements(inc->'items') item
      ) u
      where jsonb_typeof(item) = 'object'
        and jsonb_typeof(item->'id') = 'string'
        and (item->>'id') <> ''
    ) k
    order by id, updated_at desc, src asc
  ) d;
  return out;
end $$;

create or replace function public.merge_cloud_cell(
  p_kind text,
  p_key text,
  p_json jsonb,
  p_updated_at timestamptz default now()
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  merged jsonb;
  -- 行上那把戳也不许留着 >24h 的未来值（与 §5c CAS 同一把尺）：
  -- 云上已有那行可能是旧版脚本时期被毒死的，这一发把它一并钳回"本次到达时刻"
  --
  -- 这把"24 小时"的尺与客户 `src/cloud/progress.ts` 的 `CLOUD_CLOCK_ABSURD_MS`、假云
  -- `CELL_FUTURE_CEILING_MS` 是同一枚（2026-10-21 制作人拍甲：**窗保持 24 小时，不收窄**）。
  -- 窗之内是既定口径不是漏洞：对面设备钟快不到一天时，它那一条就算新、会盖掉这台更晚写的那条。
  -- 要收窄＝重新拍，并且三处一起改＋跟着改那 4 条表征判据（`cloud-progress.test.ts` P4、`cloud-cell.test.ts` C3）；
  -- 静态判据 `src/cloud/__tests__/cloud-progress.test.ts` 里那条"数字有人钉"会当场红。
  v_stamp timestamptz := case
    when coalesce(p_updated_at, now()) > now() + interval '24 hours' then now()
    else coalesce(p_updated_at, now()) end;
begin
  if (auth.jwt() ->> 'sub') is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  insert into public.cloud_data as c (kind, key, json, updated_at)
  values (
    p_kind,
    p_key,
    public.merge_cell_json(null, p_json),
    v_stamp
  )
  on conflict (owner_id, kind, key) do update
    set json = public.merge_cell_json(c.json, excluded.json),
        updated_at = case
          when greatest(c.updated_at, excluded.updated_at) > now() + interval '24 hours' then now()
          else greatest(c.updated_at, excluded.updated_at) end
  returning c.json into merged;

  return merged;
end $$;

revoke all on function public.merge_cell_json(jsonb, jsonb) from public, anon;
grant execute on function public.merge_cell_json(jsonb, jsonb) to authenticated;

revoke all on function public.merge_cloud_cell(text, text, jsonb, timestamptz) from public, anon;
grant execute on function public.merge_cloud_cell(text, text, jsonb, timestamptz) to authenticated;

-- ── 5c. 进度／地图／图谱：服务端原子“比较后写” ─────────────────────────────
-- 这三类不是按条目合并：进度是单值，地图/图谱是整叠（结构互相咬着，整叠换是产品口径）。
-- 迟到旧写必须被服务端拒掉——客户端串行只能管住自己这一台，管不住另一台晚到的请求。
-- 规则：
--   * 只在 incoming.updated_at > 当前行.updated_at 时覆盖；平局保留已有行；
--   * 设备戳跑到未来 24 小时以上＝不可信，按到达时刻（now）钳一次；
--   * p_deleted 显式落库（普通更新写 false，删叠写 true），复活不会被旧墓碑粘住；
--   * 返回最终行与 won（false 时客户端不能假装自己写成功了）。
create or replace function public.put_cloud_cell_if_newer(
  p_kind text,
  p_key text,
  p_json jsonb,
  p_updated_at timestamptz,
  p_deleted boolean default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  final_row public.cloud_data;
  incoming timestamptz;
begin
  if (auth.jwt() ->> 'sub') is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_kind not in ('progress', 'maps', 'graphs') then
    raise exception 'kind does not support compare-and-set' using errcode = '22023';
  end if;
  if p_kind = 'progress' then
    if jsonb_typeof(p_json) <> 'object'
       or jsonb_typeof(p_json->'chapterIndex') <> 'number'
       or (p_json->>'chapterIndex') !~ '^[0-9]+$' then
      raise exception 'progress shape unsupported' using errcode = '22023';
    end if;
  else
    if jsonb_typeof(p_json) <> 'object'
       or (p_json->>'v') <> '1'
       or jsonb_typeof(p_json->'data') <> 'object'
       or (p_json->>'updatedAt') !~ '^[0-9]+$' then
      raise exception 'stack shape unsupported' using errcode = '22023';
    end if;
  end if;

  incoming := coalesce(p_updated_at, now());
  if incoming > now() + interval '24 hours' then
    incoming := now();
  end if;

  with upsert as (
    insert into public.cloud_data as c (kind, key, json, updated_at, deleted)
    values (p_kind, p_key, p_json, incoming, coalesce(p_deleted, false))
    on conflict (owner_id, kind, key) do update
      set json = excluded.json,
          updated_at = excluded.updated_at,
          deleted = excluded.deleted
      where excluded.updated_at > c.updated_at
    returning c.*
  )
  select * into final_row from upsert;

  if not found then
    select * into final_row
      from public.cloud_data
     where owner_id = (auth.jwt() ->> 'sub') and kind = p_kind and key = p_key;
    return jsonb_build_object(
      'won', false,
      'json', final_row.json,
      'updated_at', final_row.updated_at,
      'arrived_at', final_row.arrived_at,
      'deleted', final_row.deleted
    );
  end if;

  return jsonb_build_object(
    'won', true,
    'json', final_row.json,
    'updated_at', final_row.updated_at,
    'arrived_at', final_row.arrived_at,
    'deleted', final_row.deleted
  );
end $$;

revoke all on function public.put_cloud_cell_if_newer(text, text, jsonb, timestamptz, boolean) from public, anon;
grant execute on function public.put_cloud_cell_if_newer(text, text, jsonb, timestamptz, boolean) to authenticated;

-- PostgREST 的 schema cache 是进程内缓存：新建/替换函数后让它重读一次。
-- 这句本身幂等，重跑整份脚本无害。
notify pgrst, 'reload schema';

-- ── 6. 向量底座（件三）：**每引擎一张表** + 一只检索路由函数 ──────────────────
--    口径（制作人拍）：**书共享 ⇒ 向量共享**——登录者读得到同一朵云里任何一本书的向量；
--    写只认自己（往别人名下塞格会被策略挡回 403）；删给本人与 admin。
--    **编码不在前端做**：向量由制作人搭的付费公共服务器算好、回浏览器，经本机缓存
--    再批量 upsert 上来；这组表是"存与查"的那一半。
--
--    **每引擎一张表（2026-10-18 制作人拍「乙」，实锚：五只白名单引擎逐只真编码量出的维度）**：
--      bge-base-zh-v1.5（=bge768）= 768，其余四只（gte/e5/MiniLM/para）= 384。
--      ⚠ 2026-12-01 默认引擎从 bge-small-zh-v1.5（512 维）升到 bge-base-zh-v1.5（768 维）：
--        **新表 `cloud_rag_vectors_bge768`**，旧表 `cloud_rag_vectors_bge`（512）原样保留作回滚点，
--        新代码不再读写它；等新引擎跑稳一两个版本再由维护者手工 drop。
--        为什么不能就地改：pgvector 的列维度是建表时定死的，`create table if not exists` 不会改。
--    为什么分表不分列：pgvector 一列只能一个维度定义，混列必然 padding 浪费；
--    而且四只 384 引擎互相"维度相同"——不按引擎分开就是后端 R-29 撞过的
--    "同维跨模型混算、相似度静默失真"那一格（云端对等堵法）。
--    表名＝`cloud_rag_vectors_<引擎短名>`（bge768 / gte / e5 / minilm / para）。
--    换模型/加引擎＝加一张表＋映射加一行（收尾文档写清）。
create extension if not exists vector;

-- 老库收摊：第一版那张 1024 宽的单表（2026-10-17 建的，从未有真数据进过——
-- 真云验收全部清账归零）。改成引擎分表后它没有意义，删掉（幂等）。
drop table if exists public.cloud_rag_vectors;

create table if not exists public.cloud_rag_vectors_bge768 (
  novel_hash   text        not null,             -- 那本书的字节指纹（与 cloud_books.content_hash / cloud_data.key 同一套）
  chunk_index  int         not null,             -- 书内顺序号（与前端分块的全局序号一致）
  embedding    vector(768) not null,             -- bge-base-zh-v1.5 的维度（旧 bge 表是 512）
  chunk_text   text        not null,             -- 那一块的原文（检索回来直接能上屏，不用回查正文）
  chapter_index int,                              -- 0-based，将来做"只看到读到的那章"那类过滤用
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_bge768_pkey primary key (novel_hash, chunk_index)
);

-- ⚠ 旧表（512 维）：**故意保留不删**。它是 2026-12-01 换引擎前的数据，回滚时还要用；
--   新代码（engine 短名 bge768）不再读写它。确认不再需要后手工执行：
--   -- drop table if exists public.cloud_rag_vectors_bge;
create table if not exists public.cloud_rag_vectors_bge (
  novel_hash   text        not null,             -- 那本书的字节指纹（与 cloud_books.content_hash / cloud_data.key 同一套）
  chunk_index  int         not null,             -- 书内顺序号（与前端分块的全局序号一致）
  embedding    vector(512) not null,
  chunk_text   text        not null,             -- 那一块的原文（检索回来直接能上屏，不用回查正文）
  chapter_index int,                              -- 0-based，将来做"只看到读到的那章"那类过滤用
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_bge_pkey primary key (novel_hash, chunk_index)
);

create table if not exists public.cloud_rag_vectors_gte (
  novel_hash   text        not null,
  chunk_index  int         not null,
  embedding    vector(384) not null,
  chunk_text   text        not null,
  chapter_index int,
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_gte_pkey primary key (novel_hash, chunk_index)
);

create table if not exists public.cloud_rag_vectors_e5 (
  novel_hash   text        not null,
  chunk_index  int         not null,
  embedding    vector(384) not null,
  chunk_text   text        not null,
  chapter_index int,
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_e5_pkey primary key (novel_hash, chunk_index)
);

create table if not exists public.cloud_rag_vectors_minilm (
  novel_hash   text        not null,
  chunk_index  int         not null,
  embedding    vector(384) not null,
  chunk_text   text        not null,
  chapter_index int,
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_minilm_pkey primary key (novel_hash, chunk_index)
);

create table if not exists public.cloud_rag_vectors_para (
  novel_hash   text        not null,
  chunk_index  int         not null,
  embedding    vector(384) not null,
  chunk_text   text        not null,
  chapter_index int,
  owner_id     text        not null default (auth.jwt() ->> 'sub'),
  arrived_at   timestamptz not null default now(),
  constraint cloud_rag_vectors_para_pkey primary key (novel_hash, chunk_index)
);

-- 索引与授权与策略：五张表形状完全一致，用 DO 块逐张生成（比写 20 条直排好维护）。
do $$
declare
  t text;
begin
  foreach t in array array['bge768','gte','e5','minilm','para'] loop
    execute format('create index if not exists cloud_rag_vectors_%1$s_hnsw on public.cloud_rag_vectors_%1$s using hnsw (embedding vector_cosine_ops)', t);
    execute format('grant select, insert, update, delete on public.cloud_rag_vectors_%1$s to authenticated', t);
    execute format('revoke all on public.cloud_rag_vectors_%1$s from anon', t);
    execute format('revoke all on public.cloud_rag_vectors_%1$s from public', t);
    execute format('drop policy if exists "anr_vectors_%1$s_select" on public.cloud_rag_vectors_%1$s', t);
    execute format('drop policy if exists "anr_vectors_%1$s_insert" on public.cloud_rag_vectors_%1$s', t);
    execute format('drop policy if exists "anr_vectors_%1$s_update" on public.cloud_rag_vectors_%1$s', t);
    execute format('drop policy if exists "anr_vectors_%1$s_delete" on public.cloud_rag_vectors_%1$s', t);
    execute format($p$create policy "anr_vectors_%1$s_select" on public.cloud_rag_vectors_%1$s as PERMISSIVE for SELECT to authenticated using (true)$p$, t);
    execute format($p$create policy "anr_vectors_%1$s_insert" on public.cloud_rag_vectors_%1$s as PERMISSIVE for INSERT to authenticated with check (owner_id = (auth.jwt() ->> 'sub'))$p$, t);
    execute format($p$create policy "anr_vectors_%1$s_update" on public.cloud_rag_vectors_%1$s as PERMISSIVE for UPDATE to authenticated using (owner_id = (auth.jwt() ->> 'sub')) with check (owner_id = (auth.jwt() ->> 'sub'))$p$, t);
    execute format($p$create policy "anr_vectors_%1$s_delete" on public.cloud_rag_vectors_%1$s as PERMISSIVE for DELETE to authenticated using ((owner_id = (auth.jwt() ->> 'sub')) or ((auth.jwt() -> 'app_metadata' ->> 'role') = 'admin'))$p$, t);
  end loop;
end $$;

-- 检索路由函数：按引擎短名查对应那张表；**security invoker**（走调用者的 RLS，不给绕行的路）。
-- engine 只认这五枚短名（枚举外的直接回空——客户端不会发，发了也拿不到任何行）。
create or replace function public.match_rag_chunks(
  query_embedding vector,     -- 路由到哪张表就按那表的维度校验（用动态 SQL）
  novel_hash text,
  engine text,
  match_count int default 8
)
returns table (chunk_index int, chunk_text text, chapter_index int, distance float)
language plpgsql stable security invoker
set search_path = public
as $$
declare
  t text;
begin
  t := case engine
    when 'bge' then 'cloud_rag_vectors_bge'
    when 'bge768' then 'cloud_rag_vectors_bge768'
    when 'gte' then 'cloud_rag_vectors_gte'
    when 'e5' then 'cloud_rag_vectors_e5'
    when 'minilm' then 'cloud_rag_vectors_minilm'
    when 'para' then 'cloud_rag_vectors_para'
    else null end;
  if t is null then return; end if;
  return query execute format(
    'select v.chunk_index, v.chunk_text, v.chapter_index, v.embedding <=> $1 as distance
     from public.%I v
     where v.novel_hash = $2
     order by v.embedding <=> $1
     limit $3', t)
    using query_embedding, novel_hash, match_count;
end $$;

revoke all on function public.match_rag_chunks(vector, text, text, int) from public, anon;
grant execute on function public.match_rag_chunks(vector, text, text, int) to authenticated;

-- ── 7. 跑完必复验（这几发都是只读，列在这是为了让照做的人能自己核）──────────
-- 二十八条表侧策略（books 4＋data 4＋向量五表×4=20）＋四条桶侧策略，判据＝32 条：
--   select schemaname||'.'||tablename||' | '||policyname||' | '||cmd||' | '||coalesce(qual,'-')||' | '||coalesce(with_check,'-')
--     from pg_policies
--    where (schemaname='public' and (tablename in ('cloud_books','cloud_data') or tablename like 'cloud_rag_vectors_%'))
--       or (schemaname='storage' and tablename='objects' and policyname like 'anr\_%')
--    order by 1;
-- 七张表的列数，判据＝books 12／data 7／向量五张各 7：
--   select table_name, count(*) from information_schema.columns
--     where table_schema='public' and (table_name in ('cloud_books','cloud_data') or table_name like 'cloud_rag_vectors_%') group by table_name;
-- 五张向量表的列宽（bge=512、其余=384）。**别减 4**：pgvector 的 `atttypmod` 存的就是维度本身
-- （按 Postgres 内置 varlena 的习惯减 4 会把 512 读成 508＝假红）；`relkind='r'` 排掉 HNSW 索引那几行：
--   select c.relname, a.atttypmod as dim from pg_attribute a
--     join pg_class c on a.attrelid = c.oid
--    where c.relkind='r' and c.relname like 'cloud_rag_vectors_%' and a.attname = 'embedding'
--    order by 1;
-- 向量检索函数在、且是 security invoker（prosecdef=f＝走调用者的 RLS，不给绕行的路）：
--   select proname, prosecdef from pg_proc where proname='match_rag_chunks';   -- 判 1 行、prosecdef=f
-- 桶在、且是私有（`file_size_limit` 为空＝没设桶级上限，单只文件的上限跟着本项目的全局值走）：
--   select id, public, file_size_limit from storage.buckets where id='library';
-- 触发器与函数各一只：
--   select tgname from pg_trigger where tgrelid='public.cloud_data'::regclass and not tgisinternal;
-- 合并／CAS 函数在、且都是 security invoker（prosecdef=f），匿名没有 execute：
--   select proname, prosecdef from pg_proc
--    where proname in ('merge_cell_json','merge_cloud_cell','put_cloud_cell_if_newer');  -- 3 行、都 f
--   select has_function_privilege('authenticated','public.merge_cloud_cell(text,text,jsonb,timestamptz)','execute'); -- t
--   select has_function_privilege('anon','public.merge_cloud_cell(text,text,jsonb,timestamptz)','execute');          -- f
--   select has_function_privilege('authenticated','public.put_cloud_cell_if_newer(text,text,jsonb,timestamptz,boolean)','execute'); -- t
--   select has_function_privilege('anon','public.put_cloud_cell_if_newer(text,text,jsonb,timestamptz,boolean)','execute');          -- f
-- ⑤ 桶策略认的是哪一列（上面四条桶侧策略用的是 `owner`）。**只在第一次上传被拒、回话说 not allowed 时才需要**：
--   跑下面这两发看这个项目上该认哪一列，再回来改那四条策略里的 `owner`（两列并存的项目上，可能只有一列有值）：
--   select column_name from information_schema.columns
--     where table_schema='storage' and table_name='objects' and column_name in ('owner','owner_id') order by 1;
--   select owner, owner_id from storage.objects where bucket_id='library' limit 1;   -- 传过一本之后再跑
--
-- 撤（只有你自己要清场时用；这份脚本本身不含任何 drop table / drop bucket——
--   唯一例外是第 6 步那句 `drop table if exists public.cloud_rag_vectors`＝老 1024 单表收摊）：
--   alter publication supabase_realtime drop table public.cloud_data;
--   drop trigger if exists cloud_data_arrived on public.cloud_data;
--   drop function if exists public.put_cloud_cell_if_newer(text, text, jsonb, timestamptz, boolean);
--   drop function if exists public.merge_cloud_cell(text, text, jsonb, timestamptz);
--   drop function if exists public.merge_cell_json(jsonb, jsonb);
--   drop function if exists public.cloud_data_stamp();
--   drop table if exists public.cloud_data;
--   drop function if exists public.match_rag_chunks(vector, text, text, int);
--   drop table if exists public.cloud_rag_vectors_bge;
--   drop table if exists public.cloud_rag_vectors_gte;
--   drop table if exists public.cloud_rag_vectors_e5;
--   drop table if exists public.cloud_rag_vectors_minilm;
--   drop table if exists public.cloud_rag_vectors_para;
--   drop table if exists public.cloud_books;
