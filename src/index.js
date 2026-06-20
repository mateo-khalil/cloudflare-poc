// =============================================================================
// PoC — Plataforma FastBytes sobre Cloudflare  (Caso CDE-2026 · INF0550)
// -----------------------------------------------------------------------------
// Demuestra, sobre el runtime real de Cloudflare Workers (corre local con
// `wrangler dev`, sin cuenta), tres claves de la arquitectura del informe:
//
//   1) Plataforma ÚNICA config-driven (ADR-004): el MISMO código sirve a todos
//      los países; las diferencias (moneda, idioma, IVA, precios, promos,
//      versión activa, feature flags) viven en KV, no en forks.
//   2) Coordinador de pedido por local (ADR-001): un Durable Object por local
//      serializa el ciclo de vida del pedido (máquina de estados) con
//      consistencia fuerte por entidad, sin condiciones de carrera.
//   3) Backbone de eventos (ADR-003): cada hecho de dominio se publica en una
//      Queue; un consumidor desacoplado materializa cocina y analítica.
//
// El mismo artefacto puede ejecutarse en el borde de la nube (Workers) y, vía
// `workerd` (runtime open-source), en el nodo on-prem del local para operar
// offline (ADR-002) — un solo binario, sin reescrituras.
// =============================================================================

// ---- Catálogo corporativo (compartido por TODOS los países) -----------------
const CATALOGO = [
  { sku: "FB-BURGER",  nombre: { es: "Hamburguesa Clásica", "pt-BR": "Hambúrguer Clássico" }, base: 100 },
  { sku: "FB-BURRITO", nombre: { es: "Burrito FastBytes",   "pt-BR": "Burrito FastBytes" },   base: 120 },
  { sku: "FB-FRIES",   nombre: { es: "Papas Fritas",        "pt-BR": "Batata Frita" },        base:  60 },
  { sku: "FB-ICE",     nombre: { es: "Helado",              "pt-BR": "Sorvete" },             base:  50 },
];

// ---- Configuración POR PAÍS (en producción vive en KV / Flagship) -----------
// Todo lo que varía entre países es DATO, no CÓDIGO: una sola plataforma.
const PAISES_DEFAULT = {
  UY: { moneda: "UYU", simbolo: "$U", idioma: "es",    iva: 0.22, factor: 1.0,
        promo: { sku: "FB-ICE",   tipo: "2x1",  desc: "2x1 en Helados" },
        version: "2026.6.0", flags: { totem: true, app: true,  delivery: true  } },
  AR: { moneda: "ARS", simbolo: "$",  idioma: "es",    iva: 0.21, factor: 9.5,
        promo: { sku: "FB-FRIES", tipo: "-20%", desc: "20% off en Papas" },
        version: "2026.6.0", flags: { totem: true, app: true,  delivery: false } },
  BR: { moneda: "BRL", simbolo: "R$", idioma: "pt-BR", iva: 0.17, factor: 0.30,
        promo: null,
        // BR todavía no recibió el rollout 2026.6.0 → gobierno de versiones por país (ADR-005)
        version: "2026.5.1", flags: { totem: true, app: false, delivery: true  } },
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj, null, 2), {
    status, headers: { "content-type": "application/json; charset=utf-8" },
  });

// Lee la config de un país desde KV; si no fue sembrada, cae al default embebido.
async function configPais(env, pais) {
  const raw = await env.CONFIG.get(`pais:${pais}`);
  return raw ? JSON.parse(raw) : PAISES_DEFAULT[pais] ?? null;
}

// Cotiza un pedido aplicando precio por país, promo e impuestos (config-driven).
function cotizar(cfg, items) {
  const lineas = items.map((it) => {
    const prod = CATALOGO.find((p) => p.sku === it.sku);
    if (!prod) throw new Error(`SKU desconocido: ${it.sku}`);
    const precioUnit = Math.round(prod.base * cfg.factor);
    let importe = precioUnit * it.qty;
    let promoAplicada = null;
    if (cfg.promo && cfg.promo.sku === it.sku) {
      if (cfg.promo.tipo === "2x1") importe = precioUnit * Math.ceil(it.qty / 2);
      else if (cfg.promo.tipo === "-20%") importe = Math.round(importe * 0.8);
      promoAplicada = cfg.promo.desc;
    }
    return {
      sku: it.sku, nombre: prod.nombre[cfg.idioma] ?? prod.nombre.es,
      qty: it.qty, precioUnit, importe, promo: promoAplicada,
    };
  });
  const subtotal = lineas.reduce((a, l) => a + l.importe, 0);
  const impuesto = Math.round(subtotal * cfg.iva);
  return { lineas, subtotal, impuesto, total: subtotal + impuesto,
           moneda: cfg.moneda, simbolo: cfg.simbolo };
}

