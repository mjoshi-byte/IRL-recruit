-- People sign in with their email and mobile number, so every user added or edited needs a mobile:
-- 10 to 15 digits, ignoring spaces, dashes, brackets and a leading +. Existing users without one keep
-- their account (User Management flags them) until someone adds it.
create or replace function require_mobile(p_phone text) returns void language plpgsql immutable as $$
begin
  if length(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g')) not between 10 and 15 then
    raise exception 'Mobile number must have 10 to 15 digits.';
  end if;
end $$;
revoke execute on function require_mobile(text) from public;

create or replace function create_user(p_id uuid, p_name text, p_email text, p_phone text, p_role user_role, p_extra user_role default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform require_role('super_admin','admin');
  perform assert_roles_allowed(p_role, p_extra);
  perform require_mobile(p_phone);
  insert into profiles (id, name, email, phone, role, extra_role)
  values (p_id, trim(p_name), lower(trim(p_email)), trim(p_phone), p_role, p_extra);
  perform log_it('User created', format('Created %s account for %s',
    replace(concat_ws(' + ', p_role::text, p_extra::text), '_', ' '), trim(p_name)), null, p_id);
end $$;

create or replace function update_user(p_id uuid, p_name text, p_email text, p_phone text, p_role user_role, p_extra user_role default null)
returns void language plpgsql security definer set search_path = public as $$
declare old profiles%rowtype; old_roles user_role[]; new_roles user_role[]; n int := 0;
begin
  perform assert_can_manage(p_id);
  perform assert_roles_allowed(p_role, p_extra);
  perform require_mobile(p_phone);
  select * into old from profiles where id = p_id;
  old_roles := array_remove(array[old.role, old.extra_role], null);
  new_roles := array_remove(array[p_role, p_extra], null);
  if p_id = auth.uid() and p_role <> old.role then raise exception 'You cannot change your own main role.'; end if;
  if 'recruiter' = any(old_roles) and not 'recruiter' = any(new_roles) then
    n := unassign_leads_of(p_id);
  end if;
  update profiles set name = trim(p_name), email = lower(trim(p_email)), phone = trim(p_phone),
    role = p_role, extra_role = p_extra where id = p_id;
  update auth.users set email = lower(trim(p_email)) where id = p_id;
  if old_roles <> new_roles then
    perform log_it('Role changed', replace(format('%s: %s to %s%s', trim(p_name), array_to_string(old_roles, ' + '),
      array_to_string(new_roles, ' + '), case when n > 0 then format(': %s lead(s) unassigned', n) else '' end), '_', ' '), null, p_id);
  else
    perform log_it('User updated', format('Updated account of %s', trim(p_name)), null, p_id);
  end if;
end $$;

create or replace function update_my_profile(p_name text, p_phone text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform require_role('super_admin','admin','recruiter','interviewer');
  perform require_mobile(p_phone);
  update profiles set name = trim(p_name), phone = trim(p_phone) where id = auth.uid();
  perform log_it('Profile updated', 'Updated own profile');
end $$;
