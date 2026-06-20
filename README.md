# PoC — Plataforma FastBytes sobre Cloudflare

Prueba de concepto **ejecutable** que materializa una rebanada vertical de la arquitectura
del informe sobre el **runtime real de Cloudflare Workers**.
Corre **100 % en local** con `wrangler dev` (Miniflare) — **no requiere cuenta Cloudflare**.

## Qué demuestra

| Decisión (ADR) | Cómo se ve en el PoC |
|---|---|
| **Plataforma única, config por país (ADR-004)** | El mismo código sirve menús localizados (idioma, moneda, IVA, promo) leyendo config de **KV**. |
| **Coordinador de pedido por local (ADR-001)** | Un **Durable Object** por local cotiza, confirma y guarda el pedido con estado fuerte. |
| **Backbone de eventos (ADR-003)** | Cada hecho se publica en **Queues**; un consumidor desacoplado materializa cocina + analítica. |
| **Máquina de estados (Estado)** | `Confirmado → EnPreparación → Listo → Entregado`, cada paso publica su evento. |
| **Gobierno de versiones / flags (ADR-005)** | Versión y feature flags por país (UY en `2026.6.0`, BR aún en `2026.5.1`); canal rechazado por flag. |
| **Operación offline (ADR-002)** | El mismo Worker corre on-prem vía **workerd** (mismo binario que en la nube). |

## Cómo correrlo

```bash
# Requiere wrangler (instalado en el node_modules de la raíz del workspace).
npm run verify     # arranca wrangler dev (local), ejercita todo y guarda out/evidencia.txt
# o, para explorar a mano:
npm run dev        # http://127.0.0.1:8799  →  POST /admin/seed, GET /menu?pais=UY, ...
```

## Endpoints

| Método | Ruta | Qué hace |
|---|---|---|
| `POST` | `/admin/seed` | Siembra la config multi-país en KV |
| `GET`  | `/menu?pais=UY\|AR\|BR` | Menú localizado (idioma, moneda, IVA, promo) |
| `GET`  | `/version?pais=…` | Versión activa + feature flags del país |
| `POST` | `/pedidos` | Crea un pedido en el Durable Object del local (`{pais, localId, canal, items}`) |
| `GET`  | `/pedidos/:pais/:local/:id` | Estado del pedido |
| `POST` | `/pedidos/:pais/:local/:id/avanzar` | Avanza una transición de estado (publica evento) |
| `GET`  | `/debug/eventos` | Métricas del consumidor de la Queue |

## Despliegue real (opcional)

```bash
wrangler login        # autenticación interactiva (crea recursos en tu cuenta)
wrangler deploy       # publica el Worker + DO + Queue
```

> **Alcance.** Es una rebanada vertical, no la plataforma completa: pagos, residencia por
> jurisdicción y multi-tenant con Workers for Platforms se representan de forma conceptual.
> Su valor es probar, sobre el runtime real, que las decisiones centrales son construibles.
