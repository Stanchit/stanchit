/**
 * Runtime validation for a lockfile we are reading back.
 *
 * schema/mcp.lock.schema.json is the published contract and the thing to read to understand the
 * format; this is the parser that guards against a hand-edited or truncated file. They are kept
 * honest by a test that validates freshly generated locks against the published JSON Schema.
 */
import { ADVISORY_FAIL_LEVELS, CAPABILITY_KINDS, isAdvisoryId, isIgnoreDate, redactArgs } from "@stanchit/core";
import { z } from "zod";
import type { JsonValue } from "./types";
import { LOCKFILE_VERSION, LOCKFILE_VERSION_WITH_PLUGIN_SERVERS, LOCKFILE_VERSION_WITH_PLUGINS, LOCKFILE_VERSION_WITH_SANDBOX } from "./types";

/**
 * JSON exactly as JSON.parse produced it, checked without being rebuilt.
 *
 * Zod builds a new object for a record and drops a key named `__proto__` doing it, so a schema
 * property of that name vanished when the lock was read back: the committed side never matched a
 * capture that kept it, or, before the engine kept it either, both sides lost it and a server
 * could rewrite it unseen. Validating in place returns the parsed value itself.
 */
function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 256) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((member) => isJsonValue(member, depth + 1));
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every((member) => isJsonValue(member, depth + 1));
}
const jsonObject = z.custom<Record<string, JsonValue>>(
  (value) => value !== null && typeof value === "object" && !Array.isArray(value) && isJsonValue(value),
  "expected a JSON object",
);
const digestString = z.string().regex(/^sha256:[0-9a-f]{64}$/, "expected a sha256 digest");

/**
 * A map whose keys somebody else chose, such as the files a server preloads or a plugin's files,
 * checked without being rebuilt, as `jsonObject` is. `z.record` drops a key named `__proto__`: a
 * preload of that name, once recorded, was gone from the lock read back and read as new on every
 * run, and a plugin file of that name left the plugin's stored digest unmatched, so the lock read
 * as edited by hand.
 */
function ownRecord(value: z.ZodType<string>, expected: string, key: z.ZodType<string> = z.string()) {
  return z.custom<Record<string, string>>().superRefine((input, context) => {
    const prototype = input !== null && typeof input === "object" && !Array.isArray(input) ? (Object.getPrototypeOf(input) as unknown) : undefined;
    if (prototype !== Object.prototype && prototype !== null) {
      context.addIssue({ code: "custom", message: expected });
      return;
    }
    // Each problem at its own key, as `z.record` reported it.
    for (const [name, member] of Object.entries(input)) {
      const named = key.safeParse(name);
      if (!named.success) context.addIssue({ code: "custom", path: [name], message: `Invalid key: ${named.error.issues[0]?.message ?? "not one this map takes"}` });
      const read = value.safeParse(member);
      if (!read.success) context.addIssue({ code: "custom", path: [name], message: read.error.issues[0]?.message ?? expected });
    }
  });
}

const icon = z.object({
  src: z.string(),
  mimeType: z.string().optional(),
  sizes: z.array(z.string()).optional(),
  theme: z.enum(["light", "dark"]).optional(),
});

const annotations = z.object({
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const behavior = z.object({
  readOnly: z.boolean(),
  destructive: z.boolean(),
  idempotent: z.boolean(),
  openWorld: z.boolean(),
});

const tool = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: jsonObject,
  outputSchema: jsonObject.optional(),
  annotations: annotations.optional(),
  behavior,
  headerParams: z.array(z.string()).optional(),
  icons: z.array(icon).optional(),
  execution: jsonObject.optional(),
  meta: jsonObject.optional(),
  digest: digestString,
});

const resource = z.object({
  uri: z.string(),
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  mimeType: z.string().optional(),
  annotations: jsonObject.optional(),
  icons: z.array(icon).optional(),
  meta: jsonObject.optional(),
  digest: digestString,
});

const resourceTemplate = resource.omit({ uri: true }).extend({ uriTemplate: z.string() });

const prompt = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  arguments: z
    .array(
      z.object({
        name: z.string(),
        title: z.string().optional(),
        description: z.string().optional(),
        required: z.boolean().optional(),
      }),
    )
    .optional(),
  icons: z.array(icon).optional(),
  meta: jsonObject.optional(),
  digest: digestString,
});

const transport = z.union([
  z.object({
    type: z.literal("stdio"),
    command: z.string(),
    args: z.array(z.string()).optional(),
    envKeys: z.array(z.string()).optional(),
    cwd: z.string().optional(),
  }),
  z.object({
    type: z.enum(["http", "sse"]),
    url: z.string(),
    headerKeys: z.array(z.string()).optional(),
  }),
]);

/*
 * Listed here or lost. `z.object` strips keys it was not told about, so a lock read back without
 * this would arrive with every artifact pin removed -- `check` would compare nothing against
 * nothing and report that the code behind every server was unchanged.
 */