// =============================================================================
//  Worker (borde de la nube): API por canal + productor de eventos
// =============================================================================
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);

    try {
      // -- Salud / runtime -------------------------------------------------
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, runtime: "Cloudflare Workers (workerd)", servicio: "fastbytes-poc" });
      }

      // -- Sembrar config multi-país en KV (config-driven, sin forks) -------
      if (request.method === "POST" && url.pathname === "/admin/seed") {
        let n = 0;
        for (const [pais, cfg] of Object.entries(PAISES_DEFAULT)) {
          await env.CONFIG.put(`pais:${pais}`, JSON.stringify(cfg));
          n++;
        }
        await env.CONFIG.put("metric:eventos", "0");
        await env.CONFIG.put("metric:comandas", "0");
        return json({ sembrado: true, paises: Object.keys(PAISES_DEFAULT), claves: n });
      }

      // -- Menú localizado por país (mismo catálogo, distinta config) ------
      if (request.method === "GET" && url.pathname === "/menu") {
        const pais = (url.searchParams.get("pais") || "UY").toUpperCase();
        const cfg = await configPais(env, pais);
        if (!cfg) return json({ error: `país no configurado: ${pais}` }, 404);
        const menu = CATALOGO.map((p) => ({
          sku: p.sku,
          nombre: p.nombre[cfg.idioma] ?? p.nombre.es,
          precio: `${cfg.simbolo} ${Math.round(p.base * cfg.factor)}`,
        }));
        return json({ pais, idioma: cfg.idioma, moneda: cfg.moneda,
          iva: `${(cfg.iva * 100).toFixed(0)}%`, promo: cfg.promo?.desc ?? "—", menu });
      }

      // -- Versión activa + feature flags por país (gobierno de despliegue) -
      if (request.method === "GET" && url.pathname === "/version") {
        const pais = (url.searchParams.get("pais") || "UY").toUpperCase();
        const cfg = await configPais(env, pais);
        if (!cfg) return json({ error: `país no configurado: ${pais}` }, 404);
        return json({ pais, versionActiva: cfg.version, featureFlags: cfg.flags });
      }

      // -- Crear pedido → coordinador del local (Durable Object) -----------
      if (request.method === "POST" && url.pathname === "/pedidos") {
        const body = await request.json();
        const { pais, localId, items, canal = "caja" } = body;
        const cfg = await configPais(env, (pais || "").toUpperCase());
        if (!cfg) return json({ error: `país no configurado: ${pais}` }, 404);
        // Canal habilitado según feature flag del país (config-driven).
        if (canal !== "caja" && cfg.flags[canal] === false)
          return json({ error: `canal '${canal}' deshabilitado en ${pais}` }, 409);

        const stub = pedidoStub(env, pais, localId);
        const res = await stub.fetch("https://do/crear", {
          method: "POST",
          body: JSON.stringify({ pais: pais.toUpperCase(), localId, items, canal }),
        });
        return new Response(res.body, res);
      }

      // -- Consultar / avanzar el ciclo de vida de un pedido ---------------
      // /pedidos/:pais/:localId/:pedidoId        (GET estado)
      // /pedidos/:pais/:localId/:pedidoId/avanzar (POST transición)
      if (parts[0] === "pedidos" && parts.length >= 4) {
        const [, pais, localId, pedidoId, accion] = parts;
        const stub = pedidoStub(env, pais, localId);
        if (request.method === "GET" && !accion) {
          return stub.fetch(`https://do/estado?id=${pedidoId}`);
        }
        if (request.method === "POST" && accion === "avanzar") {
          return stub.fetch("https://do/avanzar", {
            method: "POST", body: JSON.stringify({ id: pedidoId }),
          });
        }
      }

      // -- Métricas del consumidor (analítica) — sin sleeps en la verif. ---
      if (request.method === "GET" && url.pathname === "/debug/eventos") {
        const eventos = Number((await env.CONFIG.get("metric:eventos")) || 0);
        const comandas = Number((await env.CONFIG.get("metric:comandas")) || 0);
        return json({ eventosProcesados: eventos, comandasGeneradas: comandas });
      }

      return json({ error: "ruta no encontrada", path: url.pathname }, 404);
    } catch (err) {
      return json({ error: String(err?.message ?? err) }, 500);
    }
  },

  // ---------------------------------------------------------------------------
  //  Consumidor de eventos (backbone pub/sub): cocina + analítica desacopladas
  // ---------------------------------------------------------------------------
  async queue(batch, env) {
    for (const msg of batch.messages) {
      const ev = msg.body;
      // Tiempo casi-real + analítica se alimentan del MISMO flujo de eventos.
      await bump(env, "metric:eventos");
      switch (ev.type) {
        case "PedidoConfirmado":
          console.log(`[bus] PedidoConfirmado  ${ev.pais}:${ev.localId} #${ev.numero}  total=${ev.total}`);
          console.log(`      └─→ cocina:    ComandaCreada (KDS)`);
          console.log(`      └─→ analítica: ingest venta (DW ≤24h)`);
          await bump(env, "metric:comandas");
          break;
        case "PedidoListo":
          console.log(`[bus] PedidoListo       ${ev.pais}:${ev.localId} #${ev.numero}  └─→ entrega: notificar puesto`);
          break;
        case "PedidoEntregado":
          console.log(`[bus] PedidoEntregado   ${ev.pais}:${ev.localId} #${ev.numero}  └─→ Live Ops: cerrar`);
          break;
        default:
          console.log(`[bus] ${ev.type} ${ev.pais}:${ev.localId}`);
      }
      msg.ack();
    }
  },
};

