-- Escalón de patrones — registro por plataforma (Canada)
-- Proyecto: fxmupxpwzzxnjcscpyuw (Canada). Fecha: 2026-12-01.
-- ADITIVO: crea 2 tablas + 1 vista nuevas; la migración de sesiones añade
-- una columna con valor por defecto y re-clava la PK (sin borrar filas).
-- REGLA: en estas tablas NUNCA van credenciales ni tokens: solo nombres,
-- parámetros, HTTP y fechas.

-- Perfiles de comportamiento (definiciones versionadas). Los parámetros
-- coinciden con PERFILES v1 de runner/comportamiento.mjs.
create table if not exists public.perfiles_comportamiento (
  id text primary key,
  version int not null default 1,
  descripcion text not null,
  parametros jsonb not null default '{}'::jsonb,
  activo boolean not null default true,
  creado_ts timestamptz not null default now()
);

insert into public.perfiles_comportamiento (id, version, descripcion, parametros) values
('silencioso', 1, 'Control. Sin ratón, sin tecleo simulado, solo cargar y esperar.',
 '{"raton":null,"tecleo":null,"scroll":null,"dwell_ms":[3000,3000],"idle_move_prob":0}'::jsonb),
('tortuga', 1, 'Lento y cuidadoso. Dwell largos, ratón lento, muchas pausas.',
 '{"raton":{"pasos_factor":1.5,"jitter_sigma":2,"overshoot_px":12,"hover_ms":[600,1200]},"tecleo":{"media_ms":140,"sigma_log":0.45,"pausa_puntuacion_ms":220,"pausa_pensamiento_ms":[500,1200],"correccion_prob":0.05},"scroll":{"tramo_px":[120,300],"pausa_ms":[600,1500]},"dwell_ms":[4000,7000],"idle_move_prob":0.03}'::jsonb),
('normal', 1, 'Mediana humana. El perfil por defecto.',
 '{"raton":{"pasos_factor":1.0,"jitter_sigma":1.5,"overshoot_px":8,"hover_ms":[300,1000]},"tecleo":{"media_ms":90,"sigma_log":0.45,"pausa_puntuacion_ms":150,"pausa_pensamiento_ms":[300,800],"correccion_prob":0.03},"scroll":{"tramo_px":[200,500],"pausa_ms":[400,1200]},"dwell_ms":[2000,5000],"idle_move_prob":0.02}'::jsonb),
('rapido', 1, 'Rápido pero variable. Prueba si la velocidad en sí es la señal.',
 '{"raton":{"pasos_factor":0.7,"jitter_sigma":1,"overshoot_px":5,"hover_ms":[150,500]},"tecleo":{"media_ms":60,"sigma_log":0.4,"pausa_puntuacion_ms":90,"pausa_pensamiento_ms":[200,500],"correccion_prob":0.02},"scroll":{"tramo_px":[300,700],"pausa_ms":[200,700]},"dwell_ms":[1500,3000],"idle_move_prob":0.01}'::jsonb)
on conflict (id) do nothing;

-- Un intento = una prueba de (plataforma, motor, sustrato, perfil)
create table if not exists public.intentos_desafio (
  id uuid primary key default gen_random_uuid(),
  ts timestamptz not null default now(),
  tarea_id uuid references public.tareas_navegador(id),
  resultado_id uuid references public.resultados_navegador(id),
  sitio text not null,
  sistema_desafio text not null,
  motor text not null,
  submotor text not null,
  sustrato text not null,
  perfil_id text not null references public.perfiles_comportamiento(id),
  semilla int,
  senales jsonb not null default '{}'::jsonb,
  resultado text not null check (resultado in ('superado','humano','no_disponible','error')),
  codigo_error text,
  duracion_ms int,
  evidencia jsonb not null default '{}'::jsonb
);

create index if not exists idx_intentos_sistema
  on public.intentos_desafio (sistema_desafio, motor, submotor, perfil_id);
create index if not exists idx_intentos_sustrato
  on public.intentos_desafio (sustrato, ts);
create index if not exists idx_intentos_tarea
  on public.intentos_desafio (tarea_id, sustrato, ts);

-- Resumen por (sistema, motor, submotor, perfil): lo que el selector lee
create or replace view public.resumen_patrones as
select sistema_desafio, motor, submotor, perfil_id,
  count(*) as intentos,
  count(*) filter (where resultado = 'superado') as exitos,
  round(100.0 * count(*) filter (where resultado = 'superado')
        / nullif(count(*), 0), 1) as tasa_exito_pct,
  max(ts) filter (where resultado = 'superado') as ultimo_exito,
  max(ts) as ultimo_intento
from public.intentos_desafio
group by sistema_desafio, motor, submotor, perfil_id;

-- Sesiones: la clave pasa de `sitio` a (sitio, sustrato). Las filas que ya
-- existen son del sustrato jaimepvicente (único motor hasta hoy) y lo
-- conservan por defecto. OJO: tras este cambio, los upserts deben usar
-- on_conflict=sitio,sustrato (ver parches de index.ts / run.mjs); el
-- on_conflict=sitio viejo fallaría y la sesión simplemente no se guardaría
-- (las llamadas van en try/catch, no es fatal).
alter table public.sesiones_navegador
  add column if not exists sustrato text not null default 'jaimepvicente';
alter table public.sesiones_navegador
  drop constraint if exists sesiones_navegador_pkey;
alter table public.sesiones_navegador
  add constraint sesiones_navegador_pkey primary key (sitio, sustrato);
