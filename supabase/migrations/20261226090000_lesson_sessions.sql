-- Private usage statistics. No triggers on lesson, storage or catalog tables.
create table public.lesson_sessions (
  session_id uuid primary key,
  lesson_id uuid not null,
  version_id uuid not null,
  foreign key (lesson_id, version_id) references public.lesson_versions(lesson_id, id),
  family_id uuid not null references public.families(id),
  device_id uuid not null references public.devices(id),
  started_at timestamptz not null check (isfinite(started_at)),
  active_ms bigint not null check (active_ms between 0 and 86400000),
  ended boolean not null,
  updated_at timestamptz not null default now()
);
create index on public.lesson_sessions (lesson_id, started_at desc, session_id);
create index on public.lesson_sessions (family_id, started_at desc);
create index on public.lesson_sessions (device_id, started_at desc);
create index on public.lesson_sessions (started_at desc);

-- One bounded counter row per authenticated device.
create table mn_internal.analytics_rate (
  device_id uuid primary key references public.devices(id),
  minute_start timestamptz not null,
  requests integer not null,
  day_start timestamptz not null,
  submitted integer not null
);
alter table public.lesson_sessions enable row level security;
alter table mn_internal.analytics_rate enable row level security;
revoke all on public.lesson_sessions, mn_internal.analytics_rate from public, anon, authenticated;

create function public.mn_record_sessions(p_hash bytea, p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  client public.devices;
  at_time timestamptz := statement_timestamp();
  batch_size integer := jsonb_array_length(p_batch);
  item record;
  accepted uuid[] := '{}';
begin
  if batch_size is null or batch_size not between 1 and 25 then
    raise sqlstate 'PT400' using message = 'Invalid batch';
  end if;
  select * into client from public.devices where token_hash = p_hash for update;
  if not found then raise sqlstate 'PT401' using message = 'Authentication required'; end if;
  perform 1 from public.families where id = client.family_id and enabled for share;
  if not found or client.revoked_at is not null then
    raise sqlstate 'PT403' using message = 'Device access denied';
  end if;

  insert into mn_internal.analytics_rate as r values
    (client.id, date_trunc('minute', at_time), 1, date_trunc('day', at_time, 'UTC'), batch_size)
  on conflict (device_id) do update set
    requests = case when r.minute_start = excluded.minute_start then r.requests + 1 else 1 end,
    submitted = case when r.day_start = excluded.day_start then r.submitted + batch_size else batch_size end,
    minute_start = excluded.minute_start, day_start = excluded.day_start
  where (r.minute_start <> excluded.minute_start or r.requests < 20)
    and (r.day_start <> excluded.day_start or r.submitted + batch_size <= 2000);
  if not found then raise sqlstate 'PT429' using message = 'Submission limit'; end if;

  -- Sort locks consistently. Terminal rejections leave other valid offline visits deliverable.
  for item in select * from jsonb_to_recordset(p_batch) as b(
    "sessionId" uuid, "lessonId" uuid, "versionId" uuid, "startedAt" timestamptz,
    "activeMs" bigint, ended boolean) order by "sessionId"
  loop
    if item."startedAt" < greatest(at_time - interval '90 days', client.created_at - interval '5 minutes')
      or item."startedAt" > at_time + interval '5 minutes'
      or item."activeMs" not between 0 and 86400000
      or item."activeMs" > extract(epoch from (at_time - item."startedAt")) * 1000 + 300000
    then continue; end if;
    perform 1 from public.lessons where id = item."lessonId" for share;
    insert into public.lesson_sessions as s
      (session_id, lesson_id, version_id, family_id, device_id, started_at, active_ms, ended)
    select item."sessionId", l.id, v.id, client.family_id, client.id, item."startedAt",
      item."activeMs", item.ended
    from mn_internal.visible_lessons(client.family_id) l
    join public.lesson_versions v on v.lesson_id = l.id
    where l.id = item."lessonId" and v.id = item."versionId"
    on conflict (session_id) do update set
      active_ms = greatest(s.active_ms, excluded.active_ms),
      ended = s.ended or excluded.ended,
      updated_at = case when excluded.active_ms > s.active_ms or (excluded.ended and not s.ended)
                        then at_time else s.updated_at end
    where (s.device_id, s.family_id, s.lesson_id, s.version_id, s.started_at) =
      (excluded.device_id, excluded.family_id, excluded.lesson_id, excluded.version_id, excluded.started_at);
    if found then accepted := array_append(accepted, item."sessionId"); end if;
  end loop;
  return jsonb_build_object('accepted', accepted, 'processed', batch_size);
end;
$$;

create function public.mn_usage_report(p_user uuid, p_session uuid, p_kind text, p_filters jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  zone_name constant text := 'Europe/Warsaw';
  today date := (statement_timestamp() at time zone zone_name)::date;
  days integer := nullif(p_filters->>'period','all')::integer;
  selected uuid := (p_filters->>'lessonId')::uuid;
  page_number integer := coalesce((p_filters->>'page')::integer, 1);
begin
  perform mn_internal.require_admin(p_user, p_session);
  if p_kind not in ('summary','activity','lesson') or days not in (7,30)
     or page_number not between 1 and 1000000 then
    raise sqlstate 'PT400' using message = 'Invalid report';
  end if;
  return (
    with usage_rows as materialized (
      select s.*, l.subject_id, (s.started_at at time zone zone_name)::date as day
      from public.lesson_sessions s join public.lessons l on l.id = s.lesson_id
      where (selected is null or s.lesson_id = selected)
        and (not (p_filters ? 'familyId') or s.family_id = (p_filters->>'familyId')::uuid)
        and (not (p_filters ? 'deviceId') or s.device_id = (p_filters->>'deviceId')::uuid)
        and (not (p_filters ? 'subjectId') or l.subject_id = (p_filters->>'subjectId')::uuid)
        and (days is null or s.started_at >= ((today - (days - 1))::timestamp at time zone zone_name))
        and s.started_at < ((today + 1)::timestamp at time zone zone_name)
    ), totals as (
      select lesson_id, subject_id, count(*) views, sum(active_ms) ms, max(started_at) last_access
      from usage_rows group by lesson_id, subject_id
    )
    select jsonb_build_object(
      'today', today,
      'lessons', coalesce((select jsonb_agg(jsonb_build_object('lessonId', lesson_id, 'subjectId', subject_id,
        'views', views, 'activeMs', ms, 'lastAccess', last_access)) from totals), '[]'::jsonb),
      'daily', case when p_kind = 'activity' then coalesce((select jsonb_agg(jsonb_build_object(
        'day', day, 'activeMs', ms, 'views', views) order by day)
        from (select day, sum(active_ms) ms, count(*) views from usage_rows group by day) d), '[]'::jsonb)
        else '[]'::jsonb end,
      'history', case when p_kind = 'lesson' then coalesce((select jsonb_agg(jsonb_build_object(
        'startedAt', h.started_at, 'activeMs', h.active_ms, 'family', f.label, 'device', d.label)
        order by h.started_at desc, h.session_id)
        from (select * from usage_rows order by started_at desc, session_id limit 25 offset (page_number-1)*25) h
        join public.families f on h.family_id=f.id join public.devices d on h.device_id=d.id), '[]'::jsonb)
        else '[]'::jsonb end)
  );
end;
$$;
revoke all on function public.mn_record_sessions(bytea,jsonb), public.mn_usage_report(uuid,uuid,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.mn_record_sessions(bytea,jsonb), public.mn_usage_report(uuid,uuid,text,jsonb)
  to service_role;
