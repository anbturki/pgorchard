-- Runs once, when the quickstart's Postgres is first made: the app's own database and login, the manager's and the loader's.
\getenv owner APP_DB_PASSWORD
\getenv manager MANAGER_DB_PASSWORD
\getenv loader LOADER_DB_PASSWORD

create role app_owner login password :'owner';
create database app owner app_owner;

create role pgorchard login createdb password :'manager';
grant app_owner to pgorchard;
grant pg_signal_backend to pgorchard;
create database pgorchard owner pgorchard;
revoke all on database pgorchard from public;

create role pgorchard_loader login password :'loader';
grant pgorchard_loader to app_owner;

\connect app
set role app_owner;
create table customers (
  id int generated always as identity primary key,
  name text not null,
  email text
);
insert into customers (name, email) values
  ('Ada', 'ada@example.com'),
  ('Grace', 'grace@example.com');
