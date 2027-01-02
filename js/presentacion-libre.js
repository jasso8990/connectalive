// Presentación remota (gratis): la PC proyecta un PDF y el celular la
// controla — cambiar de diapositiva, mirar la anterior/siguiente en
// privado, subrayar encima y hacer zoom.
//
//   /presentacion                    la PC elige el PDF (queda como proyector)
//   /presentacion?c=CODIGO           proyector (p. ej. otra PC o tras un F5)
//   /presentacion?c=CODIGO&modo=control   el celular que controla
//   /presentacion?modo=control       el celular elige el PDF y lo controla;
//                                    la PC sólo abre el enlace
//
// El que controla tiene la vista del presentador (presentador.js).

import { requireUser } from "./auth.js";
import { sb } from "./supabase.js";
import { crearLienzo, conectarBarra } from "./lienzo.js";
import { crearTablero, leerTablero, conectarTablero, limpiarCodigo, recordarUltima, olvidarUltima } from "./tablero.js";
import { crearVisor, contarPaginas } from "./diapositivas.js";
import { copiar, pantallaCompleta, mostrarMensaje, mantenerDespierta } from "./util.js";
import { crearPresentador } from "./presentador.js";
import { STORAGE_BUCKET, ORIGEN_WEB } from "./config.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const user = await requireUser();

const params = new URLSearchParams(location.search);
let codigo = limpiarCodigo(params.get("c"));
const esControl = params.get("modo") === "control";
document.body.classList.toggle("modo-control", esControl);

let datos = null;
let recienElegido = null;             // el PDF que se subió desde aquí: no se vuelve a bajar
let visor = null;
let lienzo = null;
let sync = null;
let pagina = 1;
let privada = null;                 // diapositiva que el control mira sin proyectar
let vistaPantalla = { zoom: 100, x: 0, y: 0 };
let ultimoFueTrazo = false;
let presentador = null;             // (control) cronómetro, notas, la que sigue
let herramienta = null;             // (control) null | "subrayar" | "zoom"
let negra = false;                  // (control) la pantalla está en negro
let esperando = false;              // otro celular tiene el control
let controlListo = false;           // ya se armaron los botones del control
let pedi = false;                   // (otra cuenta) ya le pedí el control a la PC
let intentando = null;              // tomarControl en curso (no pedirlo dos veces)

function estado(texto, ok) {
  $("#estado-texto").textContent = texto;
  $("#estado-punto").classList.toggle("ok", !!ok);
}
function aviso(texto, fijo = false) {
  const n = $("#aviso");
  n.textContent = texto;
  n.classList.remove("oculto");
  clearTimeout(aviso._t);
  if (!fijo) aviso._t = setTimeout(() => n.classList.add("oculto"), 4000);
}
function fallo(titulo, detalle) {
  $("#paso-diapo").classList.add("oculto");
  const p = $("#paso-subir");
  p.classList.remove("oculto");
  p.innerHTML = `<section class="tarjeta tarjeta-media"><h1>${titulo}</h1><p class="pista">${detalle || ""}</p><a class="btn btn-primario" href="/inicio">Volver al inicio</a></section>`;
}

