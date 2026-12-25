-- ============================================================
-- 2026-12-25 · Chat de la clase y sacar a alguien.
-- ------------------------------------------------------------
-- Sólo AGREGA: el código publicado antes sigue funcionando con ella puesta.
-- Va ANTES del push: el código nuevo ya lee `expulsado_en` y `chat_abierto`.
-- ============================================================
set lock_timeout = '3s';

-- ------------------------------------------------------------
-- 1. SACAR A ALGUIEN
-- ------------------------------------------------------------
alter table connectalive.participantes
  add column if not exists expulsado_en timestamptz;

-- A quien sacaron ya no es de la clase: no lee nada de ella ni puede pedir,
-- subir o escribir. Su propio renglón sí lo ve (así su pantalla se entera).
create or replace function connectalive.es_participante_de(p_sala uuid)
returns boolean language sql stable security definer
set search_path to 'connectalive', 'pg_temp' as $$
  select exists (
    select 1 from connectalive.participantes p
    where p.sala_id = p_sala and p.user_id = auth.uid() and p.expulsado_en is null
  );
$$;

create or replace function connectalive.mi_participante_en(p_sala uuid)
returns uuid language sql stable security definer
set search_path to 'connectalive', 'pg_temp' as $$
  select id from connectalive.participantes
   where sala_id = p_sala and user_id = auth.uid() and expulsado_en is null;
$$;

create or replace function connectalive.mi_rol_en(p_sala uuid)
returns text language sql stable security definer
set search_path to 'connectalive', 'pg_temp' as $$
  select rol from connectalive.participantes
   where sala_id = p_sala and user_id = auth.uid() and expulsado_en is null;
$$;

alter policy sol_crear on connectalive.solicitudes with check (
  estado = 'pendiente' and participante_id = connectalive.mi_participante_en(sala_id)
);
alter policy arch_crear on connectalive.archivos with check (
  remitente_id = connectalive.mi_participante_en(sala_id)
  and (connectalive.es_dirigente_de(sala_id) or (aprobado = false and aprobado_por is null))
);
alter policy "connectalive_leer_presentaciones" on storage.objects using (
  bucket_id = 'connectalive' and name like 'presentaciones/%'
  and exists (select 1 from connectalive.participantes p
               where p.user_id = auth.uid() and p.expulsado_en is null
                 and split_part(objects.name, '/', 2) = p.sala_id::text)
);
alter policy "connectalive_subir" on storage.objects with check (
  bucket_id = 'connectalive'
  and exists (select 1 from connectalive.participantes p
               where p.user_id = auth.uid() and p.expulsado_en is null
                 and (split_part(objects.name, '/', 1) = p.sala_id::text
                      or (objects.name like 'presentaciones/%'
                          and split_part(objects.name, '/', 2) = p.sala_id::text)))
);

-- Sacar, o con `p_volver` dejarlo entrar otra vez (tendrá que abrir su enlace).
create or replace function connectalive.sacar_de_sala(p_participante uuid, p_volver boolean default false)
returns void language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
declare p connectalive.participantes; dir uuid;
begin
  select * into p from connectalive.participantes where id = p_participante;
  if p.id is null or not connectalive.es_dirigente_de(p.sala_id) then
    raise exception 'Sólo el dirigente puede sacar a alguien' using errcode = '42501';
  end if;
  if p.rol = 'dirigente' then raise exception 'El dirigente no se puede sacar a sí mismo'; end if;

  if p_volver then
    update connectalive.participantes set expulsado_en = null where id = p.id;
    return;
  end if;

  update connectalive.participantes
     set expulsado_en = now(), salido_en = coalesce(salido_en, now()), voz_activa = false
   where id = p.id;
  update connectalive.solicitudes set estado = 'revocada', resuelta_en = now()
   where participante_id = p.id and estado in ('pendiente', 'aprobada');
  -- Si tenía la pizarra o las diapositivas, regresan al dirigente.
  dir := connectalive.mi_participante_en(p.sala_id);
  update connectalive.salas set
     pizarra_controlador_id = case when pizarra_controlador_id = p.id then dir else pizarra_controlador_id end,
     presentacion_presentador_id = case when presentacion_presentador_id = p.id then dir else presentacion_presentador_id end
   where id = p.sala_id and p.id in (pizarra_controlador_id, presentacion_presentador_id);
end $$;
revoke all on function connectalive.sacar_de_sala(uuid, boolean) from public, anon;
grant execute on function connectalive.sacar_de_sala(uuid, boolean) to authenticated;

