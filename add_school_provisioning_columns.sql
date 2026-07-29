-- ══════════════════════════════════════════════════════════════════
--  PRODELI Admin — colonnes de suivi du provisioning automatique
--  À exécuter sur le projet CENTRAL (owkgfrxduwodvkqustmg) — celui qui
--  contient la table `schools` utilisée par admin.html / admin-api.
--
--  Nécessaire pour les actions create_school_auto / check_school_provisioning
--  de supabase/functions/admin-api/index.ts : ces colonnes trackent la
--  création asynchrone (Management API) du projet Supabase dédié de
--  chaque école, avant que supabase_url/supabase_anon_key ne soient
--  renseignés automatiquement une fois le schéma appliqué.
-- ══════════════════════════════════════════════════════════════════

ALTER TABLE schools ADD COLUMN IF NOT EXISTS supabase_project_ref TEXT;
ALTER TABLE schools ADD COLUMN IF NOT EXISTS provisioning_status  TEXT;
ALTER TABLE schools ADD COLUMN IF NOT EXISTS provisioning_error   TEXT;

CREATE INDEX IF NOT EXISTS idx_schools_project_ref ON schools(supabase_project_ref);
