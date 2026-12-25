// Clase en vivo.
//
// Junta tres piezas:
//   1) Supabase — estado (sala, participantes, solicitudes, archivos) y realtime.
//   2) LiveKit — audio/video/pantalla en vivo.
//   3) Netlify Functions — emite el JWT de LiveKit y sube/baja permisos.
//
// El rol del navegador NO decide nada por sí solo: se lee de la base. Cada
// vez que el dirigente cambia un rol o da/quita voz, `permiso` lo refleja en
// LiveKit en caliente (sin reconectar).

import { sb } from "./supabase.js";
import { requireUser, postConSesion, rutaDeEntrada } from "./auth.js";
import { conectarSala, cargarLivekit, aparatosGuardados, guardarAparato, OPCIONES_PANTALLA } from "./livekit.js";
import { STORAGE_BUCKET, PERMISO_ENDPOINT } from "./config.js";
import { crearPizarra } from "./pizarra.js";
import { crearVisor, contarPaginas } from "./diapositivas.js";
import { escapar, copiar, pantallaCompleta, mantenerDespierta } from "./util.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const salaId = location.pathname.split("/").pop();
if (!/^[0-9a-f-]{36}$/i.test(salaId)) location.replace("/inicio");

const user = await requireUser();

// Modo control (`?control=1`): la tableta del dirigente escribe en la pizarra
// o pasa diapositivas mientras la PC transmite la cámara. No se conecta a
// LiveKit: con la misma identidad sacaría a la PC, y así no gasta minutos.
const modoControl = new URLSearchParams(location.search).get("control") === "1";
if (modoControl) document.body.classList.add("modo-tableta");

// Qué ve cada quien cuando hay pizarra o diapositivas: sólo al maestro,
// ambos lado a lado, o sólo el contenido. Es de este navegador nada más.
const VISTAS = ["maestro", "ambos", "contenido"];
let vista = "ambos";
try { if (VISTAS.includes(localStorage.getItem("cl-vista"))) vista = localStorage.getItem("cl-vista"); } catch {}

// Columnas de `salas` que lee el navegador (el código de alumnos NO: ese se
// pide aparte y sólo se lo da la base al dirigente).
const COLS_PART = "id, user_id, rol, nombre_mostrar, voz_activa, salido_en, expulsado_en";
const COLS_MENSAJE = "id, participante_id, texto, borrado, creado_en";
const COLS_SALA = "id,codigo,nombre,descripcion,dirigente_id,cerrada_en,abierta_a_oyentes,chat_abierto," +
  "pizarra_abierta,pizarra_controlador_id,presentacion_storage_path,presentacion_nombre," +
  "presentacion_paginas,presentacion_pagina_actual,presentacion_presentador_id";

// --- Estado en memoria -----------------------------------------------------
let sala = null;
let yo = null;                      // mi renglón de participantes
let participantes = new Map();      // id → renglón
let solicitudes = [];
let archivos = [];
let mensajes = [];                  // chat, del más viejo al más nuevo
let sinLeer = 0;
let room = null;                    // LiveKit Room
let LK = null;                      // namespace LivekitClient
let pizarra = null;                 // módulo pizarra.js (null si está cerrada)
let visor = null;                   // visor de diapositivas (null si no hay)
let dpPrevia = null;                // diapositiva que MIRA quien presenta sin proyectarla
let pdfCargado = null;              // ruta del PDF abierto en el visor
let latido = null;
let repaso = null;                  // relectura de la clase cada tanto (ver `resincronizar`)
let terminada = false;              // ya se enseñó la pantalla final: nada más se pinta
let quiero = { mic: false, cam: false, pantalla: false }; // lo que la persona prendió (para reponerlo al reconectar)
let pantallaAlFrente = false;       // hay pantalla compartida y fue lo último que se abrió
let camaraFrontal = true;           // en el celular: la de enfrente (espejo) o la de atrás

const soyDir = () => yo?.rol === "dirigente";

// --- Carga inicial ---------------------------------------------------------
async function cargarTodo() {
  const { data: s, error: eS } = await sb.from("salas").select(COLS_SALA).eq("id", salaId).maybeSingle();
  if (eS) return abortar(eS.message);
  if (!s) return abortar("No estás en esta clase. Vuelve a entrar con el enlace o el código.");
  if (s.cerrada_en) return abortar("Esta clase ya terminó.");
  sala = s;

  // Si habías salido, se marca que volviste (y si no estabas, te dice por qué).
  const { data: mio } = await sb.from("participantes").select("id, salido_en")
    .eq("sala_id", salaId).eq("user_id", user.id).maybeSingle();
  if (!mio) return abortar("No estás en esta clase. Vuelve a entrar con el enlace o el código.");
  if (mio.salido_en) {
    const { error } = await sb.rpc("unirse_a_sala", { p_codigo: s.codigo });
    if (error) return abortar(error.message);
  }

  const { data: parts, error: eP } = await sb.from("participantes")
    .select(COLS_PART)
    .eq("sala_id", salaId);
  if (eP) return abortar(eP.message);
  participantes = new Map(parts.map((p) => [p.id, p]));
  yo = parts.find((p) => p.user_id === user.id);

  const { data: sols } = await sb.from("solicitudes").select("*")
    .eq("sala_id", salaId).in("estado", ["pendiente", "aprobada"]);
  solicitudes = sols || [];

  const { data: archs } = await sb.from("archivos").select("*")
    .eq("sala_id", salaId).order("enviado_en", { ascending: false });
  archivos = archs || [];
  mensajes = await leerMensajes() || [];

  $("#sala-nombre").textContent = s.nombre;
  $("#sala-codigo").textContent = "Código " + s.codigo;
  document.title = `Connectalive — ${s.nombre}`;
  aplicarMiRol();
  pintar();
  await aplicarVista();
  return true;
}

function abortar(msg) {
  terminada = true;
  clearInterval(repaso);
  // Sin `room`, los avisos que LiveKit mande al colgar ya no pintan nada.
  const r = room;
  room = null;
  try { r?.disconnect(); } catch {}
  clearInterval(latido);
  try { pizarra?.limpiar(); } catch {}
  sb.removeAllChannels();
  document.body.className = "pantalla-luz";
  document.body.innerHTML = `<main class="portada"><section class="tarjeta"><h1>Uy…</h1><p>${escapar(msg)}</p><p><a class="btn btn-primario" href="/inicio">Volver al inicio</a></p></section></main>`;
  return false;
}

function aviso(texto, ms = 4500) {
  if (terminada) return;
  const n = $("#aviso");
  n.textContent = texto;
  n.classList.remove("oculto");
  clearTimeout(aviso._t);
  aviso._t = setTimeout(() => n.classList.add("oculto"), ms);
}

function aplicarMiRol() {
  $("#mi-rol").textContent = { dirigente: "Dirigente", alumno: "Alumno", oyente: "Oyente" }[yo.rol];
  $("#mi-rol").dataset.rol = yo.rol;

  const puedeHablar = !modoControl && (yo.rol !== "oyente" || yo.voz_activa);
  // Sin permiso de hablar, LiveKit ya le bajó todo: al reconectar no se reprende.
  if (!puedeHablar) quiero = { mic: false, cam: false, pantalla: false };
  $("#btn-mic").classList.toggle("oculto", !puedeHablar);
  $("#btn-cam").classList.toggle("oculto", !puedeHablar);
  // Los navegadores de celular no dejan compartir pantalla: ahí no sale el botón.
  $("#btn-pantalla").classList.toggle("oculto", !puedeHablar || !navigator.mediaDevices?.getDisplayMedia);
  $("#btn-mano").classList.toggle("oculto", yo.rol !== "oyente" || modoControl);
  $("#btn-aparatos").classList.toggle("oculto", modoControl);
  $("#btn-chat").classList.toggle("oculto", modoControl);
  $("#btn-pizarra").classList.toggle("oculto", yo.rol === "oyente");
  $("#btn-invitar").classList.toggle("oculto", !soyDir() || modoControl);
  $("#btn-tableta").classList.toggle("oculto", !soyDir() || modoControl);

  $("#zona-subir").classList.toggle("oculto", !puedeHablar);
  $("#zona-subir-pista").textContent = soyDir()
    ? "Se comparte con la clase. Tú eliges a quién le llega."
    : "Se manda al dirigente. Él decide a quién le llega.";
}

// --- Pintar UI -------------------------------------------------------------
function pintar() {
  if (terminada) return;
  pintarGente();
  pintarSolicitudes();
  pintarArchivos();
  pintarChat();
}

// ¿Está en la clase ahora mismo? `salido_en` sólo se marca con el botón Salir;
// quien cierra la pestaña o se queda sin internet no lo marca. LiveKit sí sabe.
// Sin video propio (tableta de control, reconectando) no hay con qué comparar.
const conectado = (p) => !room || p.id === yo.id || room.remoteParticipants.has(p.id);

const transmite = (p, fuente) => {
  const pub = room?.remoteParticipants.get(p.id)?.getTrackPublication(fuente);
  return !!pub && !pub.isMuted && !pantallasFin.has(pub.trackSid);
};

function pintarGente() {
  const grupos = { dirigente: [], alumno: [], oyente: [] };
  for (const p of participantes.values()) if (!p.salido_en && !p.expulsado_en) grupos[p.rol]?.push(p);
  for (const g of Object.values(grupos)) g.sort((a, b) => conectado(b) - conectado(a));
  $("#lista-dirigente").innerHTML = grupos.dirigente.map(fila).join("");
  $("#lista-alumnos").innerHTML = grupos.alumno.map(fila).join("");
  $("#lista-oyentes").innerHTML = grupos.oyente.map(fila).join("");
  $("#conteo-alumnos").textContent = `(${grupos.alumno.filter(conectado).length})`;
  $("#conteo-oyentes").textContent = `(${grupos.oyente.filter(conectado).length})`;
  const sacados = soyDir() ? [...participantes.values()].filter((p) => p.expulsado_en) : [];
  $("#grupo-sacados").classList.toggle("oculto", sacados.length === 0);
  $("#lista-sacados").innerHTML = sacados.map((p) => `
    <li>
      <div class="gente-nombre">${escapar(p.nombre_mostrar)}</div>
      <div class="gente-acciones"><button class="btn-mini btn-volver" data-id="${p.id}" title="Podrá entrar otra vez con su enlace">Dejar volver</button></div>
    </li>`).join("");
  if (soyDir()) {
    $$('[data-tab="gente"] .btn-sacar').forEach((b) => b.addEventListener("click", () => preguntarSacar(b.dataset.id)));
    $$('[data-tab="gente"] .btn-volver').forEach((b) => b.addEventListener("click", () => sacar(b.dataset.id, true)));
    $$('[data-tab="gente"] .btn-rol').forEach((b) => b.addEventListener("click", onCambiarRol));
    $$('[data-tab="gente"] .btn-voz').forEach((b) => b.addEventListener("click", onDarQuitarVoz));
    $$('[data-tab="gente"] .btn-apagar').forEach((b) => b.addEventListener("click", () => pedirApagar(b.dataset.apagar, [b.dataset.id])));
    const conMic = [...participantes.values()].filter((p) => p.user_id !== user.id && transmite(p, "microphone"));
    $("#btn-silenciar-todos").classList.toggle("oculto", conMic.length === 0);
  }
}