-- Igual que antes, más la puerta cerrada a quien sacaron.
create or replace function connectalive.unirse_a_sala(p_codigo text, p_nombre text default null)
returns jsonb language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
declare s connectalive.salas; rol_nuevo text; p connectalive.participantes; nombre_final text;
begin
  if auth.uid() is null then
    raise exception 'Hace falta iniciar sesión' using errcode = '42501';
  end if;
  select * into s from connectalive.salas
   where codigo = upper(btrim(p_codigo)) or codigo_alumnos = upper(btrim(p_codigo)) limit 1;
  if s.id is null then raise exception 'Ese código no existe. Revisa las letras.'; end if;
  if s.cerrada_en is not null then raise exception 'Esta clase ya terminó.'; end if;

  if s.dirigente_id = auth.uid() then
    rol_nuevo := 'dirigente';
  elsif s.codigo_alumnos = upper(btrim(p_codigo)) then
    rol_nuevo := 'alumno';
  else
    rol_nuevo := 'oyente';
  end if;

  select * into p from connectalive.participantes where sala_id = s.id and user_id = auth.uid();
  if p.expulsado_en is not null then
    raise exception 'El dirigente te sacó de esta clase. Si fue un error, pídele que te deje volver.';
  end if;

  if p.id is null then
    if rol_nuevo = 'oyente' and not s.abierta_a_oyentes then
      raise exception 'Esta clase es sólo para alumnos con código.';
    end if;
    select coalesce(nullif(btrim(p_nombre), ''),
                    nullif(u.raw_user_meta_data->>'nombre_mostrar', ''),
                    split_part(u.email, '@', 1))
      into nombre_final from auth.users u where u.id = auth.uid();
    insert into connectalive.participantes (sala_id, user_id, nombre_mostrar, rol)
    values (s.id, auth.uid(), left(nombre_final, 60), rol_nuevo)
    returning * into p;
  else
    update connectalive.participantes
       set salido_en = null,
           rol = case when p.rol = 'oyente' and rol_nuevo = 'alumno' and not p.rol_fijado
                      then 'alumno' else p.rol end
     where id = p.id
    returning * into p;
  end if;

  return jsonb_build_object('sala_id', s.id, 'participante_id', p.id, 'rol', p.rol);
end $$;

-- ------------------------------------------------------------
-- 2. CHAT
-- ------------------------------------------------------------
-- Apagado = sólo escribe el dirigente (los demás siguen leyendo).
alter table connectalive.salas
  add column if not exists chat_abierto boolean not null default true;
grant select (chat_abierto) on connectalive.salas to authenticated;

create table if not exists connectalive.mensajes (
  id uuid primary key default gen_random_uuid(),
  sala_id uuid not null references connectalive.salas(id) on delete cascade,
  participante_id uuid not null references connectalive.participantes(id) on delete cascade,
  texto text not null check (length(texto) <= 1000),
  -- Quitar un mensaje lo vacía en vez de borrar el renglón: Realtime no filtra
  -- por sala los DELETE y a los demás no les llegaría.
  borrado boolean not null default false,
  creado_en timestamptz not null default now()
);
create index if not exists mensajes_sala_idx on connectalive.mensajes (sala_id, creado_en desc);
create index if not exists mensajes_participante_idx on connectalive.mensajes (participante_id, creado_en desc);
alter table connectalive.mensajes enable row level security;
-- Se escribe sólo por las funciones de abajo.
revoke insert, update, delete on connectalive.mensajes from anon, authenticated;
grant select on connectalive.mensajes to authenticated;
drop policy if exists mensajes_leer on connectalive.mensajes;
create policy mensajes_leer on connectalive.mensajes
  for select using (connectalive.es_participante_de(sala_id));

create or replace function connectalive.chat_enviar(p_sala uuid, p_texto text)
returns connectalive.mensajes language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
declare yo uuid := connectalive.mi_participante_en(p_sala);
        s connectalive.salas; m connectalive.mensajes;
        limpio text := btrim(coalesce(p_texto, ''), E' \n\r\t');
begin
  if yo is null then raise exception 'No estás en esta clase' using errcode = '42501'; end if;
  select * into s from connectalive.salas where id = p_sala;
  if s.cerrada_en is not null then raise exception 'Esta clase ya terminó.'; end if;
  if not s.chat_abierto and s.dirigente_id <> auth.uid() then
    raise exception 'Por ahora sólo escribe el dirigente.';
  end if;
  if limpio = '' then raise exception 'Escribe un mensaje.'; end if;
  if length(limpio) > 1000 then raise exception 'El mensaje es muy largo (máximo 1,000 letras).'; end if;
  if (select count(*) from connectalive.mensajes
       where participante_id = yo and creado_en > now() - interval '10 seconds') >= 6 then
    raise exception 'Vas muy rápido. Espera unos segundos.';
  end if;
  insert into connectalive.mensajes (sala_id, participante_id, texto)
  values (p_sala, yo, limpio) returning * into m;
  return m;
end $$;

-- El dirigente quita cualquiera; cada quien, los suyos.
create or replace function connectalive.chat_borrar(p_id uuid)
returns void language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
begin
  update connectalive.mensajes m set texto = '', borrado = true
   where m.id = p_id
     and (connectalive.es_dirigente_de(m.sala_id)
          or m.participante_id = connectalive.mi_participante_en(m.sala_id));
  if not found then raise exception 'No puedes quitar ese mensaje' using errcode = '42501'; end if;
end $$;
revoke all on function connectalive.chat_enviar(uuid, text), connectalive.chat_borrar(uuid) from public, anon;
grant execute on function connectalive.chat_enviar(uuid, text), connectalive.chat_borrar(uuid) to authenticated;

-- Al terminar la clase el chat se borra, como los archivos.
create or replace function connectalive.salir_de_sala(p_sala uuid, p_terminar boolean default false)
returns void language plpgsql security definer
set search_path to 'connectalive', 'pg_temp' as $$
begin
  update connectalive.participantes set salido_en = now()
   where sala_id = p_sala and user_id = auth.uid();
  if p_terminar and connectalive.es_dirigente_de(p_sala) then
    update connectalive.salas set cerrada_en = now(), pizarra_abierta = false
     where id = p_sala and cerrada_en is null;
    delete from connectalive.mensajes where sala_id = p_sala;
  end if;
end $$;

do $$
begin
  perform 1 from pg_publication_tables
   where pubname = 'supabase_realtime' and schemaname = 'connectalive' and tablename = 'mensajes';
  if not found then
    alter publication supabase_realtime add table connectalive.mensajes;
  end if;
end $$;
