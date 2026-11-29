// Manifest v0 handler: returns ok until its feature is implemented.
export async function backfillConsumer(): Promise<{ ok: true }> {
  return { ok: true };
}
