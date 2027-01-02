// Notas del presentador. Un PDF no trae las notas de PowerPoint: se leen del
// .pptx original en este mismo aparato (no se sube a ningún lado) o se
// escriben a mano. Se guardan aquí por nombre y número de páginas del PDF,
// así la próxima vez que se abra esa presentación ya están.

const clave = (nombre, paginas) => `cl-notas-${nombre}|${paginas}`;

/** Notas guardadas: { "1": "texto", … } por número de diapositiva. */
export function leerNotas(nombre, paginas) {
  try { return JSON.parse(localStorage.getItem(clave(nombre, paginas)) || "{}") || {}; } catch { return {}; }
}
export function guardarNotas(nombre, paginas, notas) {
  try { localStorage.setItem(clave(nombre, paginas), JSON.stringify(notas)); return true; } catch { return false; }
}

// --- El .pptx es un zip de XML ---------------------------------------------
// Sólo se descomprimen las piezas que hacen falta; las fotos ni se tocan.
const NO_ES_PPTX = "Ese archivo no es un PowerPoint (.pptx).";

async function abrirZip(archivo) {
  const final = new DataView(await archivo.slice(Math.max(0, archivo.size - 66000)).arrayBuffer());
  let fin = final.byteLength - 22;
  while (fin >= 0 && final.getUint32(fin, true) !== 0x06054b50) fin--;
  if (fin < 0) throw new Error(NO_ES_PPTX);
  const total = final.getUint16(fin + 10, true);
  const largo = final.getUint32(fin + 12, true);
  const inicio = final.getUint32(fin + 16, true);
  const indice = new DataView(await archivo.slice(inicio, inicio + largo).arrayBuffer());
  const piezas = new Map();
  for (let i = 0, p = 0; i < total && p + 46 <= indice.byteLength; i++) {
    const nombre = indice.getUint16(p + 28, true);
    piezas.set(new TextDecoder().decode(new Uint8Array(indice.buffer, p + 46, nombre)), {
      metodo: indice.getUint16(p + 10, true),
      tamano: indice.getUint32(p + 20, true),
      donde: indice.getUint32(p + 42, true),
    });
    p += 46 + nombre + indice.getUint16(p + 30, true) + indice.getUint16(p + 32, true);
  }
  return async (ruta) => {
    const z = piezas.get(ruta);
    if (!z) return null;
    const cab = new DataView(await archivo.slice(z.donde, z.donde + 30).arrayBuffer());
    const desde = z.donde + 30 + cab.getUint16(26, true) + cab.getUint16(28, true);
    const datos = archivo.slice(desde, desde + z.tamano);
    const texto = z.metodo === 0 ? await datos.text()
      : await new Response(datos.stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
    return new DOMParser().parseFromString(texto, "application/xml");
  };
}

const todos = (nodo, nombre) => Array.from(nodo.getElementsByTagNameNS("*", nombre));

// Relaciones de una pieza: [{ id, tipo, ruta }] con la ruta ya completa.
async function relaciones(leer, ruta) {
  const corte = ruta.lastIndexOf("/");
  const doc = await leer(`${ruta.slice(0, corte)}/_rels/${ruta.slice(corte + 1)}.rels`);
  if (!doc) return [];
  return todos(doc, "Relationship").map((r) => ({
    id: r.getAttribute("Id"),
    tipo: r.getAttribute("Type").split("/").pop(),
    ruta: new URL(r.getAttribute("Target"), `https://x/${ruta}`).pathname.slice(1),
  }));
}

function textoDeNotas(doc) {
  // La página de notas trae también la miniatura y el número: sólo el cuerpo.
  const cuerpo = todos(doc, "sp").filter((sp) => todos(sp, "ph").some((ph) => ph.getAttribute("type") === "body"));
  return cuerpo.flatMap((sp) => todos(sp, "p")).map((p) =>
    todos(p, "*").map((n) => (n.localName === "t" ? n.textContent : n.localName === "br" ? "\n" : "")).join(""),
  ).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Lee las notas de un .pptx y las acomoda a las páginas del PDF.
 * Devuelve { notas, cuantas, diapositivas }. */
export async function notasDePowerPoint(archivo, paginas) {
  const leer = await abrirZip(archivo);
  const base = "ppt/presentation.xml";
  const presentacion = await leer(base);
  if (!presentacion) throw new Error(NO_ES_PPTX);
  const rutas = new Map((await relaciones(leer, base)).map((r) => [r.id, r.ruta]));
  const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  let laminas = [];
  for (const s of todos(presentacion, "sldId")) {
    const ruta = rutas.get(s.getAttributeNS(R, "id"));
    const doc = ruta && await leer(ruta);
    if (!doc) continue;
    const deNotas = (await relaciones(leer, ruta)).find((r) => r.tipo === "notesSlide");
    const hoja = deNotas && await leer(deNotas.ruta);
    laminas.push({ oculta: doc.documentElement.getAttribute("show") === "0", texto: hoja ? textoDeNotas(hoja) : "" });
  }
  // Las diapositivas ocultas pueden no haber salido en el PDF.
  const visibles = laminas.filter((l) => !l.oculta);
  if (laminas.length !== paginas && visibles.length === paginas) laminas = visibles;
  const notas = {};
  laminas.slice(0, paginas).forEach((l, i) => { if (l.texto) notas[i + 1] = l.texto; });
  return { notas, cuantas: Object.keys(notas).length, diapositivas: laminas.length };
}
