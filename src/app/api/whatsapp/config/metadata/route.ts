import { NextResponse } from 'next/server'
import {
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import type { WhatsAppConfigMetadata } from '@/types'

export async function GET() {
  try {
    const { accountId } = await getCurrentAccount()

    const { data, error } = await supabaseAdmin()
      .from('whatsapp_config')
      .select(`
        id,
        user_id,
        account_id,
        phone_number_id,
        waba_id,
        status,
        connected_at,
        registered_at,
        subscribed_apps_at,
        last_registration_error,
        mirror_inbound_media,
        created_at,
        updated_at,
        verify_token
      `)
      .eq('account_id', accountId)
      .maybeSingle()

    if (error) {
      console.error('[whatsapp/metadata]', error)
      return NextResponse.json(
        { error: 'Failed to load WhatsApp configuration' },
        { status: 500 }
      )
    }

    if (!data) {
      return NextResponse.json(
        { config: null },
        { headers: { 'Cache-Control': 'no-store' } }
      )
    }

    // Keep the response safe even if a future query broadens its projection:
    // neither the Meta access token nor the webhook verification token may
    // cross this endpoint's boundary.
    const { verify_token, ...selectedConfig } = data
    const safeConfig = Object.fromEntries(
      Object.entries(selectedConfig).filter(([key]) => key !== 'access_token'),
    ) as typeof selectedConfig
    const config: WhatsAppConfigMetadata = {
      ...safeConfig,
      has_verify_token: Boolean(verify_token),
    }

    return NextResponse.json(
      {
        config,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    )
  } catch (error) {
    return toErrorResponse(error)
  }
}