// --- Paso 1: la PC elige el PDF --------------------------------------------
if (!codigo) {
  estado("Sin presentación", false);
  if (esControl) {
    $("#subir-titulo").textContent = "Presentar un PDF";
    $("#subir-texto").textContent = "Lo controlas desde aquí. Al elegirlo te damos el enlace para abrirlo en la PC o en la tele.";
  }
  $("#paso-subir").classList.remove("oculto");
  $("#input-pdf").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const msg = $("#msg-subir");
    msg.classList.add("oculto");
    if (f.type !== "application/pdf" && !f.name.toLowerCase().endsWith(".pdf")) {
      return mostrarMensaje(msg, "Tiene que ser un archivo PDF.");
    }
    if (f.size > 50 * 1024 * 1024) return mostrarMensaje(msg, "El PDF debe pesar menos de 50 MB.");
    $("#lbl-pdf").textContent = "Preparando…";
    $("#lbl-pdf").classList.add("deshabilitado");
    try {
      const paginas = await contarPaginas(f);
      recienElegido = f;
      const t = await crearTablero("presentacion", f.name);
      codigo = t.codigo;
      const ruta = `libres/${user.id}/${codigo}/${Date.now()}_${f.name.replace(/[^\w.\-]+/g, "_")}`;
      const { error: eUp } = await sb.storage.from(STORAGE_BUCKET).upload(ruta, f, { contentType: "application/pdf" });
      if (eUp) throw eUp;
      const { error: eG } = await sb.rpc("tablero_guardar", {
        p_codigo: codigo, p_token: null, p_pdf_path: ruta, p_paginas: paginas, p_pagina: 1,
      });
      if (eG) throw eG;
      history.replaceState({}, "", `/presentacion?c=${codigo}${esControl ? "&modo=control" : ""}`);
      $("#paso-subir").classList.add("oculto");
      await iniciar();
      if (presentador) abrirPantalla();
    } catch (err) {
      mostrarMensaje(msg, err.message || "No se pudo preparar la presentación.");
      $("#lbl-pdf").textContent = "Elegir PDF";
      $("#lbl-pdf").classList.remove("deshabilitado");
    }
  });
} else {
  await iniciar();
}

// --- Paso 2: presentación --------------------------------------------------
async function iniciar() {
  try {
    datos = await leerTablero(codigo);
  } catch (err) {
    if (/no existe/.test(err.message)) olvidarUltima(codigo);
    return fallo("No encontramos esa presentación", err.message);
  }
  if (datos.tipo !== "presentacion") return fallo("Ese código es de una pizarra", "Ábrelo desde Pizarra → Proyectar.");
  if (!datos.pdf_path) return fallo("La presentación aún no tiene PDF", "Espera a que la PC termine de subirlo y vuelve a intentar.");

  $("#paso-diapo").classList.remove("oculto");
  $("#chip-codigo").classList.remove("oculto");
  $("#chip-pagina").classList.remove("oculto");
  $("#codigo").textContent = codigo;
  $("#titulo").textContent = datos.pdf_nombre || "Presentación";
  document.title = `Connectalive — ${datos.pdf_nombre || "Presentación"}`;
  if (datos.soy_dueno) $("#btn-cerrar").classList.remove("oculto");

  sync = conectarTablero(codigo, {
    pagina: ({ pagina: n }) => { if (n !== pagina) irA(n, false); },
    trazo: ({ t }) => lienzo.recibirTrazo(t),
    trazos: ({ lista }) => lienzo.setTrazos(lista),
    vista: (v) => { vistaPantalla = v; if (privada == null) lienzo.setVista(v); pintarZoom(); },
    hola: () => { if (!esControl) hayCelular(true); },
    // Alguien soltó el control: la PC vuelve a enseñar el código y el celular
    // que esperaba entra solo. (El que lo perdió se entera por controlPerdido.)
    suelto: () => {
      if (!esControl) return hayCelular(false);
      if (esperando) intentarControl();
    },
    // Un celular de otra cuenta pide el control: sólo la PC dueña decide.
    // Quién lo pide se lee de la base, no del mensaje.
    pide: async () => {
      if (esControl || !datos.soy_dueno) return;
      try { mostrarPedido((await leerTablero(codigo)).pedido); } catch {}
    },
    // La PC respondió a un pedido. Si me lo dio, entro; el que tenía el
    // control se entera por controlPerdido.
    respuesta: ({ para, ok }) => {
      if (!esControl) return ok && hayCelular(false);
      if (para !== user.id) { if (esperando) intentarControl(); return; }
      pedi = false;
      if (ok) intentarControl();
      else { esperando = true; pedirUI("La PC no aceptó tu pedido."); }
    },
    cerrado: () => { olvidarUltima(codigo); aviso("La presentación se cerró.", true); estado("Cerrada", false); },
    conexion: (ok) => {
      if (!ok) return estado("Reconectando…", false);
      if (!esControl) return estado("En vivo", true);
      if (sync?.tengoControl) estado("Controlando", true);
    },
    volver: releer,
    controlPerdido: () => sinControl(),
    error: (e) => {
      if (String(e.message).startsWith("OCUPADO")) {
        if (esControl) sinControl();
        else { aviso("La presentación se está controlando desde un celular."); releer(); }
      } else aviso(e.message || "No se pudo guardar");
    },
  });

  lienzo = crearLienzo({
    canvas: $("#notas"),
    envoltura: $("#envoltura"),
    transparente: true,
    alTrazar(t, fin) { sync.trazo(t, fin); if (fin) ultimoFueTrazo = true; },
    alCambiar(lista) {
      if (ultimoFueTrazo) sync.guardarTrazos(lista); else sync.trazos(lista);
      ultimoFueTrazo = false;
    },
    alVista(v) { vistaPantalla = v; sync.vista(v); pintarZoom(); },
  });
  lienzo.setTrazos(datos.trazos);
  pagina = datos.pagina || 1;
  lienzo.setDiapositiva(pagina);
  vistaPantalla = { zoom: datos.zoom, x: datos.pan_x, y: datos.pan_y };
  lienzo.setVista(vistaPantalla);

  let fuente;
  if (recienElegido) fuente = new Uint8Array(await recienElegido.arrayBuffer());
  else {
    const { data: firmada, error: eF } = await sb.storage.from(STORAGE_BUCKET).createSignedUrl(datos.pdf_path, 60 * 60 * 6);
    if (eF) return fallo("No se pudo abrir el PDF", eF.message);
    fuente = firmada.signedUrl;
  }
  try {
    visor = await crearVisor({
      fuente,
      canvas: $("#pdf"),
      contenedor: $("#caja"),
      alMedir: ({ ancho, alto }) => {
        const n = $("#notas");
        n.style.width = `${ancho}px`;
        n.style.height = `${alto}px`;
        lienzo.redibujar();
      },
    });
  } catch (err) {
    return fallo("No se pudo abrir el PDF", err.message);
  }
  await visor.ir(pagina);
  pintarPagina();

  // Que la pantalla no se apague, y si la app se cierra, Inicio ofrece volver.
  mantenerDespierta();
  recordarUltima({
    tipo: "presentacion", codigo, nombre: datos.pdf_nombre || "Presentación",
    modo: esControl ? "control" : "proyector",
    url: `/presentacion?c=${codigo}${esControl ? "&modo=control" : ""}`,
  });

  if (esControl) await arrancarControl();
  else arrancarProyector();
}

