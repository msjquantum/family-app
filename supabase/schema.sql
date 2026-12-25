-- ============================================================================
-- Our Family Archive — Supabase Schema, RLS Policies, Storage & RPC Functions
-- Paste this entire file into your Supabase Dashboard -> SQL Editor -> Run.
-- ============================================================================

-- 1. Tables
create table if not exists public.settings (
  key text primary key,
  value text not null
);

create table if not exists public.people (
  id bigint generated always as identity primary key,
  full_name text not null,
  maiden_name text not null default '',
  gender text not null default '',
  birth_year text not null default '',
  death_year text not null default '',
  marriage_date text not null default '',
  is_living integer not null default 0,
  birthplace text not null default '',
  branch text not null default '',
  bio text not null default '',
  photo_url text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.relationships (
  id bigint generated always as identity primary key,
  type text not null check (type in ('parent_child', 'spouse')),
  person1_id bigint not null references public.people(id) on delete cascade,
  person2_id bigint not null references public.people(id) on delete cascade,
  unique (type, person1_id, person2_id)
);

create table if not exists public.tokens (
  id bigint generated always as identity primary key,
  token_code text unique not null,
  label text not null,
  role text not null check (role in ('contributor', 'admin')),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists public.submissions (
  id bigint generated always as identity primary key,
  token_id bigint references public.tokens(id) on delete set null,
  submitter_label text not null,
  action text not null check (action in ('add_person', 'edit_person')),
  target_person_id bigint references public.people(id) on delete set null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  admin_note text not null default '',
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

-- 2. Row-Level Security (Public read for tree; writes & private tables locked behind RPCs)
alter table public.settings enable row level security;
alter table public.people enable row level security;
alter table public.relationships enable row level security;
alter table public.tokens enable row level security;
alter table public.submissions enable row level security;

grant select on public.settings, public.people, public.relationships to anon, authenticated;

drop policy if exists "Public read settings" on public.settings;
create policy "Public read settings" on public.settings for select to anon, authenticated using (true);

drop policy if exists "Public read people" on public.people;
create policy "Public read people" on public.people for select to anon, authenticated using (true);

drop policy if exists "Public read relationships" on public.relationships;
create policy "Public read relationships" on public.relationships for select to anon, authenticated using (true);

-- Note: public.tokens and public.submissions intentionally have NO direct SELECT/INSERT/UPDATE/DELETE
-- policies for anon. All access goes through SECURITY DEFINER RPC functions below.

-- 3. Storage Bucket for Member Photos (2 MB max, JPEG/PNG/WebP only)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'family-photos',
  'family-photos',
  true,
  2097152,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update set
  public = true,
  file_size_limit = 2097152,
  allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

drop policy if exists "Public view family photos" on storage.objects;
create policy "Public view family photos"
on storage.objects for select to anon, authenticated
using (bucket_id = 'family-photos');

drop policy if exists "Upload family photos" on storage.objects;
create policy "Upload family photos"
on storage.objects for insert to anon, authenticated
with check (bucket_id = 'family-photos');

-- 4. Private Schema for Internal Helpers (not exposed via Data API)
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
create or replace function private._check_token(p_token text, p_require_admin boolean default false)
returns public.tokens
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
begin
  if p_token is null or btrim(p_token) = '' then
    raise exception 'Valid access token required' using errcode = '28000';
  end if;

  select * into v_tok
  from public.tokens
  where token_code = btrim(p_token) and is_active = true
  limit 1;

  if not found then
    raise exception 'Invalid or revoked access token' using errcode = '28000';
  end if;

  if p_require_admin and v_tok.role <> 'admin' then
    raise exception 'Admin privileges required' using errcode = '42501';
  end if;

  return v_tok;
end;
$$;

-- Helper: Apply optional relationship link when adding a person
create or replace function private._apply_link(p_new_id bigint, p_data jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_rel_type text := coalesce(btrim(p_data->>'relation_type'), '');
  v_rel_id bigint;
  v_second_id bigint;
begin
  if v_rel_type = '' or coalesce(p_data->>'related_person_id', '') = '' then
    return;
  end if;

  v_rel_id := (p_data->>'related_person_id')::bigint;
  if v_rel_id = p_new_id then
    return;
  end if;

  if not exists (select 1 from public.people where id = v_rel_id) then
    return;
  end if;

  if v_rel_type in ('child_of', 'son_of', 'daughter_of') then
    insert into public.relationships (type, person1_id, person2_id)
    values ('parent_child', v_rel_id, p_new_id)
    on conflict do nothing;

    if coalesce(p_data->>'second_parent_id', '') <> '' then
      v_second_id := (p_data->>'second_parent_id')::bigint;
      if v_second_id <> p_new_id and v_second_id <> v_rel_id then
        insert into public.relationships (type, person1_id, person2_id)
        values ('parent_child', v_second_id, p_new_id)
        on conflict do nothing;
      end if;
    end if;
  elsif v_rel_type in ('parent_of', 'father_of', 'mother_of') then
    insert into public.relationships (type, person1_id, person2_id)
    values ('parent_child', p_new_id, v_rel_id)
    on conflict do nothing;
  elsif v_rel_type in ('spouse_of', 'wife_of', 'husband_of') then
    insert into public.relationships (type, person1_id, person2_id)
    values ('spouse', least(p_new_id, v_rel_id), greatest(p_new_id, v_rel_id))
    on conflict do nothing;
  elsif v_rel_type in ('sibling_of', 'brother_of', 'sister_of') then
    insert into public.relationships (type, person1_id, person2_id)
    select 'parent_child', r.person1_id, p_new_id
    from public.relationships r
    where r.type = 'parent_child' and r.person2_id = v_rel_id
    on conflict do nothing;
  end if;
end;
$$;

-- 5. Public / Contributor / Admin RPC Functions
create or replace function public.verify_token(p_token text, p_touch boolean default true)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
begin
  if p_token is null or btrim(p_token) = '' then
    return jsonb_build_object('authenticated', false, 'role', 'viewer', 'label', 'Guest');
  end if;

  select * into v_tok
  from public.tokens
  where token_code = btrim(p_token) and is_active = true
  limit 1;

  if not found then
    return jsonb_build_object('authenticated', false, 'role', 'viewer', 'label', 'Guest');
  end if;

  if p_touch then
    update public.tokens set last_used_at = now() where id = v_tok.id;
  end if;

  return jsonb_build_object(
    'authenticated', true,
    'role', v_tok.role,
    'label', v_tok.label,
    'token_id', v_tok.id
  );
end;
$$;

create or replace function public.list_submissions(p_token text, p_status text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_rows jsonb;
begin
  v_tok := private._check_token(p_token, false);

  select coalesce(jsonb_agg(to_jsonb(s) order by (case s.status when 'pending' then 0 else 1 end), s.id desc), '[]'::jsonb)
  into v_rows
  from public.submissions s
  where (v_tok.role = 'admin' or s.token_id = v_tok.id)
    and (p_status is null or p_status = '' or s.status = p_status);

  return jsonb_build_object('submissions', v_rows);
end;
$$;

create or replace function public.create_submission(
  p_token text,
  p_action text,
  p_payload jsonb,
  p_target_person_id bigint default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_sub public.submissions;
begin
  v_tok := private._check_token(p_token, false);

  if p_action not in ('add_person', 'edit_person') then
    raise exception 'Invalid action';
  end if;

  if p_action = 'add_person' and coalesce(btrim(p_payload->>'full_name'), '') = '' then
    raise exception 'Full name is required';
  end if;

  if p_action = 'edit_person' and p_target_person_id is null then
    raise exception 'Target person is required for edit';
  end if;

  insert into public.submissions (token_id, submitter_label, action, target_person_id, payload, status)
  values (v_tok.id, v_tok.label, p_action, p_target_person_id, coalesce(p_payload, '{}'::jsonb), 'pending')
  returning * into v_sub;

  return jsonb_build_object('submission', to_jsonb(v_sub));
end;
$$;

create or replace function public.approve_submission(
  p_token text,
  p_submission_id bigint,
  p_override_payload jsonb default null,
  p_admin_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_sub public.submissions;
  v_payload jsonb;
  v_person public.people;
  v_is_living integer;
  v_death text;
begin
  v_tok := private._check_token(p_token, true);

  select * into v_sub from public.submissions where id = p_submission_id;
  if not found then
    raise exception 'Submission not found';
  end if;
  if v_sub.status <> 'pending' then
    raise exception 'Submission has already been reviewed';
  end if;

  v_payload := coalesce(p_override_payload, v_sub.payload);
  v_death := coalesce(btrim(v_payload->>'death_year'), '');
  v_is_living := case when v_death <> '' then 0 when coalesce(v_payload->>'is_living', '0') in ('1', 'true') then 1 else 0 end;

  if v_sub.action = 'add_person' then
    insert into public.people (
      full_name, maiden_name, gender, birth_year, death_year,
      marriage_date, is_living, birthplace, branch, bio, photo_url
    ) values (
      btrim(v_payload->>'full_name'),
      coalesce(btrim(v_payload->>'maiden_name'), ''),
      coalesce(btrim(v_payload->>'gender'), ''),
      coalesce(btrim(v_payload->>'birth_year'), ''),
      v_death,
      coalesce(btrim(v_payload->>'marriage_date'), ''),
      v_is_living,
      coalesce(btrim(v_payload->>'birthplace'), ''),
      coalesce(btrim(v_payload->>'branch'), ''),
      coalesce(btrim(v_payload->>'bio'), ''),
      coalesce(btrim(v_payload->>'photo_url'), '')
    )
    returning * into v_person;

    perform private._apply_link(v_person.id, v_payload);
  elsif v_sub.action = 'edit_person' then
    update public.people
    set
      full_name = coalesce(nullif(btrim(v_payload->>'full_name'), ''), full_name),
      maiden_name = coalesce(btrim(v_payload->>'maiden_name'), maiden_name),
      gender = coalesce(btrim(v_payload->>'gender'), gender),
      birth_year = coalesce(btrim(v_payload->>'birth_year'), birth_year),
      death_year = v_death,
      marriage_date = coalesce(btrim(v_payload->>'marriage_date'), marriage_date),
      is_living = v_is_living,
      birthplace = coalesce(btrim(v_payload->>'birthplace'), birthplace),
      branch = coalesce(btrim(v_payload->>'branch'), branch),
      bio = coalesce(btrim(v_payload->>'bio'), bio),
      photo_url = case when coalesce(btrim(v_payload->>'photo_url'), '') <> '' then btrim(v_payload->>'photo_url') else photo_url end,
      updated_at = now()
    where id = v_sub.target_person_id
    returning * into v_person;

    perform private._apply_link(v_sub.target_person_id, v_payload);
  end if;

  update public.submissions
  set status = 'approved', payload = v_payload, admin_note = coalesce(btrim(p_admin_note), ''), reviewed_at = now()
  where id = p_submission_id
  returning * into v_sub;

  return jsonb_build_object('submission', to_jsonb(v_sub), 'person', to_jsonb(v_person));
end;
$$;

create or replace function public.reject_submission(
  p_token text,
  p_submission_id bigint,
  p_admin_note text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_sub public.submissions;
begin
  v_tok := private._check_token(p_token, true);

  update public.submissions
  set status = 'rejected', admin_note = coalesce(btrim(p_admin_note), ''), reviewed_at = now()
  where id = p_submission_id and status = 'pending'
  returning * into v_sub;

  if not found then
    raise exception 'Pending submission not found';
  end if;

  return jsonb_build_object('submission', to_jsonb(v_sub));
end;
$$;

create or replace function public.admin_create_person(p_token text, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_person public.people;
  v_death text := coalesce(btrim(p_data->>'death_year'), '');
  v_is_living integer := case when v_death <> '' then 0 when coalesce(p_data->>'is_living', '0') in ('1', 'true') then 1 else 0 end;
begin
  v_tok := private._check_token(p_token, true);
  if coalesce(btrim(p_data->>'full_name'), '') = '' then
    raise exception 'Full name is required';
  end if;

  insert into public.people (
    full_name, maiden_name, gender, birth_year, death_year,
    marriage_date, is_living, birthplace, branch, bio, photo_url
  ) values (
    btrim(p_data->>'full_name'),
    coalesce(btrim(p_data->>'maiden_name'), ''),
    coalesce(btrim(p_data->>'gender'), ''),
    coalesce(btrim(p_data->>'birth_year'), ''),
    v_death,
    coalesce(btrim(p_data->>'marriage_date'), ''),
    v_is_living,
    coalesce(btrim(p_data->>'birthplace'), ''),
    coalesce(btrim(p_data->>'branch'), ''),
    coalesce(btrim(p_data->>'bio'), ''),
    coalesce(btrim(p_data->>'photo_url'), '')
  )
  returning * into v_person;

  perform private._apply_link(v_person.id, p_data);
  return jsonb_build_object('person', to_jsonb(v_person));
end;
$$;

create or replace function public.admin_update_person(p_token text, p_person_id bigint, p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_person public.people;
  v_death text := coalesce(btrim(p_data->>'death_year'), '');
  v_is_living integer := case when v_death <> '' then 0 when coalesce(p_data->>'is_living', '0') in ('1', 'true') then 1 else 0 end;
begin
  v_tok := private._check_token(p_token, true);

  update public.people
  set
    full_name = coalesce(nullif(btrim(p_data->>'full_name'), ''), full_name),
    maiden_name = coalesce(btrim(p_data->>'maiden_name'), maiden_name),
    gender = coalesce(btrim(p_data->>'gender'), gender),
    birth_year = coalesce(btrim(p_data->>'birth_year'), birth_year),
    death_year = v_death,
    marriage_date = coalesce(btrim(p_data->>'marriage_date'), marriage_date),
    is_living = v_is_living,
    birthplace = coalesce(btrim(p_data->>'birthplace'), birthplace),
    branch = coalesce(btrim(p_data->>'branch'), branch),
    bio = coalesce(btrim(p_data->>'bio'), bio),
    photo_url = case when coalesce(btrim(p_data->>'photo_url'), '') <> '' then btrim(p_data->>'photo_url') else photo_url end,
    updated_at = now()
  where id = p_person_id
  returning * into v_person;

  if not found then
    raise exception 'Person not found';
  end if;

  perform private._apply_link(p_person_id, p_data);
  return jsonb_build_object('person', to_jsonb(v_person));
end;
$$;

create or replace function public.admin_delete_person(p_token text, p_person_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
begin
  v_tok := private._check_token(p_token, true);
  delete from public.people where id = p_person_id;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_delete_relationship(p_token text, p_rel_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
begin
  v_tok := private._check_token(p_token, true);
  delete from public.relationships where id = p_rel_id;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.admin_list_tokens(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_rows jsonb;
begin
  v_tok := private._check_token(p_token, true);
  select coalesce(jsonb_agg(to_jsonb(t) order by (case t.role when 'admin' then 0 else 1 end), t.id desc), '[]'::jsonb)
  into v_rows
  from public.tokens t;
  return jsonb_build_object('tokens', v_rows);
end;
$$;

create or replace function public.admin_create_token(
  p_token text,
  p_label text,
  p_role text default 'contributor',
  p_custom_code text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_created public.tokens;
  v_prefix text;
  v_code text;
begin
  v_tok := private._check_token(p_token, true);
  if coalesce(btrim(p_label), '') = '' then
    raise exception 'Token label is required';
  end if;
  if p_role not in ('contributor', 'admin') then
    raise exception 'Invalid role';
  end if;

  v_code := upper(coalesce(btrim(p_custom_code), ''));
  if v_code = '' then
    v_prefix := left(regexp_replace(upper(p_label), '[^A-Z0-9]', '', 'g'), 8);
    if v_prefix = '' then v_prefix := 'FAMILY'; end if;
    v_code := v_prefix || '-' || (floor(random() * 9000) + 1000)::int::text;
  end if;

  insert into public.tokens (token_code, label, role, is_active)
  values (v_code, btrim(p_label), p_role, true)
  returning * into v_created;

  return jsonb_build_object('token', to_jsonb(v_created));
end;
$$;

create or replace function public.admin_update_token(
  p_token text,
  p_token_id bigint,
  p_is_active boolean default null,
  p_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_updated public.tokens;
begin
  v_tok := private._check_token(p_token, true);

  update public.tokens
  set
    is_active = coalesce(p_is_active, is_active),
    label = coalesce(nullif(btrim(p_label), ''), label)
  where id = p_token_id
  returning * into v_updated;

  if not found then
    raise exception 'Token not found';
  end if;

  return jsonb_build_object('token', to_jsonb(v_updated));
end;
$$;

create or replace function public.admin_update_settings(
  p_token text,
  p_site_title text,
  p_site_subtitle text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
  v_settings jsonb;
begin
  v_tok := private._check_token(p_token, true);

  insert into public.settings (key, value)
  values ('site_title', btrim(p_site_title))
  on conflict (key) do update set value = excluded.value;

  insert into public.settings (key, value)
  values ('site_subtitle', coalesce(btrim(p_site_subtitle), ''))
  on conflict (key) do update set value = excluded.value;

  select jsonb_object_agg(key, value) into v_settings from public.settings;
  return jsonb_build_object('settings', v_settings);
end;
$$;

create or replace function public.admin_reset_tree(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tok public.tokens;
begin
  v_tok := private._check_token(p_token, true);
  delete from public.submissions;
  delete from public.relationships;
  delete from public.people;
  return jsonb_build_object('ok', true);
end;
$$;

-- Grant execute on RPCs to anon & authenticated
grant execute on function public.verify_token(text, boolean) to anon, authenticated;
grant execute on function public.list_submissions(text, text) to anon, authenticated;
grant execute on function public.create_submission(text, text, jsonb, bigint) to anon, authenticated;
grant execute on function public.approve_submission(text, bigint, jsonb, text) to anon, authenticated;
grant execute on function public.reject_submission(text, bigint, text) to anon, authenticated;
grant execute on function public.admin_create_person(text, jsonb) to anon, authenticated;
grant execute on function public.admin_update_person(text, bigint, jsonb) to anon, authenticated;
grant execute on function public.admin_delete_person(text, bigint) to anon, authenticated;
grant execute on function public.admin_delete_relationship(text, bigint) to anon, authenticated;
grant execute on function public.admin_list_tokens(text) to anon, authenticated;
grant execute on function public.admin_create_token(text, text, text, text) to anon, authenticated;
grant execute on function public.admin_update_token(text, bigint, boolean, text) to anon, authenticated;
grant execute on function public.admin_update_settings(text, text, text) to anon, authenticated;
grant execute on function public.admin_reset_tree(text) to anon, authenticated;

-- 6. Initial Settings & Default Tokens
insert into public.settings (key, value) values
  ('site_title', 'Our Family Archive'),
  ('site_subtitle', 'A living chronicle of our family lineage, stories & photographs')
on conflict (key) do nothing;

-- IMPORTANT: Change ADMIN-FAMILY-2026 to your own secret admin code before or after running!
insert into public.tokens (token_code, label, role, is_active) values
  ('ADMIN-FAMILY-2026', 'Family Admin', 'admin', true),
  ('FAMILY-EDIT-2026', 'Sample Contributor', 'contributor', true)
on conflict (token_code) do nothing;
