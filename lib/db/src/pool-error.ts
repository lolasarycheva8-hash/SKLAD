// Deliberately do not inspect the pg Error: it can include a client, connection
// parameters, credentials in messages, and custom serializers.
export function reportIdlePoolError(): void {
  try {
    console.error("Unexpected idle Postgres client error", {
      event: "postgres_idle_client_error",
    });
  } catch {
    // A failed log sink must not turn an idle-connection error into a crash.
  }
}
