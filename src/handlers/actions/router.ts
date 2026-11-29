// Manifest v0 handler: returns ok until the action router is implemented.
export async function actionRouter(): Promise<{ ok: true }> {
  return { ok: true };
}
