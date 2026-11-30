-- Provision users in Supabase Authentication, then grant each user one journal here.
-- The journal label and legacy login are optional for a new personal journal.
create table if not exists public.gradebook_web_access (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 100),
  legacy_login text check (legacy_login ~ '^[a-zа-яё0-9_.-]{3,40}$'),
  shared_journal text check (char_length(btrim(shared_journal)) between 1 and 80)
);
create unique index if not exists gradebook_web_access_legacy_login
  on public.gradebook_web_access (legacy_login) where legacy_login is not null;
alter table public.gradebook_web_access enable row level security;
revoke all on public.gradebook_web_access from public, anon, authenticated;

create schema if not exists gradebook_internal;
revoke all on schema gradebook_internal from public, anon, authenticated;

create or replace function gradebook_internal.journal_action(
  p_action text, p_args jsonb, p_account_key text, p_display_name text, p_shared_journal text)
returns jsonb
language plpgsql set search_path = pg_catalog, public as $$
declare
  account_id text;
  journal_label text;
  workspace text;
  packet_folder text;
  packet_path text;
  path_pattern text;
  written integer;
begin
  account_id := encode(sha256(convert_to(p_account_key, 'UTF8')), 'hex');
  journal_label := lower(btrim(normalize(p_shared_journal, NFKC)));
  workspace := encode(sha256(convert_to(
    case when journal_label is null then 'private:' || account_id
         else 'shared:' || journal_label end, 'UTF8')), 'hex');
  packet_folder := 'app:/gradebook-v14/workspaces/' || workspace;
  path_pattern := '^' || packet_folder || '/packet_[a-f0-9-]+[.]json$';

  case p_action
    when 'profile' then
      return jsonb_build_object('id', account_id, 'name', p_display_name,
                                'sharedJournal', journal_label, 'workspace', workspace);
    when 'get' then
      packet_path := p_args->>'p_path';
      if packet_path is null or packet_path !~ path_pattern then
        raise exception 'Нет доступа к файлу журнала.' using errcode = '42501';
      end if;
      return (select data from public.gradebook_files where path = packet_path);
    when 'get_many' then
      if jsonb_typeof(p_args->'p_paths') is distinct from 'array'
         or jsonb_array_length(p_args->'p_paths') > 200 then
        raise exception 'Требуется список из не более 200 файлов.' using errcode = '22023';
      end if;
      if exists (select 1 from jsonb_array_elements_text(p_args->'p_paths') as paths(path)
                 where path is null or path !~ path_pattern) then
        raise exception 'Нет доступа к файлу журнала.' using errcode = '42501';
      end if;
      return coalesce((select jsonb_object_agg(path, data) from public.gradebook_files
        where folder = packet_folder and path in (
          select jsonb_array_elements_text(p_args->'p_paths'))), '{}'::jsonb);
    when 'put' then
      packet_path := p_args->>'p_path';
      if packet_path is null or packet_path !~ path_pattern then
        raise exception 'Нет доступа к файлу журнала.' using errcode = '42501';
      end if;
      if (p_args->'p_data'->>'schema') is distinct from 'gradebook-v14-packet'
         or (p_args->'p_data'->>'workspace') is distinct from workspace
         or jsonb_typeof(p_args->'p_data'->'events') is distinct from 'array' then
        raise exception 'Некорректный пакет журнала.' using errcode = '22023';
      end if;
      insert into public.gradebook_files (path, data) values (packet_path, p_args->'p_data')
        on conflict (path) do nothing;
      get diagnostics written = row_count;
      return to_jsonb(written > 0);
    when 'list' then
      if (p_args->>'p_folder') is distinct from packet_folder then
        raise exception 'Нет доступа к папке журнала.' using errcode = '42501';
      end if;
      return coalesce((select jsonb_agg(name order by name) from (
        select substr(path, length(packet_folder) + 2) as name
        from public.gradebook_files
        where folder = packet_folder
          and path > packet_folder || '/' || coalesce(p_args->>'p_after', '')
        order by path limit 1000
      ) page), '[]'::jsonb);
    else
      raise exception 'Неизвестная операция.' using errcode = '22023';
  end case;
