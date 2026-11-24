'use server'

import React from 'react'

import { createAdminClient } from '@/lib/supabase/admin'
import { tenantOrError } from '@/lib/auth/guards'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { sendEmail } from '@/lib/email/send'
import { InvoiceEmail } from '@/components/emails/InvoiceEmail'

const invoiceSchema = z.object({
  invoiceNumber: z.string().min(1),
  payerId: z.string().uuid(),
  amount: z.coerce.number().positive().finite(),
  issueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  fundsOrigin: z.literal('on'),
  factoringTerms: z.literal('on'),
})

const INVOICE_STATUSES = ['vigente', 'vencida', 'pagada']
const ALLOWED_INVOICE_EXTENSIONS = ['pdf', 'xml']
const MAX_INVOICE_FILE_BYTES = 10 * 1024 * 1024

export async function createInvoiceAction(formData: FormData) {
  // Validar rol y empresa (las escrituras van con service_role tras este control)
  const auth = await tenantOrError('superadmin', 'cartera')
  if ('error' in auth) return { error: 'No tienes permisos para cargar facturas (Requiere rol Superadmin o Cartera)' }
  const { profile, companyId } = auth
  const supabase = createAdminClient()

  // 1. Validar Datos
  const rawData = {
    invoiceNumber: formData.get('invoiceNumber'),
    payerId: formData.get('payerId'),
    amount: formData.get('amount'),
    issueDate: formData.get('issueDate'),
    dueDate: formData.get('dueDate'),
    fundsOrigin: formData.get('funds_origin'),
    factoringTerms: formData.get('factoring_terms'),
  }

  const wantsGuarantee = formData.get('wantsGuarantee') === 'on'

  const validation = invoiceSchema.safeParse(rawData)

  if (!validation.success) {
    return { error: 'Datos inválidos', details: validation.error.flatten().fieldErrors }
  }

  const { invoiceNumber, payerId, amount: numericAmount, issueDate, dueDate } = validation.data

  if (dueDate < issueDate) {
    return { error: 'La fecha de vencimiento no puede ser anterior a la fecha de emisión.' }
  }

  // --- VALIDACIÓN DE BLOQUEO POR MORA ---
  const formatter = new Intl.DateTimeFormat('fr-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
  const todayBogotaStr = formatter.format(new Date())

  const { data: overdueInvoices, error: overdueError } = await supabase
    .from('invoices')
    .select('id, legal_declarations')
    .eq('payer_id', payerId)
    .eq('company_id', companyId)
    .neq('status', 'pagada')
    .lt('due_date', todayBogotaStr)

  if (overdueError) {
    console.error('Error consultando mora del pagador:', overdueError)
    return { error: 'Error consultando facturas en mora' }
  }

  // Filtrar facturas anuladas
  const actualOverdue = (overdueInvoices || []).filter(inv => {
    const isAnulada = inv.legal_declarations && (inv.legal_declarations as any).anulada === true
    return !isAnulada
  })

  if (actualOverdue.length > 0) {
    return { error: 'El deudor (pagador) seleccionado presenta facturas en mora. No se permite radicar nuevas facturas a su nombre hasta que se ponga al día.' }
  }
  // --------------------------------------

  // 2. Lógica de Negocio: Calcular Garantía
  // Consultar Pagador
  const { data: payer, error: payerError } = await supabase
    .from('payers')
    .select('risk_status, approved_quota')
    .eq('id', payerId)
    .eq('company_id', companyId)
    .single()

  if (payerError || !payer) {
    return { error: 'Error consultando el pagador' }
  }

  // Consultar Uso Actual del Cupo (Sumar guaranteed_amount de facturas vigentes)
  const { data: activeInvoices, error: quotaError } = await supabase
    .from('invoices')
    .select('guaranteed_amount')
    .eq('payer_id', payerId)
    .neq('status', 'pagada')
    .eq('is_guaranteed', true)

  const usedQuota = activeInvoices?.reduce((sum, inv) => sum + (inv.guaranteed_amount || 0), 0) || 0
  const availableQuota = (payer.approved_quota || 0) - usedQuota

  // Avalia puede suspender las garantías de una empresa (p. ej. si superó su bolsa).
  // Si no se puede leer el estado, se asume suspendida: nunca garantizar por error.
  const { data: company } = await supabase
    .from('companies')
    .select('guarantees_enabled')
    .eq('id', companyId)
    .maybeSingle()
  const guaranteesEnabled = company?.guarantees_enabled === true

  let isGuaranteed = false
  let guaranteedAmount = 0
  let warningMessage = null

  if (wantsGuarantee && !guaranteesEnabled) {
    warningMessage = "La garantía de facturas está suspendida para tu empresa. Factura radicada en Custodia."
  } else if (wantsGuarantee && payer.risk_status === 'aprobado') {
    if (availableQuota >= numericAmount) {
      // Caso A: Cupo Total
      isGuaranteed = true
      guaranteedAmount = numericAmount
    } else if (availableQuota > 0) {
      // Caso B: Garantía Parcial
      isGuaranteed = true
      guaranteedAmount = availableQuota

      const formatter = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 })
      warningMessage = `Factura parcialmente garantizada por límite de cupo (${formatter.format(guaranteedAmount)} de ${formatter.format(numericAmount)})`
    } else {
      // Caso C: Sin Cupo
      isGuaranteed = false
      guaranteedAmount = 0
      warningMessage = "Sin cupo disponible. Factura radicada en Custodia."
    }
  } else if (wantsGuarantee && payer.risk_status !== 'aprobado') {
    warningMessage = "El pagador no está aprobado para garantías. Factura radicada en Custodia."
  }

  // 3. Subir Archivo
  const file = formData.get('fileInvoice') as File
  let fileUrl = null

  if (file && file.size > 0) {
    const fileExt = (file.name.split('.').pop() || '').toLowerCase()
    if (!ALLOWED_INVOICE_EXTENSIONS.includes(fileExt)) {
      return { error: 'El archivo de la factura debe ser PDF o XML' }
    }
    if (file.size > MAX_INVOICE_FILE_BYTES) {
      return { error: 'El archivo de la factura supera el tamaño máximo (10 MB)' }
    }
    const safeInvoiceNumber = invoiceNumber.replace(/[^A-Za-z0-9_-]/g, '_')
    const filePath = `${companyId}/${payerId}/${safeInvoiceNumber}_${Date.now()}.${fileExt}`

    const { error: uploadError } = await supabase.storage
      .from('invoices-docs')
      .upload(filePath, file)

    if (uploadError) {
      console.error('Error subiendo factura:', uploadError)
      return { error: 'Error subiendo el archivo de la factura' }
    }

    // Construir URL pública o privada (en este caso guardamos el path)
    fileUrl = filePath
  } else {
    return { error: 'Debes subir el archivo de la factura (PDF/XML)' }
  }

  // 4. Guardar Factura
  const { error: insertError } = await supabase
    .from('invoices')
    .insert({
      invoice_number: invoiceNumber,
      payer_id: payerId,
      client_id: profile.id,
      company_id: companyId,
      amount: numericAmount,
      issue_date: issueDate,
      due_date: dueDate,
      file_url: fileUrl,
      status: 'vigente',
      is_guaranteed: isGuaranteed,
      guaranteed_amount: guaranteedAmount,
      legal_declarations: {
        funds_origin: true,
        factoring_terms: true,
        accepted_at: new Date().toISOString(),
        ip_address: 'request_ip_placeholder' // En Next.js App Router obtener la IP requiere headers(), lo omitimos por ahora
      }
    })

  if (insertError) {
    console.error('Error guardando factura:', insertError)
    await supabase.storage.from('invoices-docs').remove([fileUrl])
    return { error: 'Error guardando la factura en base de datos' }
  }

  // Retornamos el estado para mostrar feedback en el cliente
  revalidatePath('/dashboard/invoices')

  return {
    success: true,
    message: warningMessage || (isGuaranteed ? "Factura radicada y garantizada exitosamente." : "Factura radicada correctamente."),
    isGuaranteed,
    warningMessage
  }
}

