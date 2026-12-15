-- Security-definer exact-token-hash lookup for pre-auth invitation inspection and acceptance.
-- Allows app_user to resolve ONLY (id, tenant_id) for an exact SHA-256 token_hash match
-- without relaxing FORCE ROW LEVEL SECURITY on tenant_invitations.
CREATE OR REPLACE FUNCTION lookup_tenant_invitation_by_token_hash(p_token_hash TEXT)
RETURNS TABLE(id UUID, tenant_id UUID)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT ti.id, ti.tenant_id
  FROM public.tenant_invitations ti
  WHERE ti.token_hash = p_token_hash
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION lookup_tenant_invitation_by_token_hash(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lookup_tenant_invitation_by_token_hash(TEXT) TO app_user;
