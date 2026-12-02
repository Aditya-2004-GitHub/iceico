-- ============================================================================
-- Phase 7 Audit Hardening: Enforce strict append-only consent_records
-- ============================================================================

REVOKE DELETE ON TABLE "consent_records" FROM app_user;