const provenance = z.object({
  ecosystem: z.enum(["npm", "pypi", "oci", "file"]),
  name: z.string(),
  version: z.string().optional(),
  integrity: z.string().optional(),
  requested: z.string().optional(),
  files: z.record(z.string(), z.string()).optional(),
});

/*
 * Listed here or lost, like provenance: stripped on read, every server would arrive "not recorded"
 * and changes to how it starts would be compared against nothing.
 */
const launch = z.object({
  env: ownRecord(z.string(), "expected an object of variable values").optional(),
  envFile: z.string().optional(),
  config: ownRecord(digestString, "expected an object of sha256 digests").optional(),
  files: ownRecord(digestString, "expected an object of sha256 digests").optional(),
});

const server = z.object({
  kind: z.literal("mcp-server"),
  source: z.object({
    /*
     * Any name, not the list this version writes (LOCK_CLIENTS). A lock written by a later version
     * may name a client this one does not know, and refusing it would fail every `check` on a
     * project whose lock a newer CLI wrote; the name is read as `generic` (lockClient).
     */
    client: z.string(),
    file: z.string(),
    scope: z.enum(["project", "user", "local"]).optional(),
    // Listed here or lost: stripped on read, a plugin's server would be taken for one a config defines.
    plugin: z.string().startsWith("plugin:", "expected the key of the plugin that brings this server").optional(),
  }),
  transport,
  provenance: provenance.optional(),
  launch: launch.optional(),
  credential: z.object({ server: z.string(), profile: z.string() }).strict().optional(),
  coverage: z.object({ complete: z.literal(false), reasons: z.array(z.string()) }).optional(),
  // Listed here or lost: stripped on read, a server measured in a sandbox would be taken for one `check` starts.
  sandbox: z.object({ files: digestString }).strict().optional(),
  protocol: z.object({
    era: z.enum(["modern", "legacy"]),
    version: z.string(),
    supportedVersions: z.array(z.string()).optional(),
  }),
  serverInfo: z
    .object({
      name: z.string().optional(),
      title: z.string().optional(),
      version: z.string().optional(),
      description: z.string().optional(),
      websiteUrl: z.string().optional(),
      icons: z.array(icon).optional(),
    })
    .optional(),
  capabilities: jsonObject.optional(),
  instructions: z.string().optional(),
  tools: z.array(tool).optional(),
  resources: z.array(resource).optional(),
  resourceTemplates: z.array(resourceTemplate).optional(),
  prompts: z.array(prompt).optional(),
  digest: digestString,
});

/*
 * A plugin: the hashes of its files, and where they came from. Every field is listed, as for a
 * server, or it is stripped on read and compared as nothing.
 */
const marketplaceSource = z
  .object({
    source: z.enum(["github", "git", "url", "file", "directory", "settings"]),
    repo: z.string().optional(),
    url: z.string().optional(),
    ref: z.string().optional(),
    path: z.string().optional(),
    sparsePaths: z.array(z.string()).optional(),
    headerKeys: z.array(z.string()).optional(),
    builtIn: z.literal(true).optional(),
  })
  .strict();

const commit = z.string().regex(/^[0-9a-f]{40}$/, "expected a full commit id");

/*
 * A path inside a plugin, as the collector writes it: relative, `/`-separated, no `.` or `..`
 * segment. Refused otherwise, so a hand-edited lock cannot name a file outside the plugin for a
 * report to print as though it were in it.
 */
const pluginPath = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."), "expected a relative path inside the plugin");

const plugin = z
  .object({
    kind: z.literal("plugin"),
    source: z
      .object({
        client: z.string(),
        file: z.string(),
        scope: z.enum(["project", "user", "local"]).optional(),
        alsoIn: z.array(z.string()).optional(),
      })
      .strict(),
    marketplace: z.object({ source: marketplaceSource, commit: commit.optional() }).strict(),
    origin: z
      .object({
        type: z.enum(["relative", "github", "url", "git-subdir", "npm", "archive"]),
        repo: z.string().optional(),
        url: z.string().optional(),
        package: z.string().optional(),
        path: z.string().optional(),
        requested: z.string().optional(),
        commit: commit.optional(),
        version: z.string().optional(),
        integrity: z.string().optional(),
        sha256: digestString.optional(),
      })
      .strict(),
    version: z.string().optional(),
    files: ownRecord(digestString, "expected an object of relative paths inside the plugin and their sha256 digests", pluginPath),
    digest: digestString,
  })
  .strict();

/** A shell variable's name. A credential profile holds these, and only these. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/*
 * `ghp_` and 36 letters is a valid variable name too, so the shape alone would let a pasted
 * GitHub token sit in a committed lock. What the collector would leave out of an argument as a
 * credential (redactArgs: GitHub, AWS, Stripe and other known formats) is refused here.
 */
/*
 * And what no variable is called, between underscores: 24 or more hex digits with a number among
 * them (a Twilio or Datadog key, a Shopify token after its `shpat_`), or 32 or more base32
 * characters with at least three digits (a TOTP seed). `GITHUB_TOKEN_READ_ONLY_FOR_CI_JOBS` is
 * words. Only a pasting slip is guarded against here: whoever writes the lock can write any name.
 */
