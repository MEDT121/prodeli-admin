// PRODELI Admin API — Edge Function v2
//
// Toutes les opérations d'administration passent par ici.
// La SERVICE ROLE KEY est auto-injectée par Supabase — jamais dans le client HTML.
//
// Sécurité : header x-admin-token requis sur toutes les requêtes.
//   supabase secrets set ADMIN_TOKEN=<random-256-bit-hex>
//
// Provisioning automatique d'école (create_school_auto / check_school_provisioning) :
// appelle la Management API Supabase (https://api.supabase.com) pour créer un
// projet Supabase dédié par école, y lance le schéma (school-setup-sql.ts),
// puis enregistre supabase_url/supabase_anon_key dans `schools`. Secrets requis
// (jamais dans le HTML) :
//   supabase secrets set SUPABASE_MANAGEMENT_TOKEN=<PAT — supabase.com/dashboard/account/tokens>
//   supabase secrets set SUPABASE_ORG_ID=<organisation PRODELI — supabase.com/dashboard/org/_/general>
//   supabase secrets set SCHOOL_PROJECT_REGION=<optionnel, défaut eu-west-3>
// La SUPABASE_MANAGEMENT_TOKEN et la service_role key de chaque projet école ne
// quittent jamais cette Edge Function (jamais renvoyées au client).
//
// Déploiement :
//   supabase functions deploy admin-api
//
// Actions POST :
//   schools  → list_schools | create_school | create_school_auto | check_school_provisioning
//              | update_school | toggle_school | delete_school | rotate_license
//   orders   → list_orders  | update_order  | add_order_note
//   anns     → list_anns    | save_ann      | delete_ann
//   misc     → stats        | get_school_data  (pour impression cartes)

import { createClient } from 'npm:@supabase/supabase-js@2';
import { SCHOOL_SETUP_SQL } from './school-setup-sql.ts';

const SUPABASE_URL     = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ADMIN_TOKEN      = Deno.env.get('ADMIN_TOKEN') || '';

const MGMT_TOKEN = Deno.env.get('SUPABASE_MANAGEMENT_TOKEN') || '';
const ORG_ID     = Deno.env.get('SUPABASE_ORG_ID') || '';
const REGION     = Deno.env.get('SCHOOL_PROJECT_REGION') || 'eu-west-3';
const MGMT_API   = 'https://api.supabase.com/v1';

