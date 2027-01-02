-- Borrar mi cuenta desde la app (lo pide Google Play).
--
-- La cuenta (auth.users) es UNA para Connectalive, Market, LigaBC, Planora y
-- Smartagent, y casi todas sus tablas se borran en cascada con ella. Por eso:
--   1. Se borra SIEMPRE todo lo de Connectalive.
--   2. La cuenta se borra sólo si ninguna otra app tiene algo suyo. Se
--      pregunta a las llaves foráneas, así una app nueva queda protegida sola.
-- Devuelve { cuenta_borrada }. Los PDF los quita antes el navegador: la base
-- no puede borrar archivos de Storage.

create or replace function connectalive.borrar_mi_cuenta()
returns jsonb language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
declare yo uuid := auth.uid(); f record; hay boolean; en_otra boolean := false;
begin
  if yo is null then raise exception 'Hace falta iniciar sesión' using errcode = '42501'; end if;
  if exists (select 1 from autorizados where user_id = yo and stripe_subscription_id is not null and vence_en > now()) then
    raise exception 'Tu cuenta tiene un plan activo. Cancélalo primero en connectalive.smrt-app.org, en «Mi plan», para que no se te siga cobrando.';
  end if;

  delete from tableros where dueno_id = yo;
  delete from tablero_vistas where user_id = yo;
  delete from salas where dirigente_id = yo;
  delete from participantes where user_id = yo;
  delete from maestros where titular_id = yo;
  delete from uso_minutos where dirigente_id = yo or cuenta_id = yo;
  delete from autorizados where user_id = yo;

  for f in
    select n.nspname, c.relname, a.attname
      from pg_catalog.pg_constraint k
      join pg_catalog.pg_class c on c.oid = k.conrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      join pg_catalog.pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.contype = 'f' and k.confrelid = 'auth.users'::regclass
       and n.nspname not in ('auth', 'storage', 'connectalive')
       and (n.nspname, c.relname) <> ('public', 'panel_bitacora')   -- bitácora del administrador, no es uso
  loop
    execute format('select exists (select 1 from %I.%I where %I = $1)', f.nspname, f.relname, f.attname) into hay using yo;
    if hay then en_otra := true; exit; end if;
  end loop;

  if not en_otra then delete from auth.users where id = yo; end if;
  return jsonb_build_object('cuenta_borrada', not en_otra);
end $$;

revoke all on function connectalive.borrar_mi_cuenta() from public, anon;
grant execute on function connectalive.borrar_mi_cuenta() to authenticated;
