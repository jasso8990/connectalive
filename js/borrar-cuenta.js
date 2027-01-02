// Borrar mi cuenta: primero los archivos (la base no puede tocar Storage) y
// luego todo lo demás con `borrar_mi_cuenta`.

import { sb } from "./supabase.js";
import { currentUser, salir } from "./auth.js";
import { mostrarMensaje } from "./util.js";
import { STORAGE_BUCKET } from "./config.js";

const $ = (s) => document.querySelector(s);
const user = await currentUser();
$(user ? "#con-sesion" : "#sin-sesion").classList.remove("oculto");
if (user) $("#correo").textContent = user.email;

// Junta los archivos de una carpeta y de las que tenga adentro.
async function archivosDe(carpeta) {
  const { data, error } = await sb.storage.from(STORAGE_BUCKET).list(carpeta, { limit: 1000 });
  if (error) throw error;
  const rutas = [];
  for (const a of data) {
    if (a.id) rutas.push(`${carpeta}/${a.name}`);
    else rutas.push(...await archivosDe(`${carpeta}/${a.name}`));
  }
  return rutas;
}

$("#btn-borrar").addEventListener("click", async (e) => {
  if (!confirm("¿Borrar tu cuenta y todos tus datos de Connectalive? No se puede deshacer.")) return;
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = "Borrando…";
  try {
    const { data: salas } = await sb.from("salas").select("id").eq("dirigente_id", user.id);
    const carpetas = [`libres/${user.id}`, ...(salas || []).flatMap((s) => [s.id, `presentaciones/${s.id}`])];
    for (const c of carpetas) {
      const rutas = await archivosDe(c);
      if (!rutas.length) continue;
      const { error } = await sb.storage.from(STORAGE_BUCKET).remove(rutas);
      if (error) throw error;
    }
    const { data, error } = await sb.rpc("borrar_mi_cuenta");
    if (error) throw error;
    // Lo que quedó en este aparato: notas, cronómetros y controles.
    try { Object.keys(localStorage).filter((k) => /^cl[-_]/.test(k)).forEach((k) => localStorage.removeItem(k)); } catch {}
    await salir().catch(() => {});
    $("#con-sesion").classList.add("oculto");
    mostrarMensaje($("#mensaje"), data.cuenta_borrada
      ? "Listo. Tu cuenta y tus datos se borraron."
      : "Listo. Se borró todo lo de Connectalive. Tu acceso sigue porque lo usas en otra de nuestras apps.", "ok");
  } catch (err) {
    b.disabled = false;
    b.textContent = "Borrar mi cuenta y mis datos";
    mostrarMensaje($("#mensaje"), /plan activo/.test(err.message) ? err.message
      : "No se pudo borrar ahora. Intenta otra vez o escríbenos a soporte@smrt-app.org y la borramos nosotros.");
  }
});