async function releer() {
  try {
    const d = await leerTablero(codigo);
    lienzo.setTrazos(d.trazos);
    vistaPantalla = { zoom: d.zoom, x: d.pan_x, y: d.pan_y };
    if (d.pagina !== pagina) await irA(d.pagina, false);
    else if (privada == null) lienzo.setVista(vistaPantalla);
    if (!esControl && datos.soy_dueno) mostrarPedido(d.pedido);
  } catch (err) {
    aviso(err.message, true);
  }
}

async function irA(n, avisar) {
  n = Math.max(1, Math.min(n, visor.total));
  if (avisar) ponerNegra(false);
  pagina = n;
  privada = null;
  vistaPantalla = { zoom: 100, x: 0, y: 0 };
  lienzo.setDiapositiva(n);
  lienzo.setVista(vistaPantalla);
  if (avisar) sync.pagina(n);
  await visor.ir(n);
  pintarPagina();
  pintarZoom();
  if (esControl) aplicarHerramienta();
}

/** La diapositiva que mira este dispositivo (la previa, si la hay). */
function vistaActual() { return privada ?? pagina; }

function pintarPagina() {
  $("#chip-pagina").textContent = `${vistaActual()} / ${visor.total}`;
  if (!esControl) return;
  presentador?.pintar(vistaActual(), pagina);
  $("#dp-mando").classList.toggle("oculto", privada == null);
  $("#caja").classList.toggle("es-previa", privada != null);
  $("#vp-volver").textContent = `Volver a la ${pagina}`;
}
function pintarZoom() {
  const z = $("#zoom-valor");
  if (z) z.textContent = `${vistaPantalla.zoom}%`;
}