export async function toggleInvoiceStatus(invoiceId: string, newStatus: string) {
  const auth = await tenantOrError('superadmin', 'cartera')
  if ('error' in auth) return { error: 'No tienes permisos para cambiar el estado de facturas' }
  const { companyId } = auth

  if (!INVOICE_STATUSES.includes(newStatus)) {
    return { error: 'Estado de factura no válido' }
  }

  const supabase = createAdminClient()
  const { data: updated, error } = await supabase
    .from('invoices')
    .update({ status: newStatus })
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .select('id')

  if (error || !updated || updated.length === 0) {
    return { error: 'Error actualizando estado' }
  }

  revalidatePath('/dashboard/invoices')
  return { success: true }
}

/**
 * El destinatario es SIEMPRE el contacto del pagador guardado en BD. El parámetro
 * `_email` se conserva por compatibilidad con la UI pero no se usa: así nadie puede
 * usar el dominio de Avalia para enviar correos a direcciones arbitrarias.
 */
export async function sendInvoiceEmailAction(invoiceId: string, _email: string, subject: string, body: string) {
  const auth = await tenantOrError('superadmin', 'cartera')
  if ('error' in auth) return { error: 'No tienes permisos para enviar correos de facturas' }
  const { user, companyId } = auth
  const supabase = createAdminClient()

  // Consultar detalles de la factura (solo de la propia empresa)
  const { data: invoice } = await supabase
    .from('invoices')
    .select(`
            invoice_number,
            amount,
            due_date,
            payers (
                razon_social,
                contact_email
            )
        `)
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .single()

  if (!invoice) return { error: 'Factura no encontrada' }

  const payerRelation = invoice.payers as unknown
  const payerData = (Array.isArray(payerRelation) ? payerRelation[0] : payerRelation) as
    { razon_social?: string; contact_email?: string } | null
  const recipient = payerData?.contact_email
  if (!recipient) return { error: 'El pagador no tiene email de contacto configurado.' }

  const payerName = payerData?.razon_social || 'Cliente'
  const invoiceNumber = invoice?.invoice_number || 'N/A'
  const formattedAmount = invoice?.amount
    ? new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(invoice.amount)
    : '$ 0'
  const dueDate = invoice?.due_date || 'N/A'

  try {
    const result = await sendEmail({
      to: recipient,
      subject: subject.slice(0, 200),
      react: InvoiceEmail({
        invoiceNumber,
        amount: formattedAmount,
        dueDate,
        payerName,
        message: body
      }) as React.ReactElement
    })

    if (!result.success) {
      console.error('Error enviando email:', result.error)
      return { error: 'Error enviando el correo: ' + result.error }
    }

    console.log(`[AUDIT] Email enviado por ${user.email} para factura ${invoiceId} a ${recipient}`)

    return { success: true }

  } catch (err) {
    console.error('Excepción enviando email:', err)
    return { error: 'Error inesperado al enviar correo' }
  }
}
