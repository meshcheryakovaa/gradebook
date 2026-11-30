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

create or replace function public.gradebook_web(p_action text, p_args jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  member public.gradebook_web_access%rowtype;
  account_id text;
  journal_label text;
  workspace text;
  packet_folder text;
  packet_path text;
  path_pattern text;
  written integer;
begin
  select * into member from public.gradebook_web_access where user_id = auth.uid();
  if not found then
    raise exception 'Для аккаунта не назначен журнал.' using errcode = '42501';
  end if;

  account_id := encode(sha256(convert_to(
    case when member.legacy_login is null then 'gradebook-web-account:' || member.user_id
         else 'gradebook-account:' || member.legacy_login end, 'UTF8')), 'hex');
  journal_label := lower(btrim(normalize(member.shared_journal, NFKC)));
  workspace := encode(sha256(convert_to(
    case when journal_label is null then 'private:' || account_id
         else 'shared:' || journal_label end, 'UTF8')), 'hex');
  packet_folder := 'app:/gradebook-v14/workspaces/' || workspace;
  path_pattern := '^' || packet_folder || '/packet_[a-f0-9-]+[.]json$';

  case p_action
    when 'profile' then
      return jsonb_build_object('id', account_id, 'name', member.display_name,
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

revoke all on function public.gradebook_web(text, jsonb) from public, anon, authenticated;
grant execute on function public.gradebook_web(text, jsonb) to authenticated;
notify pgrst, 'reload schema';
