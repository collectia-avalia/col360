-- Permite a Avalia suspender las garantías de una empresa cliente sin afectar el resto
-- de la plataforma (radicación en custodia y estudios de crédito siguen funcionando).
-- Por defecto true: ningún cliente actual cambia de comportamiento al aplicar esto.
ALTER TABLE public.companies
  ADD COLUMN IF NOT EXISTS guarantees_enabled boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.companies.guarantees_enabled IS
  'Si es false, las facturas nuevas de la empresa se radican en custodia y nunca quedan garantizadas.';

-- Columna que ya existe en producción (creada a mano) pero no en las migraciones;
-- la usa el cálculo de cupo. No-op en producción.
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS guaranteed_amount numeric DEFAULT 0;