end $$;

revoke all on function gradebook_internal.journal_action(text, jsonb, text, text, text) from public;

create or replace function public.gradebook_web(p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  member public.gradebook_web_access%rowtype;
begin
  select * into member from public.gradebook_web_access where user_id = auth.uid();
  if not found then
    raise exception 'Для аккаунта не назначен журнал.' using errcode = '42501';
  end if;
  return gradebook_internal.journal_action(p_action, p_args,
    case when member.legacy_login is null then 'gradebook-web-account:' || member.user_id
         else 'gradebook-account:' || member.legacy_login end,
    member.display_name, member.shared_journal);
end $$;

revoke all on function public.gradebook_web(text, jsonb) from public, anon, authenticated;
grant execute on function public.gradebook_web(text, jsonb) to authenticated;

-- Native GradeBook accounts can use the web form after a journal is assigned here.
create table if not exists gradebook_internal.login_access (
  login text primary key check (login ~ '^[a-zа-яё0-9_.-]{3,40}$'),
  shared_journal text not null check (char_length(btrim(shared_journal)) between 1 and 80),
  attempt_window timestamptz not null default now(),
  attempts integer not null default 0
);
create table if not exists gradebook_internal.login_sessions (
  token_hash bytea primary key,
  login text not null references gradebook_internal.login_access(login) on delete cascade,
  display_name text not null,
  expires_at timestamptz not null
);
alter table gradebook_internal.login_access enable row level security;
alter table gradebook_internal.login_sessions enable row level security;

-- Called only by the Edge Function. Count attempts atomically before checking a verifier.
create or replace function public.gradebook_login_attempt(p_login text)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  verifier jsonb;
  attempt_count integer;
begin
  update gradebook_internal.login_access
     set attempts = case when attempt_window <= now() - interval '5 minutes' then 1 else attempts + 1 end,
         attempt_window = case when attempt_window <= now() - interval '5 minutes' then now() else attempt_window end
   where login = p_login
     and (attempts < 8 or attempt_window <= now() - interval '5 minutes')
   returning attempts into attempt_count;
  if attempt_count is null then
    return null;
  end if;
  select data into verifier from public.gradebook_files
    where path = 'app:/gradebook-v14/accounts/' ||
      encode(sha256(convert_to('gradebook-account:' || p_login, 'UTF8')), 'hex') || '.json'
      and data->>'login' = p_login;
  return jsonb_build_object('salt', verifier->>'salt', 'hash', verifier->>'passwordHash', 'name', verifier->>'name');
end $$;

create or replace function public.gradebook_login_session(p_login text, p_name text, p_token text)
returns bigint
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  expiry timestamptz := now() + interval '8 hours';
begin
  delete from gradebook_internal.login_sessions where expires_at <= now();
  insert into gradebook_internal.login_sessions (token_hash, login, display_name, expires_at)
    values (sha256(convert_to(p_token, 'UTF8')), p_login, p_name, expiry);
  return floor(extract(epoch from expiry) * 1000)::bigint;
end $$;

create or replace function public.gradebook_login_action(p_token text, p_action text, p_args jsonb)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  session_hash bytea := sha256(convert_to(p_token, 'UTF8'));
  member record;
begin
  if p_action = 'logout' then
    delete from gradebook_internal.login_sessions where token_hash = session_hash;
    return 'true'::jsonb;
  end if;
  select s.login, s.display_name, a.shared_journal into member
    from gradebook_internal.login_sessions s join gradebook_internal.login_access a using (login)
    where s.token_hash = session_hash and s.expires_at > now();
  if not found then
    raise exception 'Сеанс истёк. Войдите снова.' using errcode = '42501';
  end if;
  return gradebook_internal.journal_action(p_action, p_args,
    'gradebook-account:' || member.login, member.display_name, member.shared_journal);
end $$;

revoke all on function public.gradebook_login_attempt(text),
  public.gradebook_login_session(text, text, text), public.gradebook_login_action(text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.gradebook_login_attempt(text),
  public.gradebook_login_session(text, text, text), public.gradebook_login_action(text, text, jsonb)
  to service_role;
notify pgrst, 'reload schema';
