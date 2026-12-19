// pg-cloudflare (the driver's Workers-runtime socket shim) sometimes fires a
// stray "This socket has been closed" rejection a tick after a connection we
// already awaited client.end() on — every withDb/forTenant call in src/db.ts
// closes its own connection in a finally block, so this is pg-cloudflare's
// own internal cleanup racing itself, not a connection we forgot to close.
// Vitest treats it as a fatal "Unhandled Error" that fails `npm test`'s exit
// code even though every test passed, so this listener recognizes exactly
// that one benign rejection and stops it from propagating. Anything else
// still fails the run.
addEventListener("unhandledrejection", (event) => {
  const reason = (event as PromiseRejectionEvent).reason;
  if (reason instanceof TypeError && reason.message === "This socket has been closed") {
    event.preventDefault();
  }
});