function pedidoStub(env, pais, localId) {
  // 1 Durable Object por local: clave estable = "PAIS:local".
  const id = env.PEDIDOS.idFromName(`${String(pais).toUpperCase()}:${localId}`);
  return env.PEDIDOS.get(id);
}

async function bump(env, key) {
  const n = Number((await env.CONFIG.get(key)) || 0) + 1;
  await env.CONFIG.put(key, String(n));
}

// =============================================================================
//  Durable Object — Coordinador de Pedido del local
//  Estado fuerte por entidad: serializa transiciones, sin condiciones de carrera.
//  Máquina de estados: Confirmado → EnPreparación → Listo → Entregado
// =============================================================================
const SIGUIENTE = { Confirmado: "EnPreparación", "EnPreparación": "Listo", Listo: "Entregado" };
const EVENTO_DE = { "EnPreparación": "ComandaEnPreparacion", Listo: "PedidoListo", Entregado: "PedidoEntregado" };

export class PedidoCoordinator {
  constructor(state, env) {
    this.state = state;          // DurableObjectState (storage transaccional por entidad)
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Crear y confirmar un pedido (cobro asumido OK en el PoC).
    if (request.method === "POST" && url.pathname === "/crear") {
      const { pais, localId, items, canal } = await request.json();
      const cfg = await configPais(this.env, pais);
      const cotizacion = cotizar(cfg, items);

      const numero = ((await this.state.storage.get("seq")) || 0) + 1;
      await this.state.storage.put("seq", numero);
      const id = String(numero).padStart(3, "0");

      const pedido = {
        id, numero, pais, localId, canal, estado: "Confirmado",
        ...cotizacion, creado: new Date().toISOString(), historial: ["Confirmado"],
      };
      await this.state.storage.put(`pedido:${id}`, pedido);

      // Publica el hecho de dominio en el backbone de eventos.
      await this.env.EVENTOS.send({
        type: "PedidoConfirmado", pais, localId, pedidoId: id, numero, total: pedido.total,
      });
      return json(pedido, 201);
    }

    // Consultar estado actual del pedido.
    if (request.method === "GET" && url.pathname === "/estado") {
      const id = url.searchParams.get("id");
      const pedido = await this.state.storage.get(`pedido:${id}`);
      return pedido ? json(pedido) : json({ error: "pedido inexistente" }, 404);
    }

    // Avanzar una transición de la máquina de estados (con guarda).
    if (request.method === "POST" && url.pathname === "/avanzar") {
      const { id } = await request.json();
      const pedido = await this.state.storage.get(`pedido:${id}`);
      if (!pedido) return json({ error: "pedido inexistente" }, 404);
      const siguiente = SIGUIENTE[pedido.estado];
      if (!siguiente) return json({ error: `estado terminal: ${pedido.estado}` }, 409);

      pedido.estado = siguiente;
      pedido.historial.push(siguiente);
      await this.state.storage.put(`pedido:${id}`, pedido);

      // Cada transición relevante publica su evento (cocina/entrega/Live Ops).
      await this.env.EVENTOS.send({
        type: EVENTO_DE[siguiente], pais: pedido.pais, localId: pedido.localId,
        pedidoId: id, numero: pedido.numero,
      });
      return json({ id, estado: pedido.estado, historial: pedido.historial });
    }

    return json({ error: "ruta DO no encontrada" }, 404);
  }
}
