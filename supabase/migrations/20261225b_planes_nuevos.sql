-- ============================================================
-- 2026-12-25 · Precios y minutos nuevos (aprobados por Juan).
-- ------------------------------------------------------------
-- Costo de LiveKit con los datos incluidos: ~$1.50 por 1 000 minutos (minuto
-- $0.0005 + ~7.5 MB a $0.12/GB). Los de antes sólo contaban el minuto y se
-- perdía dinero a tope. Regla: precio = 2 x costo.
--   Básico         $9.99  ->  3 000 min  -> ~$4.50
--   Premium       $29.99  -> 10 000 min  -> ~$15
--   Institucional $79.99  -> 26 000 min  -> ~$39
-- Desplegar ANTES cl-crear-checkout, que cobra lo que diga esta tabla.
-- ============================================================
update connectalive.planes p
   set precio_usd = v.precio, minutos_participante_mes = v.minutos
  from (values ('clase', 9.99, 3000), ('grupo', 29.99, 10000), ('escuela', 79.99, 26000)) as v(slug, precio, minutos)
 where p.slug = v.slug;
