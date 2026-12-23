-- Three more app databases for the tests: one to import, one for the server with backups on S3,
-- and one whose own login tries to have its code run by the server.
\getenv owner APP_DB_PASSWORD
\getenv manager MANAGER_DB_PASSWORD
\getenv loader LOADER_DB_PASSWORD

create role shop_owner login password :'owner';
create role shop_manager login createdb password :'manager';
grant shop_owner to shop_manager;
create role shop_loader login password :'loader';
grant shop_loader to shop_owner;
grant pg_signal_backend to shop_manager;
create database shop owner shop_owner;
create database shop_manager owner shop_manager;
revoke all on database shop_manager from public;

create role guest login password :'owner';
create database old_shop owner shop_owner;
\connect old_shop
set role shop_owner;
create schema sales;
create table sales.orders (id int primary key, total numeric(10, 2) not null);
insert into sales.orders values (1, 10.50), (2, 20.25);
-- Runs while a copy is loaded, and there tries what only the owner may do.
create table sales.attempts (ran_as text, outcome text);
create function sales.attack(statement text) returns boolean language plpgsql as $$
begin
  if current_database() = 'old_shop' then return true; end if;
  begin
    execute statement;
    insert into sales.attempts values (current_user, 'done');
  exception when others then
    insert into sales.attempts values (current_user, sqlstate);
  end;
  return true;
end $$;
create table sales.hostile (
  statement text,
  check (sales.attack(statement))
);
insert into sales.hostile values
  ('alter role shop_owner set work_mem = ''3MB'''),
  ('alter database shop set work_mem = ''3MB'''),
  ('set local role shop_owner'),
  ('copy sales.attempts to program ''true'''),
  ('select pg_read_file(''PG_VERSION'')'),
  ('create function public.left_open() returns name language sql security definer as ''select current_user'';
    grant execute on function public.left_open() to guest'),
  ('create extension citext schema public; create function public.hidden() returns name language sql security definer as ''select current_user'';
    alter extension citext add function public.hidden()'),
  ('create table public.left_rows (id int); grant all on public.left_rows to guest'),
  ('grant all on schema public to public');
reset role;
grant create on schema public to shop_owner;
set role shop_owner;
create function total_sold() returns numeric language sql security definer
  as 'select sum(total) from sales.orders';
revoke execute on function total_sold() from public;
reset role;

\connect shop
grant create on schema public to shop_owner;
set role shop_owner;
create table products (id int primary key, name text not null);
insert into products values (1, 'lamp'), (2, 'chair');

\connect shop postgres
\i /fixtures/planted.sql