function fila(p) {
  const eresTu = p.user_id === user.id ? '<span class="chip-mini">tú</span>' : "";
  const esta = conectado(p);
  let acciones = "";
  if (soyDir() && p.user_id !== user.id) {
    if (transmite(p, "microphone")) {
      acciones += `<button class="btn-mini btn-apagar" data-id="${p.id}" data-apagar="mic" title="Le apaga el micrófono; puede volver a prenderlo">Silenciar</button>`;
    }
    if (transmite(p, "screen_share")) {
      acciones += `<button class="btn-mini btn-apagar" data-id="${p.id}" data-apagar="pantalla" title="Deja de compartir su pantalla">Quitar su pantalla</button>`;
    }
    // Tres cosas distintas: la palabra (momentánea, sigue de oyente) y los
    // cambios de rol (alumno ↔ oyente, para quien entró con el enlace
    // equivocado). Por eso cada botón dice qué hace.
    if (p.rol === "oyente") {
      acciones += `
        <button class="btn-mini btn-voz${p.voz_activa ? "" : " verde"}" data-id="${p.id}" data-voz="${p.voz_activa ? "0" : "1"}"
          title="${p.voz_activa ? "Vuelve a sólo ver y oír" : "Habla un momento y sigue siendo oyente"}">${p.voz_activa ? "Quitar la palabra" : "Dar la palabra"}</button>
        <button class="btn-mini btn-rol" data-id="${p.id}" data-nuevo="alumno"
          title="Cambia su rol: se queda como alumno toda la clase">Cambiar a alumno</button>`;
    } else if (p.rol === "alumno") {
      acciones += `<button class="btn-mini btn-rol" data-id="${p.id}" data-nuevo="oyente"
        title="Cambia su rol: sólo ve y oye (puede levantar la mano)">Cambiar a oyente</button>`;
    }
    acciones += `<button class="btn-mini btn-sacar" data-id="${p.id}" title="Sale de la clase y no puede volver a entrar">Sacar</button>`;
  }
  const marca = p.voz_activa && p.rol === "oyente" ? '<span class="chip-mini verde">tiene la palabra</span>' : "";
  return `
    <li${esta ? "" : ' class="sin-conexion"'}>
      <div class="gente-nombre">${escapar(p.nombre_mostrar)} ${eresTu} ${marca}${esta ? "" : ' <span class="chip-mini">sin conexión</span>'}</div>
      ${acciones ? `<div class="gente-acciones">${acciones}</div>` : ""}
    </li>`;
}

// Sacar a alguien. La base le cierra la clase (y su enlace); `permiso.js` lo
// desconecta del video. «Dejar volver» deshace, por si fue un error.
function preguntarSacar(id) {
  const p = participantes.get(id);
  if (!p) return;
  $("#sacar-nombre").textContent = p.nombre_mostrar;
  const dlg = $("#dlg-sacar");
  dlg.returnValue = "";
  dlg.addEventListener("close", () => { if (dlg.returnValue === "sacar") sacar(id, false); }, { once: true });
  dlg.showModal();
}

async function sacar(id, volver) {
  const { error } = await sb.rpc("sacar_de_sala", { p_participante: id, p_volver: volver });
  if (error) return aviso(error.message);
  const p = participantes.get(id);
  if (p) {
    const ahora = new Date().toISOString();
    recibidos++;
    recibirParticipante(volver ? { ...p, expulsado_en: null }
      : { ...p, expulsado_en: ahora, salido_en: p.salido_en || ahora, voz_activa: false });
    pintar();
    pintarVideos();
  }
  if (volver) return aviso(`${p?.nombre_mostrar || "Esa persona"} ya puede entrar otra vez con su enlace.`);
  await sincronizarPermisos(id);
}

// Silenciar o quitar la pantalla de alguien: se le pide a SU navegador por el
// canal de datos de LiveKit y él apaga. No le quita el permiso (puede volver a
// prenderlo); para eso están «Quitar la palabra» y «Cambiar a oyente».
async function pedirApagar(que, ids) {
  if (!room || !ids.length) return;
  try {
    await room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ apagar: que })),
      { reliable: true, destinationIdentities: ids, topic: "cl-control" });
  } catch (err) { aviso(err.message || "No se pudo"); }
}

