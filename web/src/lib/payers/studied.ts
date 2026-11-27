import 'server-only'

import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Registra la fecha del estudio de crédito (primera decisión aprobado/rechazado).
 * Solo escribe si aún no tiene fecha: corregir una decisión no cuenta como otro
 * estudio ni lo mueve de mes en el reporte de facturación.
 */
export async function markPayerStudied(supabase: SupabaseClient, payerId: string) {
  const { error } = await supabase
    .from('payers')
    .update({ studied_at: new Date().toISOString(), studied_at_estimated: false })
    .eq('id', payerId)
    .is('studied_at', null)

  if (error) console.error('[ESTUDIO] No se pudo registrar la fecha del estudio:', payerId, error)
}
