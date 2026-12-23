-- Not for Supabase. Stands in for the parts of Supabase Auth that the schema relies on.
-- Do not run this on Supabase: it already provides auth.users, auth.uid() and the "authenticated" role.
create schema auth;
-- Roles belong to the whole server, so it may already exist (another database on the same server).
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;
-- The app's own login switches to this role for every request, so it must be a member.
-- Skipped when an admin already granted it (a login without CREATEROLE could not grant it itself).
do $$ begin
  if not pg_has_role(current_user, 'authenticated', 'SET') then execute format('grant authenticated to %I', current_user); end if;
end $$;

create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  password_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz
);
create table auth.sessions (
  token_hash text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null
);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

grant usage on schema auth to authenticated;
grant execute on function auth.uid() to authenticated;