async function alRecibirDatos(payload, quien, _tipo, tema) {
  if (tema !== "cl-control" || !quien) return;
  let m = null;
  try { m = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
  // «Ya no comparto»: cada quien sólo puede quitar la suya.
  if (m?.finPantalla && quien.getTrackPublication("screen_share")?.trackSid === m.finPantalla) {
    pantallasFin.add(m.finPantalla);
    pintarVideos();
    pintarGente();
    return;
  }
  // Para apagar algo sólo se le hace caso al dirigente, y quién es lo dice la base.
  if (!m?.apagar || participantes.get(quien.identity)?.rol !== "dirigente") return;
  const lp = room?.localParticipant;
  if (!lp) return;
  if (m.apagar === "mic" && lp.isMicrophoneEnabled) {
    quiero.mic = false;
    await lp.setMicrophoneEnabled(false);
    aviso("El dirigente apagó tu micrófono. Cuando te toque hablar, vuelve a prenderlo.");
  } else if (m.apagar === "pantalla" && lp.isScreenShareEnabled) {
    await lp.setScreenShareEnabled(false);
    aviso("El dirigente quitó tu pantalla compartida.");
  }
  pintarBotones();
}

$("#btn-silenciar-todos").addEventListener("click", () => {
  const ids = [...participantes.values()].filter((p) => p.user_id !== user.id && transmite(p, "microphone")).map((p) => p.id);
  pedirApagar("mic", ids);
  aviso("Listo, se silenció a los demás.");
});

const etiquetaTipo = (t) => ({ mano: "levanta la mano", compartir: "quiere compartir pantalla", archivo: "quiere pasar archivo", pizarra: "quiere tomar la pizarra", presentar: "quiere presentar las diapositivas" }[t] || t);
const etiquetaEstado = (e) => ({ pendiente: "En espera", aprobada: "Autorizada", rechazada: "Rechazada", revocada: "Cerrada" }[e] || e);
const formatoTamano = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`;

function pintarSolicitudes() {
  const pendientes = solicitudes.filter((s) => s.estado === "pendiente");
  const paraMi = soyDir() ? pendientes : solicitudes.filter((s) => s.participante_id === yo.id);
  $("#badge-sol").textContent = soyDir() ? pendientes.length : "";
  $("#badge-sol").classList.toggle("oculto", !soyDir() || pendientes.length === 0);
  $("#sol-vacio").classList.toggle("oculto", paraMi.length > 0);
  $("#sol-vacio").textContent = soyDir() ? "Nadie ha pedido nada." : "No has pedido nada.";

  // La mano del oyente se ve levantada mientras su petición espera.
  const mano = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "mano" && s.estado === "pendiente");
  const conPalabra = yo.rol === "oyente" && yo.voz_activa;
  $("#btn-mano").classList.toggle("pulsando", !!mano && !conPalabra);
  $("#btn-mano").classList.toggle("con-palabra", conPalabra);
  $("#btn-mano").title = conPalabra ? "Ya terminé (soltar la palabra)" : mano ? "Bajar la mano" : "Levantar la mano";
  $("#btn-mano").setAttribute("aria-label", $("#btn-mano").title);

  if (!soyDir()) {
    $("#lista-solicitudes").innerHTML = paraMi.map((s) => `
      <li><div class="sol-nombre">Tu petición: ${etiquetaTipo(s.tipo)}</div>
          <div class="sol-estado">${etiquetaEstado(s.estado)}</div></li>`).join("");
    return;
  }
  // Arriba, los oyentes que tienen la palabra ahora mismo: es momentánea y
  // aquí se ve a quién hay que quitársela.
  const hablando = [...participantes.values()].filter((p) => p.rol === "oyente" && p.voz_activa && !p.salido_en);
  $("#sol-vacio").classList.toggle("oculto", paraMi.length + hablando.length > 0);
  $("#lista-solicitudes").innerHTML = hablando.map((p) => `
      <li class="sol-hablando">
        <div class="sol-nombre">${escapar(p.nombre_mostrar)} tiene la palabra <span class="chip-mini">oyente</span></div>
        <div class="sol-acciones">
          <button class="btn-mini btn-voz" data-id="${p.id}" data-voz="0">Quitar la palabra</button>
        </div>
      </li>`).join("") + pendientes.map((s) => {
    const p = participantes.get(s.participante_id);
    if (!p) return "";
    return `
      <li>
        <div class="sol-nombre">${escapar(p.nombre_mostrar)} ${etiquetaTipo(s.tipo)}</div>
        ${s.tipo === "mano" ? '<div class="sol-estado">Habla un momento y sigue siendo oyente.</div>' : ""}
        <div class="sol-acciones">
          <button class="btn-mini verde" data-sol="${s.id}" data-accion="aprobar">${s.tipo === "mano" ? "Dar la palabra" : "Aprobar"}</button>
          <button class="btn-mini" data-sol="${s.id}" data-accion="rechazar">Rechazar</button>
        </div>
      </li>`;
  }).join("");
  $$("[data-sol]").forEach((b) => b.addEventListener("click", onResolverSolicitud));
  $$("#lista-solicitudes .btn-voz").forEach((b) => b.addEventListener("click", onDarQuitarVoz));
}

function pintarArchivos() {
  // La base ya filtra lo que cada quien puede ver (arch_leer).
  $("#lista-archivos").innerHTML = archivos.map((a) => {
    const rem = participantes.get(a.remitente_id);
    const mio = a.remitente_id === yo.id;
    let estado = "";
    if (mio && !a.aprobado) estado = '<span class="chip-mini">esperando al dirigente</span>';
    if (a.aprobado && soyDir()) estado = `<span class="chip-mini verde">${{ solo_dirigente: "sólo tú", alumnos: "alumnos", todos: "todos" }[a.destinatarios]}</span>`;
    let acciones = "";
    if (soyDir() && !a.aprobado) {
      acciones = `<button class="btn-mini verde" data-arch="${a.id}" data-accion="autorizar">Autorizar…</button>
                  <button class="btn-mini" data-arch="${a.id}" data-accion="descartar">Descartar</button>`;
    } else if (soyDir()) {
      acciones = `<button class="btn-mini" data-arch="${a.id}" data-accion="descartar">Quitar</button>`;
    }
    return `
      <li>
        <div>
          <div class="arch-nombre">${escapar(a.nombre)}</div>
          <div class="arch-meta">de ${rem ? escapar(rem.nombre_mostrar) : "—"}${a.tamano_bytes ? " · " + formatoTamano(a.tamano_bytes) : ""}</div>
          ${estado}
        </div>
        <div class="arch-acciones">
          ${a.aprobado || soyDir() || mio ? `<button class="btn-mini" data-descargar="${a.id}">Descargar</button>` : ""}
          ${acciones}
        </div>
      </li>`;
  }).join("") || '<li class="vacio">Todavía no hay archivos.</li>';
  $$("[data-arch]").forEach((b) => b.addEventListener("click", onArchivoAccion));
  $$("[data-descargar]").forEach((b) => b.addEventListener("click", onDescargar));
}

// --- Roles y solicitudes (dirigente) ---------------------------------------
async function onCambiarRol(e) {
  const { id, nuevo } = e.currentTarget.dataset;
  const { error } = await sb.from("participantes")
    .update({ rol: nuevo, voz_activa: false, rol_fijado: true }).eq("id", id);
  if (error) return aviso(error.message);
  await sincronizarPermisos(id);
}

async function onDarQuitarVoz(e) {
  const { id, voz } = e.currentTarget.dataset;
  const { error } = await sb.from("participantes").update({ voz_activa: voz === "1" }).eq("id", id);
  if (error) return aviso(error.message);
  if (voz === "0") {
    // Si tenía la mano arriba, se cierra.
    await sb.from("solicitudes").update({ estado: "revocada", resuelta_en: new Date().toISOString() })
      .eq("participante_id", id).eq("tipo", "mano").eq("estado", "aprobada");
  }
  await sincronizarPermisos(id);
}

async function onResolverSolicitud(e) {
  const { sol: solId, accion } = e.currentTarget.dataset;
  const sol = solicitudes.find((s) => s.id === solId);
  if (!sol) return;
  const ahora = new Date().toISOString();

  if (accion !== "aprobar") {
    await sb.from("solicitudes").update({ estado: "rechazada", resuelta_en: ahora }).eq("id", solId);
    return;
  }
  const { error } = await sb.from("solicitudes").update({ estado: "aprobada", resuelta_en: ahora }).eq("id", solId);
  if (error) return aviso(error.message);

  const p = participantes.get(sol.participante_id);
  if (sol.tipo === "mano" || (sol.tipo === "compartir" && p?.rol === "oyente")) {
    // Hablar o compartir pantalla pide publicar en LiveKit: al oyente se le da voz.
    await sb.from("participantes").update({ voz_activa: true }).eq("id", sol.participante_id);
    await sincronizarPermisos(sol.participante_id);
  } else if (sol.tipo === "pizarra") {
    await sb.from("salas").update({ pizarra_abierta: true, pizarra_controlador_id: sol.participante_id }).eq("id", salaId);
  } else if (sol.tipo === "presentar") {
    await sb.from("salas").update({ presentacion_presentador_id: sol.participante_id }).eq("id", salaId);
  }
}

async function sincronizarPermisos(participanteId) {
  try {
    const r = await postConSesion(PERMISO_ENDPOINT, { salaId, participanteId });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `permiso ${r.status}`);
  } catch (err) {
    aviso(`El cambio quedó guardado, pero el video no lo reflejó: ${err.message}`);
  }
}

// --- Archivos ----------------------------------------------------------------
function elegirDestinatarios(nombre) {
  return new Promise((res) => {
    $("#dlg-archivo-nombre").textContent = nombre;
    const dlg = $("#dlg-destinatarios");
    dlg.returnValue = "";
    dlg.addEventListener("close", () => {
      res(dlg.returnValue === "ok" ? dlg.querySelector('input[name="dest"]:checked').value : null);
    }, { once: true });
    dlg.showModal();
  });
}

$("#input-archivo").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  if (f.size > 50 * 1024 * 1024) return aviso("El archivo debe pesar menos de 50 MB.");

  const ruta = `${salaId}/${yo.id}/${Date.now()}_${f.name.replace(/[^\w.\-]+/g, "_")}`;
  let dest = "solo_dirigente";
  if (soyDir()) {
    dest = await elegirDestinatarios(f.name);
    if (!dest) return;
  }
  aviso(`Subiendo ${f.name}…`, 60000);
  const { error: eUp } = await sb.storage.from(STORAGE_BUCKET).upload(ruta, f, { upsert: false });
  if (eUp) return aviso("No se pudo subir: " + eUp.message);

  const fila = {
    sala_id: salaId, remitente_id: yo.id, nombre: f.name, storage_path: ruta,
    tamano_bytes: f.size, destinatarios: dest, aprobado: soyDir(),
  };
  if (soyDir()) Object.assign(fila, { aprobado_por: yo.id, aprobado_en: new Date().toISOString() });
  const { error } = await sb.from("archivos").insert(fila);
  if (error) {
    await sb.storage.from(STORAGE_BUCKET).remove([ruta]).catch(() => {});
    return aviso("No se pudo registrar el archivo: " + error.message);
  }
  aviso(soyDir() ? "Archivo compartido." : "Archivo enviado al dirigente.");
});

async function onArchivoAccion(e) {
  const { arch: id, accion } = e.currentTarget.dataset;
  const a = archivos.find((x) => x.id === id);
  if (!a) return;
  if (accion === "descartar") {
    if (!confirm(`¿Quitar «${a.nombre}»?`)) return;
    const { error } = await sb.from("archivos").delete().eq("id", id);
    if (error) return aviso(error.message);
    await sb.storage.from(STORAGE_BUCKET).remove([a.storage_path]).catch(() => {});
    return;
  }
  if (accion === "autorizar") {
    const dest = await elegirDestinatarios(a.nombre);
    if (!dest) return;
    const { error } = await sb.from("archivos").update({
      aprobado: true, destinatarios: dest, aprobado_por: yo.id, aprobado_en: new Date().toISOString(),
    }).eq("id", id);
    if (error) aviso(error.message);
  }
}

async function onDescargar(e) {
  const a = archivos.find((x) => x.id === e.currentTarget.dataset.descargar);
  if (!a) return;
  const { data, error } = await sb.storage.from(STORAGE_BUCKET).createSignedUrl(a.storage_path, 300, { download: a.nombre });
  if (error) return aviso(error.message);
  window.open(data.signedUrl, "_blank");
}

// --- Chat --------------------------------------------------------------------
async function leerMensajes() {
  const { data, error } = await sb.from("mensajes").select(COLS_MENSAJE)
    .eq("sala_id", salaId).order("creado_en", { ascending: false }).limit(200);
  return error ? null : data.reverse();
}

// ¿Lo está viendo? En el celular el panel queda abajo de la página.
function chatALaVista() {
  const r = $("#chat-lista").getBoundingClientRect();
  return document.visibilityState === "visible" && r.height > 0 && r.top < innerHeight - 90 && r.bottom > 0;
}

function recibirMensaje(m) {
  const i = mensajes.findIndex((x) => x.id === m.id);
  if (i >= 0) { mensajes[i] = m; return; }
  mensajes.push(m);
  mensajes.sort((a, b) => new Date(a.creado_en) - new Date(b.creado_en));
  if (m.participante_id !== yo.id && !m.borrado && !chatALaVista()) sinLeer++;
}

const conEnlaces = (t) => escapar(t).replace(/https?:\/\/[^\s<]+/g,
  (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);

function pintarChat() {
  if (sinLeer && chatALaVista()) sinLeer = 0;
  for (const n of [$("#badge-chat"), $("#badge-chat-btn")]) {
    n.textContent = sinLeer > 99 ? "99+" : sinLeer;
    n.classList.toggle("oculto", sinLeer === 0);
  }
  const puede = sala.chat_abierto || soyDir();
  $("#chat-texto").disabled = $("#chat-enviar").disabled = !puede;
  $("#chat-texto").placeholder = puede ? "Escribe un mensaje" : "Por ahora sólo escribe el dirigente";
  $("#chat-solo").classList.toggle("oculto", !soyDir());
  $("#chat-solo input").checked = !sala.chat_abierto;

  const caja = $("#chat-lista");
  const html = mensajes.map((m) => {
    const p = participantes.get(m.participante_id);
    const mio = m.participante_id === yo.id;
    const hora = new Date(m.creado_en).toLocaleTimeString("es-MX", { hour: "numeric", minute: "2-digit" });
    const quitar = !m.borrado && (mio || soyDir())
      ? `<button type="button" class="chat-quitar" data-quitar="${m.id}" title="Quitar mensaje" aria-label="Quitar mensaje">×</button>` : "";
    return `
      <li class="${mio ? "mio" : ""}">
        <div class="chat-quien">${mio ? "Tú" : escapar(p?.nombre_mostrar || "—")}${p?.rol === "dirigente" && !mio ? " · dirigente" : ""} <time>${hora}</time>${quitar}</div>
        <div class="chat-globo${m.borrado ? " borrado" : ""}">${m.borrado ? "Mensaje quitado" : conEnlaces(m.texto)}</div>
      </li>`;
  }).join("") || '<li class="vacio">Todavía no hay mensajes.</li>';
  // Sólo si cambió: repintar le quitaría la selección a quien está copiando algo.
  if (pintarChat._html === html) return;
  const abajo = caja.scrollHeight - caja.scrollTop - caja.clientHeight < 60;
  pintarChat._html = html;
  caja.innerHTML = html;
  if (abajo) caja.scrollTop = caja.scrollHeight;
}

$("#chat-lista").addEventListener("click", async (e) => {
  const id = e.target.closest("[data-quitar]")?.dataset.quitar;
  if (!id) return;
  const { error } = await sb.rpc("chat_borrar", { p_id: id });
  if (error) return aviso(error.message);
  const m = mensajes.find((x) => x.id === id);
  if (m && !terminada) {
    recibirMensaje({ ...m, texto: "", borrado: true });
    pintarChat();
  }
});

$("#form-chat").addEventListener("submit", async (e) => {
  e.preventDefault();
  const campo = $("#chat-texto");
  const texto = campo.value.trim();
  if (!texto || $("#chat-enviar").disabled) return;
  campo.value = "";
  const { data, error } = await sb.rpc("chat_enviar", { p_sala: salaId, p_texto: texto });
  if (terminada) return;
  if (error) {
    // Que no se pierda lo escrito (salvo que ya esté escribiendo otra cosa).
    if (!campo.value) campo.value = texto;
    return aviso(/fetch|network|load failed/i.test(error.message) ? "No se mandó el mensaje. Revisa tu internet." : error.message);
  }
  recibirMensaje(data);
  pintarChat();
  $("#chat-lista").scrollTop = $("#chat-lista").scrollHeight;
});

$("#chat-solo input").addEventListener("change", (e) => actualizarSala({ chat_abierto: !e.currentTarget.checked }));

$("#btn-chat").addEventListener("click", () => {
  $('.panel-tabs [data-tab="chat"]').click();
  $(".panel-lateral").scrollIntoView({ block: "end" });
  pintarChat();
  if (!esTactil) $("#chat-texto").focus();
});
// En el celular, bajar hasta el chat también cuenta como leerlo.
addEventListener("scroll", () => { if (sinLeer && !terminada) pintarChat(); }, { passive: true });

// --- Mano alzada -------------------------------------------------------------
// La palabra del oyente es momentánea: con la palabra, el mismo botón la
// suelta («Ya terminé»). Sigue siendo oyente; subir a alumno es otra cosa.
$("#btn-mano").addEventListener("click", async () => {
  if (yo.rol === "oyente" && yo.voz_activa) {
    try {
      await room?.localParticipant.setMicrophoneEnabled(false);
      await room?.localParticipant.setCameraEnabled(false);
      await room?.localParticipant.setScreenShareEnabled(false);
    } catch {}
    quiero = { mic: false, cam: false, pantalla: false };
    const { error } = await sb.rpc("soltar_palabra", { p_sala: salaId });
    if (error) return aviso(error.message);
    await sincronizarPermisos(yo.id);
    return aviso("Listo, soltaste la palabra. Si quieres volver a hablar, levanta la mano.");
  }
  const existe = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "mano" && s.estado === "pendiente");
  if (existe) {
    const { error } = await sb.from("solicitudes")
      .update({ estado: "revocada", resuelta_en: new Date().toISOString() }).eq("id", existe.id);
    if (error) aviso(error.message);
    return;
  }
  const { error } = await sb.from("solicitudes").insert({ sala_id: salaId, participante_id: yo.id, tipo: "mano" });
  if (error) return aviso(error.message);
  aviso("Levantaste la mano. El dirigente te dará la palabra.");
});

// --- Micrófono, cámara y pantalla ---------------------------------------------
// Devuelve true si quedó hecho. `quiero` guarda lo que la persona prendió
// para volver a prenderlo solo si se cae el video y se reconecta.
async function alternar(boton, activo, fn) {
  if (!room) { aviso("El video todavía se está conectando."); return false; }
  try {
    await fn(!activo);
    boton.dataset.estado = !activo ? "on" : "off";
    return true;
  } catch (err) {
    const negado = /permission|denied|NotAllowed/i.test(`${err.name} ${err.message}`);
    // En la pantalla, «negado» casi siempre es que cerró la ventana de elegir.
    aviso(negado && boton.id === "btn-pantalla" ? "No se compartió la pantalla."
      : negado ? "El navegador no dio permiso. Revísalo en el candado de la barra de direcciones."
      : err.message || "No se pudo");
    return false;
  }
}
$("#btn-mic").addEventListener("click", async (e) => {
  const activo = !!room?.localParticipant.isMicrophoneEnabled;
  if (await alternar(e.currentTarget, activo, (v) => room.localParticipant.setMicrophoneEnabled(v))) quiero.mic = !activo;
});
$("#btn-cam").addEventListener("click", async (e) => {
  const activo = !!room?.localParticipant.isCameraEnabled;
  if (await alternar(e.currentTarget, activo, (v) => room.localParticipant.setCameraEnabled(v))) quiero.cam = !activo;
});

$("#btn-pantalla").addEventListener("click", async (e) => {
  if (!room) return aviso("El video todavía se está conectando.");
  const b = e.currentTarget;
  const comparto = room.localParticipant.isScreenShareEnabled;
  if (!soyDir() && !comparto) {
    // Alumno / oyente con voz: necesita que el dirigente lo apruebe.
    const aprobada = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "compartir" && s.estado === "aprobada");
    if (!aprobada) {
      const pendiente = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "compartir" && s.estado === "pendiente");
      if (pendiente) return aviso("Ya le pediste permiso al dirigente. Espera su respuesta.");
      const { error } = await sb.from("solicitudes").insert({ sala_id: salaId, participante_id: yo.id, tipo: "compartir" });
      if (error) return aviso(error.message);
      return aviso("Le pediste permiso al dirigente para compartir tu pantalla.");
    }
  }
  // Nítido para texto y diapositivas (ver OPCIONES_PANTALLA en livekit.js).
  if (await alternar(b, comparto, (v) => room.localParticipant.setScreenShareEnabled(v, OPCIONES_PANTALLA))) quiero.pantalla = !comparto;
});

// Dejó de compartir: con el botón, desde la barra del navegador o porque el
// dirigente se la quitó. El permiso se gasta: la próxima vez se vuelve a pedir.
async function alDejarPantalla(sid) {
  quiero.pantalla = false;
  // El servidor de LiveKit tarda de 6 a 30 s en contarles a los demás que la
  // pantalla terminó, y se quedaban viendo una imagen congelada. Se les avisa directo.
  room?.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ finPantalla: sid })),
    { reliable: true, topic: "cl-control" }).catch(() => {});
  if (soyDir()) return;
  const aprobada = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "compartir" && s.estado === "aprobada");
  if (aprobada) await sb.from("solicitudes").update({ estado: "revocada", resuelta_en: new Date().toISOString() }).eq("id", aprobada.id);
}

// Celular: cámara de enfrente o de atrás (para enseñar un cuaderno, un taller…).
const esTactil = matchMedia("(pointer: coarse)").matches && navigator.maxTouchPoints > 0;
$("#btn-voltear").addEventListener("click", async (e) => {
  const pista = room?.localParticipant.getTrackPublication("camera")?.track;
  if (!pista) return;
  const b = e.currentTarget;
  b.disabled = true;
  try {
    await pista.restartTrack({ facingMode: camaraFrontal ? "environment" : "user" });
    camaraFrontal = !camaraFrontal;
    pintarVideos();
  } catch (err) {
    aviso("No se pudo cambiar de cámara: " + (err.message || err));
  } finally { b.disabled = false; }
});

// --- Vista principal: video, pizarra o diapositivas ---------------------------
// La pizarra abierta manda sobre las diapositivas; si no, las diapositivas
// (si hay PDF); si no, el video. Una pantalla compartida se pone al frente al
// empezar, y se quita de ahí si después se abre la pizarra o se mueve el PDF:
// gana lo último que se hizo. Cada quien puede cambiarlo con el selector.
async function aplicarVista() {
  if (terminada) return;
  const pz = !!sala.pizarra_abierta;
  const dp = !pz && !!sala.presentacion_storage_path;
  // En la tableta de control siempre se ve el contenido; en los demás manda
  // la vista que eligió cada quien.
  const v = modoControl ? "contenido" : vista;
  const alFrente = pantallaAlFrente && !modoControl;
  const verContenido = (pz || dp) && v !== "maestro" && !alFrente;
  $("#pizarra").classList.toggle("oculto", !pz || !verContenido);
  $("#diapositivas").classList.toggle("oculto", !dp || !verContenido);
  $("#tarima").classList.toggle("oculto", verContenido);
  document.body.dataset.vista = v;
  $("#vista-selector").classList.toggle("oculto", modoControl || !(pz || dp));
  $("#vista-contenido").textContent = pz ? "Pizarra" : "Presentación";
  $$("#vista-selector [data-vista]").forEach((b) => b.classList.toggle("activo", b.dataset.vista === (alFrente ? "maestro" : vista)));
  $("#btn-pizarra").dataset.estado = pz ? "on" : "off";
  $("#btn-diapositivas").dataset.estado = dp ? "on" : "off";
  $("#btn-diapositivas").classList.toggle("oculto", yo.rol === "oyente");
  refrescarPizarra();
  await refrescarDiapositivas(dp && verContenido);
  if (modoControl && !verContenido) {
    $("#tarima").innerHTML = soyDir()
      ? '<div class="tarima-vacia">Modo control: abre la <b>pizarra</b> o sube una <b>presentación</b> con los botones de abajo.<br>Tu cámara sigue en la PC.</div>'
      : '<div class="tarima-vacia">Aquí aparecen la pizarra o las diapositivas cuando se abran.</div>';
  }
  pintarVideos();
}

$$("#vista-selector [data-vista]").forEach((b) => b.addEventListener("click", () => {
  vista = b.dataset.vista;
  pantallaAlFrente = false;
  try { localStorage.setItem("cl-vista", vista); } catch {}
  aplicarVista();
}));

// --- Pizarra -----------------------------------------------------------------
function refrescarPizarra() {
  const abierta = !!sala.pizarra_abierta;
  const controlo = sala.pizarra_controlador_id === yo.id;
  if (abierta && !pizarra) pizarra = crearPizarra({ sb, salaId, alError: aviso });
  if (!abierta && pizarra) { pizarra.limpiar(); pizarra = null; }
  if (!pizarra) return;
  pizarra.setControlador(controlo);
  const c = participantes.get(sala.pizarra_controlador_id);
  $("#pz-estado-control").textContent = controlo ? "Tú escribes" : c ? `Escribe: ${c.nombre_mostrar}` : "Nadie escribe";
  $("#pz-recuperar").classList.toggle("oculto", !soyDir() || controlo);
  $("#pz-cerrar").classList.toggle("oculto", !soyDir());
}

async function actualizarSala(cambios) {
  const { error } = await sb.from("salas").update(cambios).eq("id", salaId);
  if (error) return aviso(error.message);
  // Quien hace el cambio lo ve ya, sin esperar a que dé la vuelta por Realtime.
  recibidos++;
  await recibirSala({ ...sala, ...cambios });
}

$("#btn-pizarra").addEventListener("click", async () => {
  if (soyDir()) {
    if (!sala.pizarra_abierta) return actualizarSala({ pizarra_abierta: true, pizarra_controlador_id: yo.id });
    if (sala.pizarra_controlador_id !== yo.id) return actualizarSala({ pizarra_controlador_id: yo.id });
    return actualizarSala({ pizarra_abierta: false });
  }
  if (yo.rol !== "alumno") return;
  if (!sala.pizarra_abierta) return aviso("El dirigente todavía no abre la pizarra.");
  if (sala.pizarra_controlador_id === yo.id) return aviso("Ya tienes la pizarra.");
  const yaPide = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "pizarra" && s.estado === "pendiente");
  if (yaPide) return aviso("Ya pediste la pizarra. Espera al dirigente.");
  const { error } = await sb.from("solicitudes").insert({ sala_id: salaId, participante_id: yo.id, tipo: "pizarra" });
  aviso(error ? error.message : "Le pediste la pizarra al dirigente.");
});
$("#pz-recuperar").addEventListener("click", () => actualizarSala({ pizarra_controlador_id: yo.id }));
$("#pz-cerrar").addEventListener("click", () => actualizarSala({ pizarra_abierta: false }));
$("#pz-fullscreen").addEventListener("click", () => pantallaCompleta($("#pizarra")));

// --- Diapositivas --------------------------------------------------------------
async function refrescarDiapositivas(visible) {
  const ruta = sala.presentacion_storage_path;
  if (!ruta && visor) {
    await visor.destruir();
    visor = null; pdfCargado = null;
    dpPrevia = null;
  }
  if (!ruta || !visible) return;

  if (!visor || pdfCargado !== ruta) {
    if (visor) { await visor.destruir(); visor = null; }
    const { data, error } = await sb.storage.from(STORAGE_BUCKET).createSignedUrl(ruta, 60 * 60 * 6);
    if (error) return aviso("No se pudo abrir la presentación: " + error.message);
    try {
      visor = await crearVisor({ fuente: data.signedUrl, canvas: $("#dp-canvas"), contenedor: $("#dp-caja") });
    } catch (err) {
      return aviso(err.message || "No se pudo abrir el PDF");
    }
    pdfCargado = ruta;
  }
  const presento = sala.presentacion_presentador_id === yo.id;
  const total = sala.presentacion_paginas || visor.total;
  const enPantalla = sala.presentacion_pagina_actual || 1;
  // La vista previa es de ESTE navegador (la tableta del que presenta): la
  // clase sigue viendo `presentacion_pagina_actual` hasta "Mostrar a todos".
  if (!presento) dpPrevia = null;
  if (dpPrevia != null) dpPrevia = Math.max(1, Math.min(dpPrevia, total));
  if (dpPrevia === enPantalla) dpPrevia = null;
  const vista = dpPrevia ?? enPantalla;
  await visor.ir(vista);

  $("#dp-pagina").textContent = `${vista} / ${total}`;
  $("#dp-pagina").classList.toggle("dp-pagina-previa", dpPrevia != null);
  $("#dp-nombre").textContent = sala.presentacion_nombre || "";
  pintarMinis(total, presento, enPantalla, vista);
  $("#dp-cerrar").classList.toggle("oculto", !soyDir());
  $("#dp-tomar").classList.toggle("oculto", !soyDir() || presento);
  const pres = participantes.get(sala.presentacion_presentador_id);
  $("#dp-estado").textContent = presento ? "Tú presentas" : pres ? `Presenta: ${pres.nombre_mostrar}` : "Nadie presenta";
}

$("#btn-diapositivas").addEventListener("click", async () => {
  const hay = !!sala.presentacion_storage_path;
  if (soyDir()) {
    if (!hay) return $("#dp-input").click();
    if (sala.pizarra_abierta) return actualizarSala({ pizarra_abierta: false });
    return cerrarPresentacion();
  }
  if (!hay) return aviso("El dirigente todavía no carga una presentación.");
  if (sala.presentacion_presentador_id === yo.id) return aviso("Ya estás presentando: usa las flechas.");
  const yaPide = solicitudes.find((s) => s.participante_id === yo.id && s.tipo === "presentar" && s.estado === "pendiente");
  if (yaPide) return aviso("Ya pediste presentar. Espera al dirigente.");
  const { error } = await sb.from("solicitudes").insert({ sala_id: salaId, participante_id: yo.id, tipo: "presentar" });
  aviso(error ? error.message : "Le pediste al dirigente controlar las diapositivas.");
});

async function cerrarPresentacion() {
  if (!confirm("¿Cerrar la presentación? Se borra el PDF.")) return;
  const ruta = sala.presentacion_storage_path;
  await actualizarSala({
    presentacion_storage_path: null, presentacion_nombre: null, presentacion_paginas: null,
    presentacion_pagina_actual: 1, presentacion_presentador_id: null,
  });
  if (ruta) sb.storage.from(STORAGE_BUCKET).remove([ruta]).catch(() => {});
}

$("#dp-input").addEventListener("change", async (e) => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  if (f.type !== "application/pdf" && !f.name.toLowerCase().endsWith(".pdf")) return aviso("Tiene que ser un PDF.");
  aviso("Subiendo la presentación…", 60000);
  try {
    const paginas = await contarPaginas(f);
    const ruta = `presentaciones/${salaId}/${Date.now()}_${f.name.replace(/[^\w.\-]+/g, "_")}`;
    const { error: eUp } = await sb.storage.from(STORAGE_BUCKET).upload(ruta, f, { upsert: false, contentType: "application/pdf" });
    if (eUp) throw eUp;
    const anterior = sala.presentacion_storage_path;
    await actualizarSala({
      presentacion_storage_path: ruta, presentacion_nombre: f.name, presentacion_paginas: paginas,
      presentacion_pagina_actual: 1, presentacion_presentador_id: yo.id, pizarra_abierta: false,
    });
    if (anterior) sb.storage.from(STORAGE_BUCKET).remove([anterior]).catch(() => {});
    aviso("Presentación lista.");
  } catch (err) {
    aviso("No se pudo subir: " + (err.message || err));
  }
});

// En lugar de flechas, quien presenta ve la ANTERIOR y la SIGUIENTE en
// miniatura. Toca una y esa se ve grande en su pantalla; la clase sigue en la
// suya hasta que toque "Mostrar a todos", que vive encima de la diapositiva.
function pintarMinis(total, presento, enPantalla, vista) {
  for (const [sel, n] of [["#dp-mini-ant", vista - 1], ["#dp-mini-sig", vista + 1]]) {
    const b = $(sel);
    const hay = presento && visor && n >= 1 && n <= total;
    b.classList.toggle("oculto", !hay);
    if (!hay) continue;
    b.classList.toggle("en-pantalla", n === enPantalla);
    b.querySelector(".dp-mini-num").textContent = n;
    const lamina = b.querySelector(".dp-mini-lamina");
    // La imagen llega cuando esté; mientras tanto se ve el hueco gris.
    if (lamina.dataset.pagina !== String(n)) {
      lamina.dataset.pagina = String(n);
      lamina.style.backgroundImage = "";
      lamina.classList.remove("lista");
      visor.miniatura(n).then((url) => {
        if (!url || lamina.dataset.pagina !== String(n)) return;
        lamina.style.backgroundImage = `url("${url}")`;
        lamina.classList.add("lista");
      });
    }
  }
  $("#dp-mando").classList.toggle("oculto", !presento || dpPrevia == null);
  $("#dp-en-pantalla").classList.toggle("oculto", !presento || dpPrevia != null);
  $("#dp-volver").textContent = `Volver a la ${enPantalla}`;
}

// Mirar la de al lado (miniatura, teclado o clicker) no toca la pantalla de la
// clase; proyectar es siempre un acto aparte.
async function mirar(delta) {
  if (sala.presentacion_presentador_id !== yo.id || !visor) return;
  const total = sala.presentacion_paginas || visor.total || 1;
  const enPantalla = sala.presentacion_pagina_actual || 1;
  const ahora = dpPrevia ?? enPantalla;
  const nueva = Math.max(1, Math.min(ahora + delta, total));
  if (nueva === ahora) return;
  dpPrevia = nueva === enPantalla ? null : nueva;
  await refrescarDiapositivas(true);
}

async function mostrarPrevia() {
  if (dpPrevia == null || sala.presentacion_presentador_id !== yo.id) return;
  const pagina = dpPrevia;
  dpPrevia = null;
  const { error } = await sb.rpc("sala_ir_a_pagina", { p_sala: salaId, p_pagina: pagina });
  if (error) { dpPrevia = pagina; aviso(error.message); }
  await refrescarDiapositivas(true);
}

async function volverDePrevia() {
  dpPrevia = null;
  await refrescarDiapositivas(true);
}

$("#dp-mini-ant").addEventListener("click", () => mirar(-1));
$("#dp-mini-sig").addEventListener("click", () => mirar(1));
$("#dp-mostrar").addEventListener("click", mostrarPrevia);
$("#dp-volver").addEventListener("click", volverDePrevia);
$("#dp-cerrar").addEventListener("click", cerrarPresentacion);
$("#dp-tomar").addEventListener("click", () => actualizarSala({ presentacion_presentador_id: yo.id }));
$("#dp-fullscreen").addEventListener("click", () => pantallaCompleta($("#diapositivas")));

document.addEventListener("keydown", (e) => {
  if (!sala || sala.pizarra_abierta || sala.presentacion_presentador_id !== yo?.id) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
  if (["ArrowLeft", "PageUp"].includes(e.key)) { e.preventDefault(); mirar(-1); }
  else if (["ArrowRight", "PageDown", " "].includes(e.key)) { e.preventDefault(); mirar(1); }
  // Con un control de presentación: las flechas miran, Enter proyecta.
  else if (e.key === "Enter") { e.preventDefault(); mostrarPrevia(); }
});

// --- Pestañas, invitar y salir ------------------------------------------------
$$(".panel-tabs .tab").forEach((t) => t.addEventListener("click", () => {
  $$(".panel-tabs .tab").forEach((x) => x.classList.toggle("activo", x === t));
  $$(".tab-contenido").forEach((c) => c.classList.toggle("activo", c.dataset.tab === t.dataset.tab));
  if (t.dataset.tab === "chat" && sala && yo) {
    pintarChat();
    $("#chat-lista").scrollTop = $("#chat-lista").scrollHeight;
  }
}));

$("#btn-invitar").addEventListener("click", async () => {
  const { data: codigoAlumnos, error } = await sb.rpc("sala_codigo_alumnos", { p_sala: salaId });
  if (error) return aviso(error.message);
  const publico = `${location.origin}/s/${sala.codigo}`;
  $("#inv-publico").textContent = publico;
  $("#inv-alumnos").textContent = `${publico}?a=${codigoAlumnos}`;
  $("#dlg-invitar").showModal();
});
$$("[data-copiar]").forEach((b) => b.addEventListener("click", () => copiar(b, $("#" + b.dataset.copiar).textContent)));
$("#inv-cerrar").addEventListener("click", () => $("#dlg-invitar").close());

$("#btn-tableta").addEventListener("click", () => {
  $("#tab-enlace").textContent = `${location.origin}/sala/${salaId}?control=1`;
  $("#dlg-tableta").showModal();
});
$("#tab-cerrar").addEventListener("click", () => $("#dlg-tableta").close());

$("#btn-salir").addEventListener("click", () => {
  // La tableta de control comparte el renglón de participante con la PC:
  // si marcara la salida, a la PC también la daría por ida.
  if (modoControl) return location.replace("/inicio");
  $("#btn-terminar").classList.toggle("oculto", !soyDir());
  $("#salir-pista").textContent = soyDir()
    ? "Si sólo sales, la clase sigue abierta y puedes volver desde Inicio. «Terminar para todos» la cierra y borra sus archivos y el chat."
    : "Puedes volver a entrar desde Inicio mientras la clase siga abierta.";
  $("#dlg-salir").showModal();
});
$("#dlg-salir").addEventListener("close", async () => {
  const v = $("#dlg-salir").returnValue;
  if (v !== "salir" && v !== "terminar") return;
  try { await room?.disconnect(); } catch {}
  clearInterval(latido);
  if (v === "terminar") {
    // Con la clase cerrada ya nadie puede entrar a bajar nada: se borran los
    // archivos y el PDF para no dejarlos para siempre en Storage.
    const rutas = archivos.map((a) => a.storage_path);
    if (sala.presentacion_storage_path) rutas.push(sala.presentacion_storage_path);
    if (rutas.length) await sb.storage.from(STORAGE_BUCKET).remove(rutas).catch(() => {});
  }
  await sb.rpc("salir_de_sala", { p_sala: salaId, p_terminar: v === "terminar" });
  location.replace("/inicio");
});

// --- Realtime ----------------------------------------------------------------
// Lo que cambia llega por Realtime; además se relee todo al conectarse el canal,
// al volver a la pestaña o a la red, y cada tanto. Antes se cargaba una vez y
// luego se escuchaba: lo que pasaba entre una cosa y la otra (o con el celular
// bloqueado) se perdía, y al maestro no le salía la mano levantada.
let canalSala = null;
let recibidos = 0;                  // avisos de Realtime recibidos (ver `resincronizar`)

async function recibirSala(nueva) {
  const antes = sala;
  // Realtime manda el renglón entero; se conserva sólo lo que usamos.
  sala = Object.fromEntries(COLS_SALA.split(",").map((k) => [k, nueva[k]]));
  if (sala.cerrada_en) return abortar("El dirigente terminó la clase. ¡Gracias por venir!");
  $("#sala-nombre").textContent = sala.nombre;
  const cambio = ["pizarra_abierta", "pizarra_controlador_id", "presentacion_storage_path",
    "presentacion_pagina_actual", "presentacion_presentador_id"].some((k) => antes[k] !== sala[k]);
  if ((sala.pizarra_abierta && !antes.pizarra_abierta)
      || (sala.presentacion_storage_path && (antes.presentacion_storage_path !== sala.presentacion_storage_path
          || antes.presentacion_pagina_actual !== sala.presentacion_pagina_actual))) pantallaAlFrente = false;
  if (antes.chat_abierto !== sala.chat_abierto) pintarChat();
  if (cambio) await aplicarVista();
  if (terminada) return;
  if (antes.pizarra_controlador_id !== yo.id && sala.pizarra_controlador_id === yo.id && !soyDir()) {
    aviso("El dirigente te dio la pizarra. Ya puedes escribir.");
  }
  if (antes.presentacion_presentador_id !== yo.id && sala.presentacion_presentador_id === yo.id && !soyDir()) {
    aviso("Ahora tú controlas las diapositivas.");
  }
}

function recibirParticipante(p) {
  const previo = participantes.get(p.id);
  if (p.user_id === user.id && p.expulsado_en) {
    return abortar("El dirigente te sacó de esta clase. Si fue un error, pídele que te deje volver.");
  }
  if (soyDir() && !p.expulsado_en && previo?.voz_activa && !p.voz_activa && p.rol === "oyente") {
    aviso(`${p.nombre_mostrar} ya no tiene la palabra.`);
  }
  participantes.set(p.id, p);
  if (p.user_id !== user.id) return;
  const antes = yo;
  yo = p;
  if (antes.rol === yo.rol && antes.voz_activa === yo.voz_activa) return;
  aplicarMiRol();
  aplicarVista();
  if (yo.rol === "alumno" && antes.rol === "oyente") aviso("El dirigente te subió a alumno: ya puedes hablar.");
  else if (yo.voz_activa && !antes.voz_activa) aviso("Te dieron la palabra: prende tu micrófono.");
  else if (!yo.voz_activa && antes.voz_activa && yo.rol === "oyente") aviso("El dirigente cerró tu micrófono.");
}

function recibirSolicitud(s) {
  const i = solicitudes.findIndex((x) => x.id === s.id);
  const antes = i >= 0 ? solicitudes[i] : null;
  if (i >= 0) solicitudes[i] = s; else solicitudes.push(s);
  if (s.participante_id === yo.id && antes?.estado === "pendiente") {
    if (s.estado === "aprobada" && s.tipo === "compartir") aviso("El dirigente aprobó: toca el botón de pantalla para compartir.");
    else if (s.estado === "rechazada") aviso(`El dirigente no aprobó tu petición (${etiquetaTipo(s.tipo)}).`);
  }
  if (soyDir() && !antes && s.estado === "pendiente") {
    const p = participantes.get(s.participante_id);
    if (p) aviso(`${p.nombre_mostrar} ${etiquetaTipo(s.tipo)}.`);
  }
}

function suscribir() {
  if (canalSala) sb.removeChannel(canalSala);
  const este = sb.channel(`sala-${salaId}`);
  canalSala = este;
  const oir = (event, table, filter, fn) =>
    este.on("postgres_changes", { event, schema: "connectalive", table, filter }, (payload) => {
      if (terminada) return;
      recibidos++;
      fn(payload);
    });
  oir("UPDATE", "salas", `id=eq.${salaId}`, ({ new: nueva }) => recibirSala(nueva));
  oir("*", "participantes", `sala_id=eq.${salaId}`, (c) => {
    if (c.eventType === "DELETE") participantes.delete(c.old.id);
    else recibirParticipante(c.new);
    if (terminada) return;
    pintar();
    pintarVideos();
  });
  oir("*", "solicitudes", `sala_id=eq.${salaId}`, (c) => {
    if (c.eventType === "DELETE") solicitudes = solicitudes.filter((s) => s.id !== c.old.id);
    else recibirSolicitud(c.new);
    pintar();
  });
  oir("*", "archivos", `sala_id=eq.${salaId}`, (c) => {
    if (c.eventType === "DELETE") archivos = archivos.filter((a) => a.id !== c.old.id);
    else {
      const i = archivos.findIndex((a) => a.id === c.new.id);
      if (i >= 0) archivos[i] = c.new; else archivos.unshift(c.new);
    }
    pintar();
  });
  oir("*", "mensajes", `sala_id=eq.${salaId}`, (c) => {
    if (c.eventType === "DELETE") return;
    recibirMensaje(c.new);
    pintarChat();
  });
  este.subscribe((estado) => {
    if (este !== canalSala || estado !== "SUBSCRIBED") return;
    resincronizar();
    // El canal dice «listo» un poco antes de que la base empiece a avisar.
    setTimeout(resincronizar, 5000);
  });
}

let resincronizando = false;
async function resincronizar() {
  if (resincronizando || terminada || !navigator.onLine) return;
  resincronizando = true;
  try {
    for (let intento = 0; intento < 3; intento++) {
      const marca = recibidos;
      const [s, ps, sols, archs, msjs] = await Promise.all([
        sb.from("salas").select(COLS_SALA).eq("id", salaId).maybeSingle(),
        sb.from("participantes").select(COLS_PART).eq("sala_id", salaId),
        sb.from("solicitudes").select("*").eq("sala_id", salaId).order("creada_en", { ascending: false }).limit(200),
        sb.from("archivos").select("*").eq("sala_id", salaId).order("enviado_en", { ascending: false }),
        leerMensajes(),
      ]);
      if (terminada) return;
      // Sin error y sin sala: la base ya no la enseña porque lo sacaron.
      if (!s.error && !s.data) return void abortar("Ya no estás en esta clase.");
      if (s.error || ps.error || sols.error || archs.error) return;
      // Llegó un aviso mientras se leía: lo leído puede ser más viejo. Otra vez.
      if (marca !== recibidos) continue;
      for (const p of ps.data) { recibirParticipante(p); if (terminada) return; }
      for (const m of msjs || []) recibirMensaje(m);
      for (const x of sols.data.reverse()) {
        const previa = solicitudes.find((y) => y.id === x.id);
        if (previa ? previa.estado !== x.estado : ["pendiente", "aprobada"].includes(x.estado)) recibirSolicitud(x);
      }
      archivos = archs.data;
      await recibirSala(s.data);
      if (terminada) return;
      pintar();
      pintarVideos();
      return;
    }
  } catch { /* sin red: se intenta en el próximo repaso */ }
  finally { resincronizando = false; }
}

// Volver a la pestaña o a la red. Si el canal murió mientras tanto, se abre otro.
function alVolver() {
  if (terminada || document.visibilityState !== "visible" || !navigator.onLine) return;
  if (canalSala && ["closed", "errored"].includes(canalSala.state)) suscribir();
  else resincronizar();
  if (insistir && !room) reconectar();
}
document.addEventListener("visibilitychange", alVolver);
window.addEventListener("online", alVolver);

// --- LiveKit -------------------------------------------------------------------
// Se pintan quienes transmiten algo (cámara, micrófono o pantalla) y el
// dirigente; los oyentes callados no llenan la pantalla de cuadros negros.
//
// Cada quien tiene UN cuadro que vive mientras está en la sala, y otro aparte
// (`<id>:pantalla`) si comparte pantalla. Antes iban los dos videos en el mismo
// cuadro, uno debajo del otro, y la pantalla quedaba cortada: con la cámara
// prendida nadie la veía. Los eventos
// sólo le ponen o le quitan pistas. Antes se rehacía todo en cada evento, y
// soltar un <video> con adaptiveStream le dice al servidor «ya nadie lo ve»:
// lo pausaba y lo volvía a empezar desde la capa baja. Se veía como parpadeo
// y video borroso en TODOS cada vez que alguien entraba o se silenciaba.
// Los <audio> viven aparte (#audios): mover un cuadro nunca corta el sonido.
const cajas = new Map();            // identity o identity:pantalla → { box, label, senal, inicial, medios: Map(sid → { track, el }) }
const pantallasFin = new Set();     // trackSid de pantallas que ya terminaron (ver `alDejarPantalla`)
let hablando = new Set();           // identities que están hablando ahora
let reconectando = false;
let insistir = false;               // se agotaron los intentos por la red: probar en cada repaso

const NOMBRE_SENAL = { excellent: "Conexión excelente", good: "Conexión buena", poor: "Conexión débil", lost: "Sin conexión" };

const esPantalla = (pub) => pub.source === "screen_share" || pub.source === "screen_share_audio";

function cajaDe(p, clave) {
  let c = cajas.get(clave);
  if (c) return c;
  const pantalla = clave !== p.identity;
  const box = document.createElement("div");
  box.className = pantalla ? "video-box es-screen" : "video-box";
  const inicial = document.createElement("div");
  inicial.className = "video-inicial";
  const label = document.createElement("div");
  label.className = "video-label";
  const senal = document.createElement("span");
  senal.className = "video-senal";
  senal.innerHTML = "<i></i><i></i><i></i>";
  box.append(inicial, label);
  if (pantalla) {
    const ampliar = document.createElement("button");
    ampliar.type = "button";
    ampliar.className = "btn-flotante";
    ampliar.title = "Pantalla completa";
    ampliar.setAttribute("aria-label", "Pantalla completa");
    ampliar.innerHTML = $("#pz-fullscreen").innerHTML;
    ampliar.addEventListener("click", () => pantallaCompleta(box));
    box.append(ampliar);
  } else {
    box.append(senal);
  }
  c = { box, label, senal, inicial, medios: new Map() };
  cajas.set(clave, c);
  ponerSenal(c, p.connectionQuality);
  return c;
}

function ponerSenal(c, q) {
  c.senal.dataset.q = q || "unknown";
  c.senal.title = NOMBRE_SENAL[q] || "";
}

function soltarMedio(m) {
  try { m.track.detach(m.el); } catch {}
  m.el.remove();
}

function soltarCaja(id) {
  const c = cajas.get(id);
  if (!c) return;
  for (const m of c.medios.values()) soltarMedio(m);
  c.box.remove();
  cajas.delete(id);
}

function limpiarVideos() {
  for (const id of [...cajas.keys()]) soltarCaja(id);
  $("#audios")?.replaceChildren();
}

function pintarVideos() {
  if (!room || terminada) return;
  const destino = !$("#pizarra").classList.contains("oculto") ? $("#tira-videos")
    : !$("#diapositivas").classList.contains("oculto") ? $("#tira-videos-dp")
    : $("#tarima");

  const todos = [room.localParticipant, ...room.remoteParticipants.values()];
  // El dirigente va primero: en «Ambos» y «Maestro» es el cuadro grande.
  const esDir = (p) => participantes.get(p.identity)?.rol === "dirigente";
  const orden = [...todos].sort((a, b) => esDir(b) - esDir(a));
  const pantallas = [];               // van primero: son lo que hay que ver
  const personas = [];
  const presentes = new Set();
  let pantallaNueva = false;

  for (const p of orden) {
    const local = p === room.localParticipant;
    const part = participantes.get(p.identity);
    if (part?.expulsado_en) continue;
    const nombre = (part?.nombre_mostrar || p.name || "—") + (local ? " (tú)" : "");
    const todas = [...p.trackPublications.values()].filter((x) => x.track && !(local && x.kind === "audio") && !pantallasFin.has(x.trackSid));

    for (const pantalla of [true, false]) {
      const clave = pantalla ? `${p.identity}:pantalla` : p.identity;
      const pubs = todas.filter((x) => esPantalla(x) === pantalla);
      if (pantalla ? !pubs.some((x) => x.kind === "video") : !pubs.length && part?.rol !== "dirigente") continue;
      presentes.add(clave);
      if (pantalla && !cajas.has(clave)) pantallaNueva = true;

      const c = cajaDe(p, clave);
      c.label.textContent = pantalla ? `Pantalla de ${nombre}` : nombre;

      // Pistas nuevas o cambiadas: se enganchan una sola vez.
      const vigentes = new Set();
      for (const pub of pubs) {
        vigentes.add(pub.trackSid);
        let m = c.medios.get(pub.trackSid);
        if (m && m.track !== pub.track) { soltarMedio(m); m = null; }
        if (!m) {
          const el = pub.track.attach();
          if (pub.kind === "video") {
            el.classList.add("video-media");
            if (pantalla) el.classList.add("video-screen");
            c.box.insertBefore(el, c.inicial);
          } else {
            $("#audios").appendChild(el);
          }
          m = { track: pub.track, el };
          c.medios.set(pub.trackSid, m);
        }
        if (pub.kind === "video") {
          m.el.classList.toggle("oculto", pub.isMuted);
          if (local && !pantalla) m.el.classList.toggle("video-espejo", camaraFrontal);
        }
      }
      // Pistas que ya no están.
      for (const [sid, m] of c.medios) if (!vigentes.has(sid)) { soltarMedio(m); c.medios.delete(sid); }

      const conVideo = !!c.box.querySelector("video:not(.oculto)");
      c.inicial.classList.toggle("oculto", conVideo);
      c.inicial.textContent = (nombre.trim()[0] || "?").toUpperCase();
      if (!pantalla) {
        c.box.classList.toggle("sin-mic", !p.isMicrophoneEnabled);
        c.box.classList.toggle("hablando", hablando.has(p.identity));
      }
      (pantalla ? pantallas : personas).push(c.box);
    }
  }
  for (const id of [...cajas.keys()]) if (!presentes.has(id)) soltarCaja(id);
  const visibles = [...pantallas, ...personas];

  // Empezó o terminó una pantalla compartida: cambia lo que va al frente.
  const frente = pantallaNueva || (pantallaAlFrente && pantallas.length > 0);
  if (frente !== pantallaAlFrente) {
    pantallaAlFrente = frente;
    if (sala.pizarra_abierta || sala.presentacion_storage_path) return void aplicarVista();
  }

  // Acomodar sin sacar del documento lo que ya está en su lugar. Mover un
  // nodo con insertBefore no reinicia su <video>.
  for (const n of [$("#tarima"), $("#tira-videos"), $("#tira-videos-dp")]) {
    for (const hijo of [...n.children]) if (!visibles.includes(hijo)) hijo.remove();
  }
  visibles.forEach((box, i) => {
    if (destino.children[i] !== box) destino.insertBefore(box, destino.children[i] || null);
  });
  if (!visibles.length && destino.id === "tarima") {
    destino.innerHTML = '<div class="tarima-vacia">Nadie está transmitiendo todavía.</div>';
  }
}

function pintarHablando() {
  for (const [id, c] of cajas) c.box.classList.toggle("hablando", hablando.has(id));
}

function pintarBotones() {
  if (!room) return;
  const lp = room.localParticipant;
  $("#btn-pantalla").dataset.estado = lp.isScreenShareEnabled ? "on" : "off";
  $("#btn-mic").dataset.estado = lp.isMicrophoneEnabled ? "on" : "off";
  $("#btn-cam").dataset.estado = lp.isCameraEnabled ? "on" : "off";
  $("#btn-voltear").classList.toggle("oculto", !esTactil || !lp.isCameraEnabled);
}

// Barra de estado arriba de la tarima: reconectando o sonido bloqueado.
function estadoVideo(texto) {
  const n = $("#estado-video");
  n.querySelector("span").textContent = texto || "";
  n.classList.toggle("oculto", !texto);
}

// iPhone, iPad y a veces Chrome no dejan sonar el audio hasta que la persona
// toca algo en la página. Sin este botón, el alumno ve al maestro y no lo oye.
function revisarSonido() {
  $("#btn-sonido").classList.toggle("oculto", !room || room.canPlaybackAudio);
}
$("#btn-sonido").addEventListener("click", async () => {
  try { await room?.startAudio(); } catch {}
  revisarSonido();
});

function cablear(nuevo) {
  const E = LK.RoomEvent;
  const si = (fn) => (...a) => { if (nuevo === room) fn(...a); };
  for (const ev of [E.TrackSubscribed, E.TrackUnsubscribed, E.ParticipantConnected, E.ParticipantDisconnected,
                    E.LocalTrackPublished, E.LocalTrackUnpublished, E.TrackMuted, E.TrackUnmuted]) {
    nuevo.on(ev, si(() => { pintarVideos(); pintarGente(); }));
  }
  nuevo.on(E.DataReceived, si(alRecibirDatos));
  // Sólo si dejó de compartir de verdad, no porque se esté cayendo la conexión.
  nuevo.on(E.LocalTrackUnpublished, si((pub) => {
    if (pub.source === "screen_share" && nuevo.state === "connected") alDejarPantalla(pub.trackSid);
  }));
  // Si el navegador corta la pantalla compartida desde su propia barra.
  for (const ev of [E.LocalTrackPublished, E.LocalTrackUnpublished, E.TrackMuted, E.TrackUnmuted]) {
    nuevo.on(ev, si(pintarBotones));
  }
  nuevo.on(E.ActiveSpeakersChanged, si((speakers) => {
    hablando = new Set(speakers.map((s) => s.identity));
    pintarHablando();
  }));
  nuevo.on(E.ConnectionQualityChanged, si((q, p) => {
    const c = cajas.get(p.identity);
    if (c) ponerSenal(c, q);
    if (p === nuevo.localParticipant && q === "poor" && Date.now() - (cablear._avisada || 0) > 120_000) {
      cablear._avisada = Date.now();
      aviso("Tu internet está débil: a los demás les puede llegar cortado. Si puedes, acércate al módem o apaga tu cámara.", 8000);
    }
  }));
  nuevo.on(E.AudioPlaybackStatusChanged, si(revisarSonido));
  // LiveKit reintenta solo; aquí sólo se le cuenta a la persona. Primero
  // intenta «reanudar» (SignalReconnecting): casi siempre sale bien en un
  // segundo y sin cortar el video, así que la franja espera 2 s antes de salir.
  let franja = null;
  const reconectandoLK = (ms) => si(() => {
    clearTimeout(franja);
    franja = setTimeout(() => { if (nuevo === room) { estadoVideo("Se fue la señal. Reconectando el video…"); cablear._mostrada = true; } }, ms);
  });
  nuevo.on(E.SignalReconnecting, reconectandoLK(2000));
  nuevo.on(E.Reconnecting, reconectandoLK(0));
  nuevo.on(E.Reconnected, si(() => {
    clearTimeout(franja);
    estadoVideo(null);
    if (cablear._mostrada) aviso("Listo, el video volvió.");
    cablear._mostrada = false;
  }));
  nuevo.on(E.Disconnected, () => clearTimeout(franja));
  nuevo.on(E.Disconnected, si(alDesconectar));
  nuevo.on(E.MediaDevicesChanged, si(() => { if ($("#dlg-aparatos").open) llenarAparatos(); }));
}

async function conectarLK() {
  LK = await cargarLivekit();
  const r = await conectarSala({
    salaId, participanteId: yo.id, dirigente: soyDir(), alConfigurar: cablear,
  });
  room = r.room;
  LK = r.LK;
  camaraFrontal = true;
  pintarVideos();
  pintarGente();
  pintarBotones();
  revisarSonido();

  // Minutos-participante: un latido por minuto mientras hay video.
  const latir = async () => {
    const { data } = await sb.rpc("latido", { p_sala: salaId });
    if (data?.cerrada) abortar("El dirigente terminó la clase. ¡Gracias por venir!");
  };
  clearInterval(latido);
  latir();
  latido = setInterval(latir, 60_000);
}

// Se cayó del todo (LiveKit ya se rindió de reintentar, o lo sacaron).
function alDesconectar(reason) {
  const R = LK.DisconnectReason;
  room = null;
  clearInterval(latido);
  if (terminada) return;
  limpiarVideos();
  pintarVideos();
  pintarGente();
  revisarSonido();
  estadoVideo(null);
  $("#btn-mic").dataset.estado = $("#btn-cam").dataset.estado = $("#btn-pantalla").dataset.estado = "off";
  $("#btn-voltear").classList.add("oculto");
  if (reason === R.CLIENT_INITIATED) return;
  if (reason === R.DUPLICATE_IDENTITY) {
    // Reconectar aquí sacaría a la otra ventana, y ésa a ésta, sin fin.
    return sinVideo("Abriste esta clase en otra ventana o dispositivo y el video se fue para allá.", "Traer el video aquí");
  }
  reconectar();
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

async function reconectar() {
  if (reconectando || terminada) return;
  reconectando = true;
  insistir = false;
  estadoVideo("Se cortó el video. Volviendo a conectar…");
  let ultimo = null;
  for (let i = 0; i < 8 && !terminada; i++) {
    await esperar(Math.min(2000 * 2 ** i, 30_000));
    if (!navigator.onLine) { i--; continue; }      // sin red no gastamos intentos
    try {
      await conectarLK();
      reconectando = false;
      estadoVideo(null);
      aviso("Listo, el video volvió.");
      await reponerMedios();
      return;
    } catch (err) {
      ultimo = err;
      if (err.sinPlan || err.sesionCaducada) break;
    }
  }
  reconectando = false;
  estadoVideo(null);
  if (terminada) return;
  insistir = !ultimo?.sinPlan && !ultimo?.sesionCaducada;
  sinVideo(ultimo?.message || "No se pudo volver a conectar.", "Reintentar", ultimo);
}

// Lo que la persona tenía prendido vuelve a prenderse solo. La pantalla no:
// el navegador exige que la persona la elija otra vez.
async function reponerMedios() {
  const puede = yo.rol !== "oyente" || yo.voz_activa;
  if (!room || !puede) return;
  try {
    if (quiero.mic) await room.localParticipant.setMicrophoneEnabled(true);
    if (quiero.cam) await room.localParticipant.setCameraEnabled(true);
  } catch {}
  pintarBotones();
  if (quiero.pantalla) {
    quiero.pantalla = false;
    aviso("Volvió el video. Si estabas compartiendo pantalla, vuelve a darle al botón.", 8000);
  }
}

// La clase sigue sin video (sin minutos, plan vencido, sin red). Si lo que se
// cayó fue la sesión no hay nada que reintentar: hay que volver a entrar, y el
// botón trae de regreso a esta misma sala.
function sinVideo(mensaje, textoBoton, err) {
  const boton = err?.sesionCaducada
    ? `<br><a class="btn btn-primario" href="${rutaDeEntrada()}">Volver a entrar</a>`
    : err?.sinPlan ? ""
    : `<br><button class="btn btn-primario" type="button" id="btn-reintentar-video">${escapar(textoBoton || "Reintentar")}</button>`;
  // Viendo la pizarra o las diapositivas la tarima no se ve: que se entere igual.
  if ($("#tarima").classList.contains("oculto")) aviso(`No hay video en este momento. ${mensaje}`, 15000);
  $("#tarima").innerHTML = `<div class="tarima-vacia">No hay video en este momento.<br><small>${escapar(mensaje)}</small>${boton}</div>`;
  $("#btn-reintentar-video")?.addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    insistir = false;
    try {
      await conectarLK();
      await aplicarVista();
      await reponerMedios();
    } catch (err2) {
      sinVideo(err2.message, "Reintentar", err2);
    }
  });
}

// --- Micrófono, cámara y bocina -----------------------------------------------
// Cada quien elige sus aparatos; se recuerda en este navegador.
const TIPOS_APARATO = [
  { kind: "audioinput", sel: "#ap-audioinput", nombre: "Micrófono", hablar: true },
  { kind: "videoinput", sel: "#ap-videoinput", nombre: "Cámara", hablar: true },
  { kind: "audiooutput", sel: "#ap-audiooutput", nombre: "Bocina", hablar: false },
];

async function llenarAparatos() {
  const puedeHablar = yo.rol !== "oyente" || yo.voz_activa;
  const conSalida = LK.supportsAudioOutputSelection();
  for (const t of TIPOS_APARATO) {
    const caja = $(t.sel).closest(".campo");
    const mostrar = t.kind === "audiooutput" ? conSalida : puedeHablar;
    caja.classList.toggle("oculto", !mostrar);
    if (!mostrar) continue;
    let lista = [];
    // Pedir permiso sólo a quien va a hablar; al oyente no se le pide micrófono
    // nada más para ver la lista de bocinas.
    try { lista = await LK.Room.getLocalDevices(t.kind, t.hablar); } catch {}
    const activo = room?.getActiveDevice(t.kind) || aparatosGuardados()[t.kind] || "default";
    $(t.sel).innerHTML = lista.map((d, i) =>
      `<option value="${escapar(d.deviceId)}"${d.deviceId === activo ? " selected" : ""}>${escapar(d.label || `${t.nombre} ${i + 1}`)}</option>`).join("")
      || `<option value="">No se encontró ningún aparato</option>`;
  }
  $("#ap-sin-salida").classList.toggle("oculto", conSalida);
}

$("#btn-aparatos").addEventListener("click", async () => {
  if (!room) return aviso("El video todavía se está conectando.");
  await llenarAparatos();
  $("#dlg-aparatos").showModal();
});
$("#ap-cerrar").addEventListener("click", () => $("#dlg-aparatos").close());
for (const t of TIPOS_APARATO) {
  $(t.sel).addEventListener("change", async (e) => {
    const id = e.currentTarget.value;
    if (!id || !room) return;
    try {
      await room.switchActiveDevice(t.kind, id);
      guardarAparato(t.kind, id);
    } catch (err) {
      aviso(`No se pudo cambiar ${t.nombre.toLowerCase()}: ${err.message || err}`);
      llenarAparatos();
    }
  });
}

// --- Arranque ------------------------------------------------------------------
try {
  if (!modoControl) cargarLivekit().catch(() => {});      // precarga el SDK mientras hacemos consultas
  if (await cargarTodo()) {
    suscribir();
    mantenerDespierta();
    // El dirigente repasa más seguido: a él le llegan las manos y las peticiones.
    repaso = setInterval(alVolver, soyDir() ? 15_000 : 45_000);
    if (!modoControl) try {
      await conectarLK();
    } catch (err) {
      console.error(err);
      // Sin video, lo demás de la clase sigue. Si fue la red, se insiste solo.
      if (err.sinPlan || err.sesionCaducada) sinVideo(err.message, "Reintentar", err);
      else reconectar();
    }
  }
} catch (err) {
  console.error(err);
  abortar(err.message || "Falló el arranque de la clase");
}
