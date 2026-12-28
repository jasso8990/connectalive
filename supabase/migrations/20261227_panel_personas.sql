-- Administrar las cuentas de ConnectaLive desde smrt-app.org/admin (Juan, 2026-12-27): regalar un plan por unos días
-- (lo que antes se hacía con un insert a mano en `autorizados`) y quitarlo. Lo llama sólo `panel-resumen` (repo
-- ventas) con la llave de servicio. Va DESPUÉS de 20261227_planner_panel_personas.sql (repo Planner3D), que crea
-- public.panel_bitacora.
alter table connectalive.autorizados add column if not exists cortesia_hasta timestamptz;
-- Las altas a mano de antes (sin Stripe) también son de regalo.
update connectalive.autorizados set cortesia_hasta = coalesce(vence_en, '2099-12-31') where stripe_subscription_id is null and cortesia_hasta is null;

-- Stripe manda, menos cuando lo que trae vence antes que el regalo (una suscripción vieja ya cancelada).
create or replace function connectalive.plan_amarrar_stripe(p_user_id uuid, p_customer text, p_sub text, p_plan text, p_vence_en timestamptz)
returns void language plpgsql security definer set search_path = connectalive, pg_temp as $$
begin
  insert into connectalive.autorizados (user_id, plan_slug, vence_en, stripe_customer_id, stripe_subscription_id, notas)
  values (p_user_id, p_plan, p_vence_en, p_customer, p_sub, 'Alta por Stripe Checkout')
  on conflict (user_id) do update
    set plan_slug = case when autorizados.cortesia_hasta > now() and excluded.vence_en <= now() then autorizados.plan_slug else excluded.plan_slug end,
        vence_en = case when autorizados.cortesia_hasta > now() and excluded.vence_en <= now() then autorizados.vence_en else excluded.vence_en end,
        cortesia_hasta = case when excluded.vence_en <= now() then autorizados.cortesia_hasta end,
        stripe_customer_id = excluded.stripe_customer_id,
        stripe_subscription_id = excluded.stripe_subscription_id;
end $$;

create or replace function public.connectalive_panel_gente() returns jsonb
language sql stable security definer set search_path = '' as $$
  with ids as (
    select user_id as id from connectalive.autorizados
    union select dirigente_id from connectalive.salas
    union select user_id from connectalive.participantes
    union select dueno_id from connectalive.tableros
    union select au.id from connectalive.maestros m join auth.users au on lower(au.email) = lower(m.correo)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', u.id, 'correo', lower(u.email), 'alta', u.created_at, 'ultimo_acceso', u.last_sign_in_at,
    'nombre', coalesce((select m.nombre from connectalive.maestros m where lower(m.correo) = lower(u.email) limit 1),
                       (select p.nombre_mostrar from connectalive.participantes p where p.user_id = u.id order by p.unido_en desc limit 1),
                       u.raw_user_meta_data ->> 'nombre_mostrar', ''),
    'estado', x.estado, 'tono', case x.estado when 'Sin plan' then 'gris' when 'Vencido' then 'naranja' else 'verde' end,
    'linea', case when x.estado = 'Sin plan' then case when exists (select 1 from connectalive.maestros m where lower(m.correo) = lower(u.email))
                                                       then 'Maestro en la cuenta de otra persona' else 'Usa lo gratis' end
                  else coalesce(pl.nombre, a.plan_slug) || ' · ' || case when x.estado = 'Vencido' then 'venció el ' else 'hasta el ' end
                       || coalesce(to_char(a.vence_en at time zone 'America/Tijuana', 'DD/MM/YYYY'), 'sin fecha') end,
    'datos', (select count(*) from connectalive.salas s where s.dirigente_id = u.id) || ' sala(s) · '
             || (select coalesce(sum(z.minutos), 0) from connectalive.uso_minutos z where z.cuenta_id = u.id and z.mes = date_trunc('month', now())::date) || ' minuto(s) este mes',
    'puede', case x.estado when 'Pagando' then '[]'::jsonb when 'De regalo' then '["regalar","quitar"]'::jsonb else '["regalar"]'::jsonb end,
    'bitacora', public.panel_bitacora_de('connectalive', u.id)) order by a.user_id is null, u.created_at desc), '[]'::jsonb)
  from ids join auth.users u on u.id = ids.id and u.email is not null
  left join connectalive.autorizados a on a.user_id = u.id
  left join connectalive.planes pl on pl.slug = a.plan_slug
  cross join lateral (select case when a.user_id is null or a.plan_slug is null then 'Sin plan'
                                  when a.vence_en is not null and a.vence_en <= now() then 'Vencido'
                                  when a.cortesia_hasta > now() then 'De regalo'
                                  else 'Pagando' end as estado) x
$$;

-- p_accion: 'regalar' (p_valor = 'plan:días', p. ej. 'grupo:30') o 'quitar'. A quien paga en Stripe no se le toca.
create or replace function public.connectalive_panel_cambiar(p_id uuid, p_accion text, p_valor text, p_quien text) returns void
language plpgsql security definer set search_path = '' as $$
declare a connectalive.autorizados; v_plan text; v_nombre text; v_dias int; v_hasta timestamptz; v_regalo boolean; v_detalle text;
begin
  if not exists (select 1 from auth.users where id = p_id) then raise exception 'Esa cuenta no existe.'; end if;
  if coalesce(btrim(p_quien), '') = '' then raise exception 'Falta quién hace el cambio.'; end if;
  select * into a from connectalive.autorizados where user_id = p_id for update;
  v_regalo := coalesce(a.cortesia_hasta > now(), false);
  if a.user_id is not null and not v_regalo and a.plan_slug is not null and coalesce(a.vence_en > now(), true) then
    raise exception 'Paga en Stripe: su plan se cambia en Membresías.';
  end if;
  if p_accion = 'regalar' then
    if coalesce(p_valor, '') !~ '^[a-z]+:[0-9]{1,3}$' then raise exception 'Elige el plan y de 1 a 365 días.'; end if;
    v_plan := split_part(p_valor, ':', 1); v_dias := split_part(p_valor, ':', 2)::int;
    select nombre into v_nombre from connectalive.planes where slug = v_plan;
    if v_nombre is null then raise exception 'Ese plan no existe.'; end if;
    if v_dias not between 1 and 365 then raise exception 'Escribe de 1 a 365 días.'; end if;
    v_hasta := now() + make_interval(days => v_dias);
    insert into connectalive.autorizados (user_id, plan_slug, vence_en, cortesia_hasta, notas)
    values (p_id, v_plan, v_hasta, v_hasta, 'De regalo, desde el panel de SMRT-APP')
    on conflict (user_id) do update set plan_slug = excluded.plan_slug, vence_en = excluded.vence_en, cortesia_hasta = excluded.cortesia_hasta;
    v_detalle := format('Plan %s de regalo hasta el %s', v_nombre, to_char(v_hasta at time zone 'America/Tijuana', 'DD/MM/YYYY'));
  elsif p_accion = 'quitar' then
    if not v_regalo then raise exception 'No tiene plan de regalo.'; end if;
    update connectalive.autorizados set vence_en = now(), cortesia_hasta = null where user_id = p_id;
    v_detalle := 'Se quitó el plan de regalo';
  else raise exception 'Esa acción no existe.';
  end if;
  insert into public.panel_bitacora (app, persona, detalle, quien) values ('connectalive', p_id, v_detalle, left(btrim(p_quien), 200));
end $$;

revoke all on function public.connectalive_panel_gente(), public.connectalive_panel_cambiar(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.connectalive_panel_gente(), public.connectalive_panel_cambiar(uuid, text, text, text) to service_role;
