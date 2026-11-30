-- Nodo navegador MIU — esquema de cola y resultados (Canada)
-- Proyecto: fxmupxpwzzxnjcscpyuw (Canada)
-- Fecha: 2026-11-30
-- ADITIVO: crea solo 3 tablas nuevas. No toca ni reescribe nada existente.
-- REGLA: en `datos` y en gossip NUNCA van credenciales ni tokens.
--        Las sesiones guardadas son cookies de sesión, no contraseñas.

create table if not exists public.tareas_navegador (
  id uuid primary key default gen_random_uuid(),
  creada_ts timestamptz not null default now(),
  origen text not null,
  tipo text not null check (tipo in ('lectura','login','formulario','cosecha','captura')),
  url text not null,
  pasos jsonb not null default '[]'::jsonb,
  sitio text,
  estado text not null default 'pendiente'
    check (estado in ('pendiente','en_curso','hecho','fallo','necesita_humano')),
  intentos int not null default 0,
  resultado_id uuid
);

create table if not exists public.resultados_navegador (
  id uuid primary key default gen_random_uuid(),
  tarea_id uuid not null references public.tareas_navegador(id),
  ts timestamptz not null default now(),
  motor text not null check (motor in ('cloudflare','github-actions','termux')),
  resumen text not null,
  datos jsonb not null default '{}'::jsonb,
  captura_url text,
  error text
);

create table if not exists public.sesiones_navegador (
  sitio text primary key,
  storage_state jsonb not null default '{}'::jsonb,
  actualizada_ts timestamptz not null default now(),
  valida_hasta timestamptz
);

-- Índices para la cola (la tarea pendiente más antigua se toma primero)
create index if not exists idx_tareas_pendientes
  on public.tareas_navegador (creada_ts) where estado = 'pendiente';
create index if not exists idx_resultados_tarea
  on public.resultados_navegador (tarea_id);
create index if not exists idx_tareas_estado
  on public.tareas_navegador (estado, creada_ts);
