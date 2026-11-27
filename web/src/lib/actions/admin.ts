'use server'

import { createAdminClient } from '@/lib/supabase/admin'
import { revalidatePath } from 'next/cache'
import { sendEmail } from '@/lib/email/send'
import { denyUnlessPlatformAdmin } from '@/lib/auth/guards'
import { markPayerStudied } from '@/lib/payers/studied'
import { PayerWelcomeHtml } from '@/components/emails/htmlTemplates'

// --- GESTIÓN DE CLIENTES ---

export async function deleteClientAction(userId: string) {
    const denied = await denyUnlessPlatformAdmin()
    if (denied) return { error: denied.error }

    const supabase = createAdminClient()

    try {
        const { data: target } = await supabase.from('profiles').select('role').eq('id', userId).maybeSingle()
        if (target?.role === 'admin') {
            return { error: 'No se puede eliminar un usuario administrador de la plataforma desde aquí.' }
        }

        console.log(`[ADMIN] Intentando eliminar cliente: ${userId}`)
        const { error: authError } = await supabase.auth.admin.deleteUser(userId)

        if (authError) {
            console.error('Error eliminando usuario de Auth:', authError)
            return { error: `Error en Auth: ${authError.message}` }
        }

        // Con ON DELETE CASCADE en la DB, esto debería limpiar todo.
        const { error: profileError } = await supabase
            .from('profiles')
            .delete()
            .eq('id', userId)

        if (profileError) {
            console.error('Error eliminando perfil:', profileError)
            return { error: `Error en Base de Datos: ${profileError.message}` }
        }

        revalidatePath('/admin/clients')
        return { success: true }
    } catch (e) {
        console.error('Excepción en deleteClientAction:', e)
        return { error: 'Error inesperado al procesar la solicitud.' }
    }
}

export async function updateClientAction(userId: string, formData: FormData) {
    const denied = await denyUnlessPlatformAdmin()
    if (denied) return { error: denied.error }

    const supabase = createAdminClient()
    const companyName = formData.get('companyName') as string
    const email = formData.get('email') as string
    const totalBag = Number(formData.get('totalBag'))
    const maxExposure = Number(formData.get('maxExposure'))
    const creditStudyFee = Number(formData.get('creditStudyFee'))

    try {
        // 1. Obtener company_id del perfil
        const { data: currentProfile } = await supabase
            .from('profiles')
            .select('company_id')
            .eq('id', userId)
            .single()

        // 2. Actualizar Auth (Email) si cambió
        if (email) {
            const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
                email: email,
                email_confirm: true // Auto-confirmar cambio
            })
            if (authError) throw new Error('Error actualizando email: ' + authError.message)
        }

        // 3. Actualizar Profile
        const { error: profileError } = await supabase
            .from('profiles')
            .update({
                company_name: companyName,
                email: email,
                total_bag: totalBag,
                max_exposure: maxExposure,
                credit_study_fee: creditStudyFee
            })
            .eq('id', userId)

        if (profileError) throw new Error('Error actualizando perfil: ' + profileError.message)

        // 4. Actualizar Empresa (si existe vinculación)
        if (currentProfile?.company_id) {
            // El formulario envía 'true'/'false'; si no viene, no se toca el valor actual
            const guaranteesField = formData.get('guaranteesEnabled')
            const guaranteesUpdate = guaranteesField === 'true' || guaranteesField === 'false'
                ? { guarantees_enabled: guaranteesField === 'true' }
                : {}

            const { error: companyError } = await supabase
                .from('companies')
                .update({
                    name: companyName,
                    credit_study_fee: creditStudyFee,
                    ...guaranteesUpdate
                })
                .eq('id', currentProfile.company_id)

            if (companyError) {
                console.error('Error sincronizando con tabla companies:', companyError)
                throw new Error('Error actualizando la empresa: ' + companyError.message)
            }
        }

        revalidatePath('/admin/clients')
        revalidatePath(`/admin/clients/${userId}`)
        return { success: true }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Error inesperado al procesar la solicitud.'
        return { error: message }
    }
}

// --- GESTIÓN DE APROBACIONES (RIESGO) ---

export async function approvePayerAction(payerId: string, amount: number) {
    const denied = await denyUnlessPlatformAdmin()
    if (denied) return { error: denied.error }

    const supabase = createAdminClient()

    try {
        const { error } = await supabase
            .from('payers')
            .update({
                risk_status: 'aprobado',
                approved_quota: amount
            })
            .eq('id', payerId)

        if (error) throw new Error(error.message)
        await markPayerStudied(supabase, payerId)

        // Consultar los datos del pagador y del cliente creador para enviar la notificación
        try {
            const { data: payerData, error: fetchError } = await supabase
                .from('payers')
                .select(`
                    razon_social,
                    contact_name,
                    contact_email,
                    profiles:created_by (
                        company_name
                    )
                `)
                .eq('id', payerId)
                .single()

            if (fetchError) {
                console.error('[ADMIN] Error consultando pagador para correo:', fetchError)
            } else if (payerData && payerData.contact_email) {
                const clientName = (payerData.profiles as any)?.company_name || 'Avalia'
                const formattedQuota = new Intl.NumberFormat('es-CO', {
                    style: 'currency',
                    currency: 'COP',
                    maximumFractionDigits: 0
                }).format(amount)

                // Obtener el HTML string del correo de bienvenida
                const htmlContent = PayerWelcomeHtml({
                    contactName: payerData.contact_name || 'Contacto',
                    razonSocial: payerData.razon_social,
                    approvedQuota: formattedQuota,
                    clientName: clientName,
                })

                // Enviar correo de bienvenida al pagador (deudor)
                const emailResult = await sendEmail({
                    to: payerData.contact_email,
                    subject: '¡Bienvenido a Avalia! Tu cupo de crédito comercial ha sido aprobado',
                    html: htmlContent
                })

                if (!emailResult.success) {
                    console.error('[ADMIN] Error enviando correo de bienvenida:', emailResult.error)
                } else {
                    console.log('[ADMIN] Correo de bienvenida enviado con éxito a:', payerData.contact_email)
                }
            } else {
                console.warn('[ADMIN] No se pudo enviar correo de bienvenida. Datos faltantes o email vacío:', payerData)
            }
        } catch (emailErr) {
            console.error('[ADMIN] Excepción al procesar correo de bienvenida:', emailErr)
        }

        revalidatePath('/admin/approvals')
        revalidatePath(`/admin/approvals/${payerId}`)
        return { success: true }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Error inesperado al aprobar pagador.'
        return { error: 'Error aprobando pagador: ' + message }
    }
}

export async function rejectPayerAction(payerId: string, reason: string) {
    const denied = await denyUnlessPlatformAdmin()
    if (denied) return { error: denied.error }

    const supabase = createAdminClient()

    // Log the reason for audit purposes (even if not stored in DB yet)
    console.log(`Rejecting payer ${payerId} for reason: ${reason}`)

    try {
        // Podríamos guardar el motivo en una columna 'rejection_reason' si existiera
        const { error } = await supabase
            .from('payers')
            .update({
                risk_status: 'rechazado',
                approved_quota: 0,
                rejection_reason: reason
            })
            .eq('id', payerId)

        if (error) throw new Error(error.message)
        await markPayerStudied(supabase, payerId)

        revalidatePath('/admin/approvals')
        revalidatePath(`/admin/approvals/${payerId}`)
        return { success: true }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Error inesperado al rechazar pagador.'
        return { error: 'Error rechazando pagador: ' + message }
    }
}
