// Vista del presentador: lo que rodea a la diapositiva en la tableta o el
// celular que controla — cronómetro, hora, la que sigue, notas y todas las
// diapositivas. Mover la presentación lo hace presentacion-libre.js.

import { leerNotas, guardarNotas, notasDePowerPoint } from "./notas.js";

const $ = (s) => document.querySelector(s);
const leer = (c) => { try { return JSON.parse(localStorage.getItem(c) || "null"); } catch { return null; } };
const guardar = (c, v) => { try { localStorage.setItem(c, JSON.stringify(v)); } catch {} };

const LETRA = { min: 14, max: 36, normal: 18 };

/** `alTocar(n)` avisa que se eligió la diapositiva n de la lista. */
export function crearPresentador({ codigo, nombre, visor, alTocar, aviso }) {
  let vista = 1;
  let enPantalla = 1;

  // --- Cronómetro y hora ---
  // Se guarda cuándo arrancó, no cuánto lleva: sigue bien aunque la app se cierre.
  const claveCrono = `cl-crono-${codigo}`;
  let crono = leer(claveCrono) || { desde: Date.now(), antes: 0 };
  const llevo = () => crono.antes + (crono.desde ? Date.now() - crono.desde : 0);
  function pintarReloj() {
    const s = Math.floor(llevo() / 1000);
    const dos = (n) => String(n).padStart(2, "0");
    $("#pr-crono").textContent = `${Math.floor(s / 3600)}:${dos(Math.floor(s / 60) % 60)}:${dos(s % 60)}`;
    $("#pr-hora").textContent = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const b = $("#pr-pausa");
    b.classList.toggle("en-pausa", !crono.desde);
    b.setAttribute("aria-label", crono.desde ? "Pausar el cronómetro" : "Seguir con el cronómetro");
  }
  const ponerCrono = (c) => { crono = c; guardar(claveCrono, c); pintarReloj(); };
  $("#pr-pausa").addEventListener("click", () =>
    ponerCrono(crono.desde ? { desde: null, antes: llevo() } : { desde: Date.now(), antes: crono.antes }));
  $("#pr-reinicio").addEventListener("click", () => ponerCrono({ desde: crono.desde && Date.now(), antes: 0 }));
  ponerCrono(crono);
  setInterval(pintarReloj, 500);

  // --- Notas ---
  let notas = leerNotas(nombre, visor.total);
  let letra = leer("cl-notas-letra") || LETRA.normal;
  function pintarNotas() {
    const texto = notas[vista] || "";
    $("#pr-notas").textContent = texto;
    $("#pr-notas").scrollTop = 0;
    $("#pr-notas").style.fontSize = `${letra}px`;
    $("#pr-notas").classList.toggle("oculto", !texto);
    $("#pr-sin-notas").classList.toggle("oculto", !!texto);
    $("#pr-sin-notas").textContent = Object.keys(notas).length
      ? "Esta diapositiva no tiene notas."
      : "El PDF no trae tus notas. Elige el PowerPoint original y se acomodan solas.";
  }
  const cambiarLetra = (d) => {
    letra = Math.max(LETRA.min, Math.min(LETRA.max, letra + d));
    guardar("cl-notas-letra", letra);
    pintarNotas();
  };
  $("#pr-letra-mas").addEventListener("click", () => cambiarLetra(2));
  $("#pr-letra-menos").addEventListener("click", () => cambiarLetra(-2));

  function ponerNotas(nuevas) {
    notas = nuevas;
    if (!guardarNotas(nombre, visor.total, notas)) aviso("No hubo espacio para guardar las notas en este aparato.");
    pintarNotas();
  }
  $("#pr-pptx").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    try {
      const r = await notasDePowerPoint(f, visor.total);
      if (!r.cuantas) return aviso("Ese PowerPoint no tiene notas.");
      if (Object.keys(notas).length && !confirm("¿Cambiar las notas que ya tienes por las de este PowerPoint?")) return;
      ponerNotas(r.notas);
      aviso(r.diapositivas === visor.total
        ? `Listo: ${r.cuantas} de ${visor.total} diapositivas con notas.`
        : `El PowerPoint tiene ${r.diapositivas} diapositivas y el PDF ${visor.total}: revisa que las notas coincidan.`);
    } catch (err) { aviso(err.message || "No se pudieron leer las notas."); }
  });

  let editada = null;
  $("#pr-escribir").addEventListener("click", () => {
    editada = vista;
    $("#dlg-notas-titulo").textContent = `Notas de la diapositiva ${vista}`;
    $("#dlg-notas-texto").value = notas[vista] || "";
    $("#dlg-notas").showModal();
  });
  $("#dlg-notas-no").addEventListener("click", () => $("#dlg-notas").close());
  $("#dlg-notas form").addEventListener("submit", (e) => {
    e.preventDefault();
    const texto = $("#dlg-notas-texto").value.trim();
    const nuevas = { ...notas };
    if (texto) nuevas[editada] = texto; else delete nuevas[editada];
    ponerNotas(nuevas);
    $("#dlg-notas").close();
  });

  // --- La que sigue ---
  function pintarSiguiente() {
    const n = vista + 1;
    const lamina = $("#pr-sig-lamina");
    const hay = n <= visor.total;
    $("#pr-sig").disabled = !hay;
    if (lamina.dataset.pagina === String(n)) return;
    lamina.dataset.pagina = String(n);
    lamina.removeAttribute("src");
    if (hay) visor.miniatura(n, 800).then((url) => { if (url && lamina.dataset.pagina === String(n)) lamina.src = url; });
  }

  // --- Todas las diapositivas ---
  // La miniatura se hace hasta que se asoma: abrir la lista no traba la app.
  const lista = $("#pr-todas");
  const asomadas = new IntersectionObserver((vistos) => {
    for (const v of vistos) {
      if (!v.isIntersecting) continue;
      asomadas.unobserve(v.target);
      visor.miniatura(Number(v.target.dataset.pagina)).then((url) => {
        if (url) v.target.querySelector(".dp-mini-lamina").style.backgroundImage = `url("${url}")`;
      });
    }
  }, { root: lista, rootMargin: "200px" });
  function armarLista() {
    for (let n = 1; n <= visor.total; n++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dp-mini";
      b.dataset.pagina = n;
      b.setAttribute("aria-label", `Diapositiva ${n}`);
      b.innerHTML = `<span class="dp-mini-lamina lista"></span><span class="dp-mini-num">${n}</span>`;
      b.addEventListener("click", () => { $("#dlg-todas").close(); alTocar(n); });
      lista.append(b);
      asomadas.observe(b);
    }
  }
  $("#btn-todas").addEventListener("click", () => {
    if (!lista.childElementCount) armarLista();
    for (const b of lista.children) b.classList.toggle("en-pantalla", Number(b.dataset.pagina) === enPantalla);
    $("#dlg-todas").showModal();
    lista.children[vista - 1]?.scrollIntoView({ block: "center" });
  });
  $("#dlg-todas-cerrar").addEventListener("click", () => $("#dlg-todas").close());

  return {
    /** `n` es la que mira este aparato; `proyectada`, la que ve la gente. */
    pintar(n, proyectada) {
      vista = n;
      enPantalla = proyectada;
      $("#pr-cuenta").textContent = `${n} de ${visor.total}`;
      $("#pr-avance").style.width = `${(n / visor.total) * 100}%`;
      $("#pr-ant").disabled = n <= 1;
      $("#pr-avanzar").disabled = n >= visor.total;
      pintarSiguiente();
      pintarNotas();
    },
  };
}
