-- Issue #1357: record WHERE a staged epic's `auto_resolve_escalations` came from — `explicit` (the
-- caller passed it) or `default` (NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT supplied it at admission) — so
-- the lowering seeds the plan's `autoResolveEscalationsSource` truthfully instead of reporting every
-- staged 0/1 as explicit. Additive + nullable: a pre-179 row reads NULL ⇒ treated as `explicit`.
ALTER TABLE admitted_epics ADD COLUMN auto_resolve_escalations_source TEXT;
