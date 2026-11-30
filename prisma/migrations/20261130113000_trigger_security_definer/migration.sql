-- Make role-integrity trigger functions SECURITY DEFINER with fixed search_path
-- so `SELECT ... FOR SHARE` on global system roles (`tenant_id IS NULL`) succeeds
-- when `app_user` inserts a `tenant_memberships` row, without granting `app_user`
-- write/lock RLS access on global system roles.

ALTER FUNCTION enforce_membership_role_tenant()
  SECURITY DEFINER
  SET search_path = public, pg_temp;

ALTER FUNCTION prevent_role_tenant_reassignment_violation()
  SECURITY DEFINER
  SET search_path = public, pg_temp;