function secretShaped(name: string): boolean {
  return name.split("_").some(
    (part) =>
      (part.length >= 24 && /^[0-9a-f]+$/i.test(part) && /[0-9]/.test(part)) ||
      (part.length >= 32 && /^[A-Z2-7]+$/.test(part) && (part.match(/[2-7]/g) ?? []).length >= 3),
  );
}

const variableName = (what: string) =>
  z
    .string()
    .regex(VARIABLE_NAME, what)
    .refine((name) => redactArgs([name])[0] === name && !secretShaped(name), "this looks like a credential's value; write the name of the variable that holds it");

/**
 * One plugin's install-time settings: `{ SETTING: VARIABLE }`, names only. Exported for `push`, which
 * takes them from the control plane rather than the lock and holds them to the same rules.
 */
export const pluginSettingsSchema = z
  .record(
    z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/, "a setting is named as its plugin's userConfig names it: letters, digits, '_', '.' or '-'"),
    variableName("the name of an environment variable, never its value"),
  )
  .refine((mapping) => Object.keys(mapping).length > 0, "a plugin's entry maps at least one setting");

export const lockfileSchema = z.object({
  /*
   * An unknown version is refused rather than read optimistically: a format we do not understand
   * is exactly the case where guessing produces a confident wrong answer about what changed.
   */
  lockfileVersion: z.union([
    z.literal(LOCKFILE_VERSION),
    z.literal(LOCKFILE_VERSION_WITH_PLUGINS),
    z.literal(LOCKFILE_VERSION_WITH_PLUGIN_SERVERS),
    z.literal(LOCKFILE_VERSION_WITH_SANDBOX),
  ]),
  generatedBy: z.string().optional(),
  policy: z
    .object({
      ignoreMetaPrefixes: z.array(z.string()).optional(),
      allowUnreachable: z.boolean().optional(),
      allowPartial: z.boolean().optional(),
      /*
       * Validated against the real list rather than accepted as free strings: a policy with
       * `process_exec` in it would otherwise parse, forbid nothing, and read in the diff of
       * whoever added it as though the rule were in force.
       */
      deniedCapabilities: z.array(z.enum(CAPABILITY_KINDS)).optional(),
      /*
       * Names only, checked here rather than trusted: a token pasted in as a value would otherwise
       * parse and sit in a committed file. A profile's name becomes half a subject key.
       */
      credentials: z
        .record(
          z.string(),
          z.record(
            z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/, "a profile is named with letters, digits, '.', '_' or '-'"),
            z
              .record(variableName("a variable name"), variableName("the name of an environment variable, never its value"))
              .refine((mapping) => Object.keys(mapping).length > 0, "a profile maps at least one variable"),
          ),
        )
        .optional(),
      /*
       * Names only, like `credentials`: which environment variable fills each `${user_config.KEY}`
       * in a plugin's server definitions. A value pasted in by mistake is refused, not committed.
       */
      pluginUserConfig: z.record(z.string().startsWith("plugin:", "a plugin is named by its key in mcp.lock, such as plugin:formatter@acme-tools"), pluginSettingsSchema).optional(),
      /*
       * Strict, unlike the policy around it. A `failOn` that is not a rating, or a misspelt key,
       * would otherwise parse, do nothing, and read in the diff of whoever added it as though it
       * were in force; and an ignore without its reason would let an advisory pass with nothing in
       * the lock saying why. A reason is checked, never trimmed: the lock is written back as read.
       */
      advisories: z
        .object({
          lookup: z.boolean().optional(),
          failOn: z.enum(ADVISORY_FAIL_LEVELS).optional(),
          ignore: z
            .array(
              z
                .object({
                  id: z.string().refine(isAdvisoryId, "an advisory is named by its id, such as GHSA-xxxx-xxxx-xxxx, PYSEC-2025-1 or CVE-2025-12345"),
                  reason: z
                    .string()
                    .max(500)
                    .refine((reason) => reason.trim().length > 0, "an ignored advisory needs a reason: say why it is accepted"),
                  expires: z.string().refine(isIgnoreDate, "a date, written YYYY-MM-DD").optional(),
                })
                .strict(),
            )
            .optional(),
        })
        .strict()
        .optional(),
    })
    .optional(),
  /*
   * One map for everything pinned, each entry saying what it is. A kind added here is a new member
   * of the union, and every switch over the result stops compiling until it handles it.
   */
  subjects: z.record(z.string(), z.discriminatedUnion("kind", [server, plugin])),
  // Listed here or lost, like provenance: an acknowledgement stripped on read is one `check` ignores.
  unaudited: z
    .record(
      z.string(),
      z.object({
        transport: transport.optional(),
        plugin: z.object({ marketplace: marketplaceSource, origin: jsonObject.optional() }).strict().optional(),
      }),
    )
    .optional(),
});
