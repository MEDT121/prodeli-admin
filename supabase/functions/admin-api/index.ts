// PRODELI Admin API — Edge Function v2
//
// Toutes les opérations d'administration passent par ici.
// La SERVICE ROLE KEY est auto-injectée par Supabase — jamais dans le client HTML.
//
// Sécurité : header x-admin-token requis sur toutes les requêtes.
//   supabase secrets set ADMIN_TOKEN=<random-256-bit-hex>
//
// Déploiement :
//   supabase functions deploy admin-api
//
// Actions POST :
//   schools  → list_schools | create_school | update_school | toggle_school | delete_school | rotate_license
//   orders   → list_orders  | update_order  | add_order_note
//   anns     → list_anns    | save_ann      | delete_ann
//   misc     → stats        | get_school_data  (pour impression cartes)

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL     = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ADMIN_TOKEN      = Deno.env.get('ADMIN_TOKEN') || '';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-admin-token',
};

function ok(body: unknown)    { return new Response(JSON.stringify(body), { headers: { ...cors, 'Content-Type': 'application/json' } }); }
function err(msg: string, s = 400) { return new Response(JSON.stringify({ error: msg }), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } }); }

function genLicenseKey(): string {
  const ab = crypto.getRandomValues(new Uint8Array(9));
  const b32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of ab) s += b32[b % 32];
  return `LS-${s.slice(0,4)}-${s.slice(4,8)}-${s.slice(8)}`;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });

  const token = req.headers.get('x-admin-token') || '';
  if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) return err('Unauthorized', 401);

  const sb = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty */ }

  const action = body.action as string;

  // ─── STATS ────────────────────────────────────────────────────────
  if (action === 'stats') {
    const { data: sc } = await sb.from('schools').select('id, status');
    const { data: od } = await sb.from('card_orders').select('id, status');
    const schools = sc || [];
    const orders  = od || [];
    return ok({
      total:         schools.length,
      active:        schools.filter(s => s.status === 'active').length,
      suspended:     schools.filter(s => s.status === 'suspended').length,
      expired:       schools.filter(s => s.status === 'expired').length,
      pending_orders: orders.filter(o => o.status === 'pending').length,
    });
  }

  // ─── SCHOOLS ──────────────────────────────────────────────────────
  if (action === 'list_schools') {
    const { data, error } = await sb.from('schools').select('*').neq('status', 'deleted').order('created_at', { ascending: false });
    if (error) return err(error.message, 500);
    return ok({ schools: data || [] });
  }

  if (action === 'create_school') {
    const name    = (body.name as string || '').trim();
    if (!name) return err('name requis');
    const license_key = genLicenseKey();
    const payload = {
      id:              crypto.randomUUID(),
      name,
      contact_name:    body.contact_name || null,
      contact_phone:   body.contact_phone || null,
      contact_email:   body.contact_email || null,
      supabase_url:    body.supabase_url || null,
      supabase_anon_key: body.supabase_anon_key || null,
      status:          'active',
      plan:            body.plan || 'free',
      license_key,
      expiry_date:     body.expiry_date || null,
      notes:           body.notes || null,
      features:        body.features || { cards: true },
      created_at:      new Date().toISOString(),
    };
    const { data, error } = await sb.from('schools').insert(payload).select().single();
    if (error) return err(error.message, 500);
    return ok({ school: data, license_key });
  }

  if (action === 'update_school') {
    const id = body.id as string;
    if (!id) return err('id requis');
    const { error } = await sb.from('schools').update({
      name:              body.name,
      contact_name:      body.contact_name,
      contact_phone:     body.contact_phone,
      contact_email:     body.contact_email,
      supabase_url:      body.supabase_url,
      supabase_anon_key: body.supabase_anon_key,
      status:            body.status,
      plan:              body.plan,
      expiry_date:       body.expiry_date,
      notes:             body.notes,
      features:          body.features,
      license_key:       body.license_key,
    }).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  if (action === 'toggle_school') {
    const id = body.id as string;
    const status = body.status as string;
    if (!id || !status) return err('id + status requis');
    const { error } = await sb.from('schools').update({ status }).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  if (action === 'delete_school') {
    const id = body.id as string;
    if (!id) return err('id requis');
    const { error } = await sb.from('schools').update({ status: 'deleted', deleted_at: new Date().toISOString() }).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  if (action === 'rotate_license') {
    const id = body.id as string;
    if (!id) return err('id requis');
    const license_key = genLicenseKey();
    const { error } = await sb.from('schools').update({ license_key }).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ license_key });
  }

  // ─── CARD ORDERS ──────────────────────────────────────────────────
  if (action === 'list_orders') {
    const { data, error } = await sb.from('card_orders').select('*').order('ordered_at', { ascending: false });
    if (error) return err(error.message, 500);
    return ok({ orders: data || [] });
  }

  if (action === 'update_order') {
    const { id, status, delivered_at } = body as { id: string; status: string; delivered_at?: string };
    if (!id || !status) return err('id + status requis');
    const upd: Record<string, unknown> = { status };
    if (delivered_at) upd.delivered_at = delivered_at;
    const { error } = await sb.from('card_orders').update(upd).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  if (action === 'add_order_note') {
    const id = body.id as string;
    const notes = body.notes as string;
    if (!id) return err('id requis');
    const { error } = await sb.from('card_orders').update({ notes }).eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  // ─── ANNOUNCEMENTS ────────────────────────────────────────────────
  if (action === 'list_anns') {
    const { data, error } = await sb.from('school_announcements').select('*').order('date', { ascending: false });
    if (error) return err(error.message, 500);
    return ok({ announcements: data || [] });
  }

  if (action === 'save_ann') {
    const id = body.id as string;
    const payload = {
      license_key:  body.license_key,
      school_name:  body.school_name,
      title:        body.title,
      content:      body.content,
      date:         body.date,
      published:    body.published ?? true,
    };
    if (id) {
      const { error } = await sb.from('school_announcements').update(payload).eq('id', id);
      if (error) return err(error.message, 500);
    } else {
      const { error } = await sb.from('school_announcements').insert({ ...payload, id: crypto.randomUUID() });
      if (error) return err(error.message, 500);
    }
    return ok({ ok: true });
  }

  if (action === 'delete_ann') {
    const id = body.id as string;
    if (!id) return err('id requis');
    const { error } = await sb.from('school_announcements').delete().eq('id', id);
    if (error) return err(error.message, 500);
    return ok({ ok: true });
  }

  // ─── GET SCHOOL DATA (for card printing) ──────────────────────────
  // Reads students/classes/settings from the school's own Supabase using
  // its stored credentials. Proxy pattern — keeps school anon keys server-side.
  if (action === 'get_school_data') {
    const school_id = body.school_id as string;
    if (!school_id) return err('school_id requis');

    const { data: school } = await sb.from('schools').select('supabase_url, supabase_anon_key').eq('id', school_id).single();
    if (!school?.supabase_url || !school?.supabase_anon_key) {
      return err('Supabase URL/key non configurés pour cette école');
    }

    const schoolSB = createClient(school.supabase_url, school.supabase_anon_key);
    const [{ data: students }, { data: classes }, { data: settings }] = await Promise.all([
      schoolSB.from('students').select('id,name,mat,cid,pid,photo,dob,adresse,nom_papa,nom_maman').eq('blocked', false),
      schoolSB.from('classes').select('*'),
      schoolSB.from('settings').select('*').limit(1),
    ]);
    return ok({ students: students || [], classes: classes || [], settings: settings?.[0] || {} });
  }

  return err('action inconnue: ' + action);
});
