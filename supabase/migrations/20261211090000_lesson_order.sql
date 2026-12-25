alter table public.lessons add column sort_order integer not null default 0 check (sort_order >= 0);

-- Match the existing Child newest-first view, with unpublished drafts last.
with ranked as (
  select id, row_number() over (
    partition by subject_id order by published_at desc nulls last, title, id
  ) * 10 as position_value
  from public.lessons where deleted_at is null
)
update public.lessons l set sort_order = r.position_value from ranked r where l.id = r.id;

create or replace function public.mn_write_lesson(p_user uuid, p_session uuid, p_id uuid, p_values jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  entry public.lessons;
  selected uuid[];
  scope text;
  destination uuid;
  position_value integer;
  was_published boolean := false;
begin
  perform mn_internal.require_admin(p_user, p_session);
  if p_id is not null then
    entry := mn_internal.lock_lesson(p_id);
    was_published := entry.status = 'published';
    perform mn_internal.require_revision(entry, (p_values->>'expectedUpdatedAt')::timestamptz, was_published);
  end if;
  scope := coalesce(p_values->>'visibility', entry.visibility, 'selected');

  if p_values ? 'familyIds' then
    select array(select value::uuid from jsonb_array_elements_text(p_values->'familyIds')) into selected;
  elsif p_id is null or entry.visibility = 'all' then
    selected := array['00000000-0000-4000-8000-000000000001'::uuid];
  else
    select array(select family_id from public.lesson_families where lesson_id = p_id) into selected;
  end if;

  if scope = 'all' then
    if p_values ? 'familyIds' and cardinality(selected) <> 0 then
      raise sqlstate 'PT400' using message = 'Family assignments require selected visibility';
    end if;
    selected := array[]::uuid[];
  else
    perform mn_internal.check_enabled_families(selected, was_published);
  end if;

  destination := coalesce((p_values->>'subjectId')::uuid, entry.subject_id);
  -- Serialize writers in a destination so concurrent appends observe the prior maximum.
  perform 1 from public.subjects where id = destination for no key update;
  if p_values ? 'sortOrder' then
    position_value := (p_values->>'sortOrder')::integer;
  elsif p_id is null or destination <> entry.subject_id then
    select coalesce(max(sort_order), 0) into position_value
      from public.lessons where subject_id = destination and deleted_at is null;
    if position_value = 2147483647 then
      raise sqlstate 'PT409' using message = 'No higher lesson order available';
    end if;
    position_value := least(position_value::bigint + 10, 2147483647);
  else
    position_value := entry.sort_order;
  end if;

  if p_id is null then
    insert into public.lessons (subject_id, sort_order, title, description, grade, visibility)
    values (destination, position_value, p_values->>'title', p_values->>'description',
             (p_values->>'grade')::smallint, scope) returning * into entry;
  else
    update public.lessons set
      subject_id = destination, sort_order = position_value,
      title = coalesce(p_values->>'title', title),
      description = case when p_values ? 'description' then p_values->>'description' else description end,
      grade = case when p_values ? 'grade' then (p_values->>'grade')::smallint else grade end,
      visibility = scope,
      updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
    where id = p_id returning * into entry;
  end if;

  delete from public.lesson_families where lesson_id = entry.id and not (family_id = any(selected));
  insert into public.lesson_families (lesson_id, family_id)
    select entry.id, unnest(selected) on conflict do nothing;
  if was_published then perform mn_internal.bump_catalog(); end if;
  return mn_internal.lesson_with_families(entry);
end;
$$;

-- Array position carries the visible order without adding fields to strict v1 snapshots.
create or replace function public.mn_authorized_catalog(p_hash bytea)
returns jsonb language sql stable security definer set search_path = '' as $$
  with household as materialized (select h.* from mn_internal.device_family(p_hash) h),
  visible as materialized (
    select l.* from household h cross join lateral mn_internal.visible_lessons(h.id) l
  )
  select jsonb_build_object(
    'schemaVersion', 1, 'revision', r.revision, 'generatedAt', statement_timestamp(),
    'family', jsonb_build_object('id', h.id, 'label', h.label),
    'subjects', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'slug', s.slug, 'namePl', s.name_pl,
        'sortOrder', s.sort_order) order by s.sort_order, s.name_pl, s.id)
      from public.subjects s where exists (select 1 from visible where subject_id = s.id)
    ), '[]'::jsonb),
    'lessons', coalesce((
      select jsonb_agg(jsonb_build_object('id', l.id, 'subjectId', l.subject_id, 'title', l.title,
        'description', l.description, 'grade', l.grade, 'publishedAt', l.published_at,
        'version', jsonb_build_object('id', v.id, 'number', v.version_number,
          'sha256', v.sha256, 'sizeBytes', v.size_bytes)) order by l.subject_id, l.sort_order, l.id)
      from visible l join public.lesson_versions v on v.id = l.active_version_id
    ), '[]'::jsonb)
  )
  from public.catalog_revision r cross join household h where r.singleton;
$$;

select mn_internal.bump_catalog();
