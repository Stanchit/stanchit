/**
 * Whether `push` and `device push` say where a server's variables point (`--targets`, or
 * `STANCHIT_TARGETS=on`): the scheme, host, port and database name of an address a config writes as a
 * variable's value, and never the user, password, path or query in it.
 *
 * Off unless asked for. Everything else those commands send names a variable and never says what it
 * holds, which is what an organization was told when it installed them, so the one exception is a
 * decision somebody makes.
 */
export function targetsOnByEnv(env: Record<string, string | undefined> = process.env): boolean {
  const value = env["STANCHIT_TARGETS"]?.trim().toLowerCase();
  return value === "on" || value === "1" || value === "true" || value === "yes";
}
