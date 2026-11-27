-- Fecha en que Avalia terminó el estudio de crédito de un pagador (primera decisión:
-- aprobado o rechazado). Base del reporte mensual de estudios facturables.
ALTER TABLE public.payers ADD COLUMN IF NOT EXISTS studied_at timestamptz;
-- true cuando studied_at se dedujo para datos antiguos (no se registró en el momento)
ALTER TABLE public.payers ADD COLUMN IF NOT EXISTS studied_at_estimated boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.payers.studied_at IS
  'Primera decisión de Avalia sobre el pagador (aprobado/rechazado). No cambia si la decisión se corrige.';
COMMENT ON COLUMN public.payers.studied_at_estimated IS
  'true si studied_at se calculó a posteriori para pagadores decididos antes de existir la columna.';

-- Pagadores ya decididos: la mejor fecha disponible es la carga de la historia de
-- crédito (inicio real del estudio). Si no existe: firma del pagador; si no: registro.
-- Solo la historia de crédito se considera fecha confiable; las otras quedan marcadas.
UPDATE public.payers p
SET studied_at = coalesce(hc.fecha_historia, p.signed_at, p.created_at),
    studied_at_estimated = (hc.fecha_historia IS NULL)
FROM public.payers p2
LEFT JOIN LATERAL (
  SELECT min(d.created_at) AS fecha_historia
  FROM public.payer_documents d
  WHERE d.payer_id = p2.id AND d.doc_type = 'historia_credito'
) hc ON true
WHERE p.id = p2.id
  AND p.studied_at IS NULL
  AND p.risk_status::text IN ('aprobado', 'rechazado');

CREATE INDEX IF NOT EXISTS payers_studied_at_idx ON public.payers(studied_at) WHERE studied_at IS NOT NULL;
