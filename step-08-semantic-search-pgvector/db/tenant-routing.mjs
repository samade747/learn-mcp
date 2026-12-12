// Shared by db/embed.mjs and evals/run-retrieval.mjs: which database a
// company's own queries reach (the tenant router, src/tenant.ts). No row
// in `tenants` means shared, matching resolveTenant()'s own default.
// <urlPrefix>_<NAME> follows db/migrate-all.mjs's naming convention:
// strip "HYPERDRIVE" from the binding, uppercase the rest. `urlPrefix` is
// "DATABASE_URL" for the production branches (db/embed.mjs) or
// "TEST_DATABASE_URL" for the dev branches (evals/run-retrieval.mjs in
// test-embedder mode) — same routing decision, different env var family.
export async function connectionStringFor(sharedClient, orgId, urlPrefix = "DATABASE_URL") {
  await sharedClient.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
  const { rows } = await sharedClient.query(`SELECT database_binding FROM tenants WHERE org_id = $1`, [orgId]);
  const binding = rows[0]?.database_binding ?? "HYPERDRIVE";
  const envVar = binding === "HYPERDRIVE" ? urlPrefix : `${urlPrefix}_${binding.replace(/^HYPERDRIVE_/, "")}`;
  const url = process.env[envVar];
  if (!url) {
    throw new Error(`${orgId} routes to ${binding}, but ${envVar} is not set`);
  }
  return url;
}