async function mgmtFetch(path: string, init: RequestInit = {}) {
  const r = await fetch(`${MGMT_API}${path}`, {
    ...init,
    headers: {
      'Authorization': `Bearer ${MGMT_TOKEN}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { ok: r.ok, status: r.status, json, text };
}

function genProjectSlug(name: string, id: string): string {
  const base = (name || 'ecole').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  return `schoolsafe-${base || 'ecole'}-${id.slice(0, 8)}`;
}

function genDbPassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const ab = crypto.getRandomValues(new Uint8Array(32));
  let s = '';
  for (const b of ab) s += chars[b % chars.length];
  return s;
}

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

  // ─── PROVISIONING AUTOMATIQUE (Management API Supabase) ────────────
  // 1 école = 1 projet Supabase dédié. create_school_auto lance la création
  // du projet (asynchrone côté Supabase, plusieurs minutes) ; le client
  // (admin.html) doit ensuite appeler check_school_provisioning en polling
  // jusqu'à { done: true } — ça évite un timeout de l'Edge Function en
  // attendant que le projet soit prêt.
  if (action === 'create_school_auto') {
    if (!MGMT_TOKEN || !ORG_ID) {
      return err('SUPABASE_MANAGEMENT_TOKEN et/ou SUPABASE_ORG_ID non configurés côté Edge Function (supabase secrets set ...)', 500);
    }
    const name = (body.name as string || '').trim();
    if (!name) return err('name requis');

    const id = crypto.randomUUID();
    const license_key = genLicenseKey();
    const projectName = genProjectSlug(name, id);

    const created = await mgmtFetch('/projects', {
      method: 'POST',
      body: JSON.stringify({
        name: projectName,
        organization_id: ORG_ID,
        plan: body.infra_plan || 'free',
        region: body.region || REGION,
        db_pass: genDbPassword(),
      }),
    });
    if (!created.ok) {
      return err('Échec création du projet Supabase : ' + (created.json?.message || created.text), 502);
    }
    const ref = created.json?.id || created.json?.ref;
    if (!ref) return err('Réponse Management API inattendue (pas de ref de projet)', 502);

    const payload = {
      id,
      name,
      contact_name:    body.contact_name || null,
      contact_phone:   body.contact_phone || null,
      contact_email:   body.contact_email || null,
      supabase_url:       null,
      supabase_anon_key:  null,
      supabase_project_ref: ref,
      provisioning_status:  'creating',
      provisioning_error:   null,
      status:          body.status || 'active',
      plan:            body.plan || 'free',
      license_key,
      expiry_date:     body.expiry_date || null,
      notes:           body.notes || null,
      features:        body.features || { cards: true },
      created_at:      new Date().toISOString(),
    };
    const { data, error } = await sb.from('schools').insert(payload).select().single();
    if (error) return err(error.message, 500);
    return ok({ school: data, license_key, project_ref: ref, provisioning_status: 'creating' });
  }

  if (action === 'check_school_provisioning') {
    if (!MGMT_TOKEN) return err('SUPABASE_MANAGEMENT_TOKEN non configuré côté Edge Function', 500);
    const id = body.id as string;
    if (!id) return err('id requis');

    const { data: school, error: schoolErr } = await sb.from('schools').select('*').eq('id', id).single();
    if (schoolErr || !school) return err('École introuvable', 404);

    if (school.provisioning_status === 'ready') {
      return ok({ done: true, status: 'ready', school });
    }
    const ref = school.supabase_project_ref;
    if (!ref) return err('Aucun provisioning en cours pour cette école', 400);

    const proj = await mgmtFetch(`/projects/${ref}`);
    if (!proj.ok) {
      if (proj.status === 401 || proj.status === 403) {
        const msg = 'SUPABASE_MANAGEMENT_TOKEN invalide ou sans accès à ce projet (' + proj.status + ')';
        await sb.from('schools').update({ provisioning_status: 'error', provisioning_error: msg }).eq('id', id);
        return ok({ done: false, status: 'error', error: msg });
      }
      return ok({ done: false, status: 'creating', detail: 'projet en attente (Management API: ' + proj.status + ')' });
    }
    if (proj.json?.status !== 'ACTIVE_HEALTHY') {
      return ok({ done: false, status: 'creating', project_status: proj.json?.status });
    }

    // Projet prêt côté infra — lancer le schéma SQL une seule fois.
    const sqlRun = await mgmtFetch(`/projects/${ref}/database/query`, {
      method: 'POST',
      body: JSON.stringify({ query: SCHOOL_SETUP_SQL }),
    });
    if (!sqlRun.ok) {
      const msg = sqlRun.json?.message || sqlRun.text || 'erreur inconnue';
      await sb.from('schools').update({ provisioning_status: 'error', provisioning_error: msg }).eq('id', id);
      return ok({ done: false, status: 'error', error: msg });
    }

    const keys = await mgmtFetch(`/projects/${ref}/api-keys`);
    const anonKey = Array.isArray(keys.json)
      ? (keys.json.find((k: any) => k.name === 'anon' && k.type === 'legacy') || keys.json.find((k: any) => k.name === 'anon'))?.api_key
      : null;
    if (!keys.ok || !anonKey) {
      const msg = 'Schéma appliqué mais récupération de la clé anon impossible : ' + (keys.json?.message || keys.text);
      await sb.from('schools').update({ provisioning_status: 'error', provisioning_error: msg }).eq('id', id);
      return ok({ done: false, status: 'error', error: msg });
    }

    const supabase_url = `https://${ref}.supabase.co`;
    const { data: updated, error: updErr } = await sb.from('schools').update({
      supabase_url,
      supabase_anon_key: anonKey,
      provisioning_status: 'ready',
      provisioning_error: null,
    }).eq('id', id).select().single();
    if (updErr) return err(updErr.message, 500);

    return ok({ done: true, status: 'ready', school: updated });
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