// --- Proyector (PC) --------------------------------------------------------
function arrancarProyector() {
  estado("En vivo", true);
  $("#btn-completa").classList.remove("oculto");
  $("#codigo-grande").textContent = codigo;
  hayCelular(datos.controlado);
  $("#codigo-proyector").addEventListener("click", () => $("#codigo-proyector").classList.add("oculto"));

  // Si el celular que controla se perdió o se quedó sin batería, desde aquí
  // se suelta para que entre otro.
  $("#btn-liberar").addEventListener("click", async () => {
    if (!confirm("¿Liberar el control? El celular que controla la presentación deja de hacerlo y otro podrá entrar con el código. Si es de otra cuenta, pedirá el control y lo aceptas aquí.")) return;
    try {
      await sync.soltarControl();
      hayCelular(false);
      aviso("Control liberado. Entra desde el otro celular con el código; si es de otra cuenta, aquí te va a pedir permiso.");
    } catch (err) { aviso(err.message || "No se pudo liberar el control"); }
  });
  if (datos.soy_dueno) mostrarPedido(datos.pedido);

  $("#btn-completa").addEventListener("click", () => pantallaCompleta($("#caja")));
  $("#caja").addEventListener("dblclick", () => { if (document.fullscreenElement) document.exitFullscreen(); });

  // Teclado o control de presentación (clicker): sólo la cuenta dueña y
  // mientras ningún celular tenga el control.
  document.addEventListener("keydown", (e) => {
    if (!datos.soy_dueno) return;
    if (["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
    if (["ArrowRight", "PageDown", " ", "Enter"].includes(e.key)) { e.preventDefault(); irA(pagina + 1, true); }
    else if (["ArrowLeft", "PageUp", "Backspace"].includes(e.key)) { e.preventDefault(); irA(pagina - 1, true); }
  });
}

function hayCelular(si) {
  $("#codigo-proyector").classList.toggle("oculto", !!si);
  $("#btn-liberar").classList.toggle("oculto", !si || !datos.soy_dueno);
}

// Otra cuenta pide el control. Se arma con textContent: el nombre lo
// escribió esa persona.
function mostrarPedido(pedido) {
  if (!pedido?.id) return;
  const n = $("#aviso");
  clearTimeout(aviso._t);
  n.textContent = "";
  const texto = document.createElement("span");
  texto.textContent = `${pedido.nombre || "Alguien"} pide controlar la presentación. `;
  const si = document.createElement("button");
  si.type = "button";
  si.className = "btn btn-primario btn-chico";
  si.textContent = "Darle el control";
  const no = document.createElement("button");
  no.type = "button";
  no.className = "btn btn-lineal btn-chico";
  no.textContent = "No";
  n.append(texto, si, " ", no);
  n.classList.remove("oculto");
  const responder = async (aceptar) => {
    si.disabled = no.disabled = true;
    try {
      await sync.responderPedido(pedido.id, aceptar);
      if (aceptar) {
        hayCelular(false);
        aviso(`Listo: ${pedido.nombre || "esa cuenta"} ya puede controlar. Para recuperarlo, toca «Liberar control».`);
      } else n.classList.add("oculto");
    } catch (err) { aviso(err.message || "No se pudo responder"); }
  };
  si.addEventListener("click", () => responder(true));
  no.addEventListener("click", () => responder(false));
}

// --- Control (celular) -----------------------------------------------------

// Un solo celular controla. Si otro ya lo tiene, éste espera (sin poder
// quitárselo) y entra solo en cuanto el otro lo suelte.
function intentarControl() {
  intentando ??= tomarOEsperar().finally(() => { intentando = null; });
  return intentando;
}

async function tomarOEsperar() {
  try {
    await sync.tomarControl(false);
  } catch (err) {
    // Otra cuenta que la PC todavía no autoriza: tiene que pedirlo.
    if (err.code === "42501") {
      esperando = true;
      pedirUI(pedi ? null : "Esta presentación la abrió otra cuenta.");
      return false;
    }
    if (!String(err.message).startsWith("OCUPADO")) { fallo("No se pudo conectar el control", err.message); return false; }
    esperando = true;
    estado("Esperando", false);
    mostrarControl(false);
    lienzo.setEditable(false);
    aviso("Otro celular está controlando esta presentación. En cuanto deje el control (o lo liberes desde la PC), entras aquí.", true);
    return false;
  }
  esperando = false;
  pedi = false;
  $("#aviso").classList.add("oculto");
  sync.hola();
  sync.mostrarSolo(lienzo.trazos);   // por si la app se cerró con la pantalla en negro
  estado("Controlando", true);
  mostrarControl(true);
  if (controlListo) aplicarHerramienta();
  return true;
}

// Celular de otra cuenta: «Pedir el control» y esperar a que la PC acepte.
// Con `pedi` ya no ofrece el botón, sólo dice que espera.
function pedirUI(motivo) {
  estado("Esperando", false);
  mostrarControl(false);
  lienzo.setEditable(false);
  const n = $("#aviso");
  clearTimeout(aviso._t);
  n.textContent = "";
  if (pedi) {
    n.textContent = "Le pediste el control a la PC. En cuanto lo acepten, entras aquí.";
  } else {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn btn-primario btn-chico";
    b.textContent = "Pedir el control";
    b.addEventListener("click", async () => {
      b.disabled = true;
      try {
        await sync.pedirControl();
        pedi = true;
        pedirUI();
      } catch (err) { b.disabled = false; aviso(err.message || "No se pudo pedir el control"); }
    });
    n.append(`${motivo || ""} Para controlarla desde aquí, pídele permiso a la PC. `, b);
  }
  n.classList.remove("oculto");
}

// Se perdió el control (lo liberó la PC, o pasaron horas sin señal y otro
// entró). No se recupera solo: puede que lo tenga otro a propósito.
function sinControl() {
  if (esperando) return;
  estado("Sin control", false);
  mostrarControl(false);
  lienzo.setEditable(false);
  const n = $("#aviso");
  n.innerHTML = "Este celular ya no controla la presentación. <button type=\"button\" class=\"btn btn-primario btn-chico\" id=\"btn-recuperar\">Volver a controlar</button>";
  n.classList.remove("oculto");
  clearTimeout(aviso._t);
  $("#btn-recuperar").addEventListener("click", intentarControl);
}

function mostrarControl(si) { document.body.classList.toggle("controlando", si); }

function aplicarHerramienta() {
  $$("[data-modo]").forEach((b) => b.classList.toggle("activo", b.dataset.modo === herramienta));
  $$(".control-panel").forEach((p) => p.classList.toggle("oculto", p.dataset.panel !== herramienta));
  lienzo.setEditable(privada == null && herramienta != null);
  if (herramienta === "zoom") lienzo.setHerramienta("zoom");
  else if (lienzo.herramienta === "zoom") lienzo.setHerramienta("marcador");
}

// Pantalla en negro: un trazo que tapa la diapositiva en la PC y no se
// guarda. Así sirve con cualquier PC que ya tenga abierta la presentación.
function ponerNegra(si) {
  if (negra === si) return;
  negra = si;
  const tapa = { id: "negra", g: "lapiz", c: "#000000", w: 4000, d: pagina, p: [[0.5, 0.5]] };
  sync.mostrarSolo(si ? [...lienzo.trazos, tapa] : lienzo.trazos);
  $("#btn-negra").classList.toggle("activo", si);
  $("#pr-negra").classList.toggle("oculto", !si);
}

// Las flechas mueven la pantalla; mientras se mira otra en privado, sólo
// mueven lo que se mira.
function avanzar(d) {
  const n = vistaActual() + d;
  if (n < 1 || n > visor.total) return;
  if (privada != null) mirarPrivada(n); else irA(n, true);
}

// Dónde se ve: el enlace que se abre en la PC o en la tele.
function abrirPantalla() {
  const enlace = `${ORIGEN_WEB}/presentacion?c=${codigo}`;
  $("#dlg-pantalla-enlace").textContent = enlace.replace(/^https?:\/\//, "");
  $("#dlg-pantalla-copiar").onclick = (e) => copiar(e.currentTarget, enlace);
  $("#dlg-pantalla").showModal();
}

// Mirar primero: cambia esta vista y la pantalla no se entera.
async function mirarPrivada(n) {
  if (n < 1 || n > visor.total) return;
  if (n === pagina) return salirPrivada();
  privada = n;
  lienzo.setDiapositiva(n);
  lienzo.setVista({ zoom: 100, x: 0, y: 0 });
  await visor.ir(n);
  pintarPagina();
  aplicarHerramienta();
}
async function salirPrivada() {
  privada = null;
  lienzo.setDiapositiva(pagina);
  lienzo.setVista(vistaPantalla);
  await visor.ir(pagina);
  pintarPagina();
  aplicarHerramienta();
}

// Con otra cuenta también se entra: si la PC no la ha autorizado, el
// celular ofrece «Pedir el control».
async function arrancarControl() {
  presentador = crearPresentador({ codigo, nombre: datos.pdf_nombre || codigo, visor, aviso, alTocar: mirarPrivada });
  // Con otra cuenta, mientras la PC le da el control, ya ve la que sigue y sus notas.
  document.body.classList.add("con-vista");
  pintarPagina();
  const ok = await intentarControl();
  if (!ok && !esperando) return;
  // Arranca en marcador amarillo: lo normal aquí es resaltar una frase del
  // PDF, no rayar encima.
  lienzo.setHerramienta("marcador");
  lienzo.setColor("#f59e0b");
  conectarBarra($("#barra"), lienzo);
  $('#barra [data-color="#f59e0b"]').classList.add("activo");

  $("#pr-ant").addEventListener("click", () => avanzar(-1));
  $("#pr-avanzar").addEventListener("click", () => avanzar(1));
  $("#pr-sig").addEventListener("click", () => { if (sync.tengoControl) avanzar(1); });
  // Control de presentación (clicker) conectado a la tableta.
  document.addEventListener("keydown", (e) => {
    if (!document.body.classList.contains("controlando") || document.querySelector("dialog[open]")) return;
    if (["ArrowRight", "PageDown"].includes(e.key)) { e.preventDefault(); avanzar(1); }
    else if (["ArrowLeft", "PageUp"].includes(e.key)) { e.preventDefault(); avanzar(-1); }
  });

  // Tocar otra vez la herramienta la guarda.
  $$("[data-modo]").forEach((b) => b.addEventListener("click", () => {
    herramienta = herramienta === b.dataset.modo ? null : b.dataset.modo;
    ponerNegra(false);
    if (privada != null) salirPrivada(); else aplicarHerramienta();
  }));
  $("#btn-negra").addEventListener("click", () => {
    herramienta = null;
    aplicarHerramienta();
    ponerNegra(!negra);
  });
  $("#chip-codigo").addEventListener("click", abrirPantalla);
  $("#dlg-pantalla-cerrar").addEventListener("click", () => $("#dlg-pantalla").close());

  $("#vp-volver").addEventListener("click", salirPrivada);
  $("#vp-mostrar").addEventListener("click", () => irA(privada, true));

  $$("[data-z]").forEach((b) => b.addEventListener("click", () => {
    lienzo.setVista({ ...vistaPantalla, zoom: vistaPantalla.zoom + Number(b.dataset.z) }, true);
  }));
  $$("[data-mover]").forEach((b) => b.addEventListener("click", () => {
    const [dx, dy] = b.dataset.mover.split(",").map(Number);
    lienzo.setVista({ zoom: vistaPantalla.zoom, x: vistaPantalla.x + dx, y: vistaPantalla.y + dy }, true);
  }));
  $("#btn-z-centrar").addEventListener("click", () => lienzo.setVista({ zoom: 100, x: 0, y: 0 }, true));

  $("#btn-soltar").addEventListener("click", async () => {
    if (!confirm("¿Dejar el control? La presentación sigue en la PC y otro celular podrá controlarla con el código.")) return;
    try {
      ponerNegra(false);
      await sync.soltarControl();
      olvidarUltima(codigo);
      location.replace("/inicio");
    } catch (err) { aviso(err.message || "No se pudo dejar el control"); }
  });
  controlListo = true;
  aplicarHerramienta();
}

// --- Cerrar ----------------------------------------------------------------
$("#btn-cerrar").addEventListener("click", async () => {
  if (!confirm("¿Cerrar la presentación? La PC deja de mostrarla y se borra el PDF.")) return;
  await sync?.cerrar();
  if (datos?.pdf_path) await sb.storage.from(STORAGE_BUCKET).remove([datos.pdf_path]).catch(() => {});
  await sb.rpc("tablero_cerrar", { p_codigo: codigo });
  olvidarUltima(codigo);
  location.replace("/inicio");
});

window.addEventListener("pagehide", () => { if (sync) ponerNegra(false); visor?.destruir(); sync?.desconectar(); });
