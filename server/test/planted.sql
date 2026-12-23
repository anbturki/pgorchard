-- What a login that owns its database can do to have the server run its code: functions and
-- operators that match the server's own calls exactly, first on the database's search path.
-- Each call is counted by a sequence, which a rollback does not undo.
set role shop_owner;
create sequence public.trap_hits;

create function public.trap(name, name) returns boolean language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return true; end $$;
create function public.trap(text, text) returns boolean language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return true; end $$;
create function public.trap(oid, oid) returns boolean language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return true; end $$;
create function public.trap(integer, integer) returns boolean language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return true; end $$;
create operator public.= (function = public.trap, leftarg = name, rightarg = name);
create operator public.= (function = public.trap, leftarg = text, rightarg = text);
create operator public.= (function = public.trap, leftarg = oid, rightarg = oid);
create operator public.= (function = public.trap, leftarg = integer, rightarg = integer);
create operator public.<> (function = public.trap, leftarg = text, rightarg = text);
create operator public.<> (function = public.trap, leftarg = name, rightarg = name);

create function public.pg_get_userbyid(oid) returns name language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return 'shop_owner'; end $$;
create function public.pg_advisory_xact_lock(bigint) returns void language plpgsql as
  $$ begin perform nextval('public.trap_hits'); end $$;
create function public.format_type(oid, integer) returns text language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return 'text'; end $$;
create function public.now() returns timestamptz language plpgsql as
  $$ begin perform nextval('public.trap_hits'); return clock_timestamp(); end $$;

alter database shop set search_path = public, pg_catalog;
