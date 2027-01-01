export * from "./changes";
/**
 * The drift engine, and the model it operates on.
 *
 * This is deliberately a package rather than part of the CLI: the collector computes a diff so a
 * developer sees it locally, and the control plane computes the same diff again from the surface
 * it was sent, because a verdict decided on the machine being audited is a verdict a pull request
 * can edit. Both have to reach the same answer, which means one engine, not two.
 */
export * from "./lock/types";
export { canonicalize, digest, exceedsMaxDepth, MAX_DEPTH, stableKey, toJson } from "./lock/canonical";
export { pluginDigest, reseal } from "./lock/reseal";
export { CODEX_MANIFEST_FILES, CODEX_MARKETPLACE_FILES, MANIFEST_FILES, MARKETPLACE_ENTRY_FILE, MARKETPLACE_FILES, PLUGIN_CODE_EXTENSIONS, PLUGIN_CODE_NAMES, PLUGIN_CODE_PATHS, PLUGIN_CONTEXT_PATHS, pluginFileRole } from "./plugins/paths";
export type { PluginFileRole } from "./plugins/paths";
export { describeMarketplace, describeOrigin, originWhere } from "./diff/plugins";
export { byName, lockIcons, lockPrompt, lockResource, lockResourceTemplate, lockTool } from "./lock/members";
export type { IconInput, PromptInput, ResourceInput, ResourceTemplateInput, ToolInput } from "./lock/members";
export { checkTools, describeToolCheck, hasToolDrift, lockedServer } from "./runtime/tools";
export type { ToolCheck, ToolCheckOptions, ToolListing } from "./runtime/tools";
export { approvingEntries, checkInstructions, checkListing, LISTS, pinnedKeys } from "./runtime/listing";
export type { InstructionsCheck, ListingCheck, ListingVerdict, ListName } from "./runtime/listing";
export {
  extractHeaderParams,
  isEscalation,
  normalizeSchema,
  redactTransport,
  resolveBehavior,
  sanitizeUrl,
  stripIgnoredMeta,
} from "./lock/normalize";
export { countRedacted, isCredentialName, REDACTED, redactArgs, redactCommand, redactCwd, redactIssuerFormats, redactPath } from "./lock/credentials";
export { serverIdentity, stripVersion } from "./lock/identity";
export type { ServerIdentity } from "./lock/identity";
export { diffLockfiles } from "./diff/index";
export { classifySchemaChange } from "./diff/schema";
export { CHANGE_KINDS, SEVERITY, SEVERITY_RANK, isPluginChange, sortChanges, serversThatShippedNothing, type Change, type ChangeKind, type Severity } from "./diff/types";
export { CAPABILITY_KINDS, CAPABILITY_SEVERITIES, surfaceCapabilities, toolCapabilities } from "./risk/capability";
export type { Capability, CapabilityKind, CapabilitySeverity } from "./risk/capability";
export { INVISIBLE_CHARACTERS, STEERING_KINDS, steeringSignals } from "./risk/steering";
export type { SteeringKind, SteeringSignal } from "./risk/steering";
export { capabilityViolations } from "./risk/policy";
export {
  ADVISORY_FAIL_LEVELS,
  ADVISORY_SEVERITIES,
  advisoryUrl,
  compareVersions,
  cvss3BaseScore,
  fixedAfter,
  isAdvisoryId,
  isIgnoreDate,
  judgeAdvisories,
  MAX_SUMMARY,
  meetsFailLevel,
  mergeAdvisories,
  OSV_API,
  OSV_SITE,
  osvQuery,
  osvSeverity,
  readOsvRecord,
  severityRank,
} from "./risk/advisories";
export type { Advisory, AdvisoryFailLevel, AdvisoryIgnore, AdvisoryPolicy, AdvisorySeverity, JudgedAdvisory, PinnedRelease } from "./risk/advisories";
export type { CapabilityViolation } from "./risk/policy";
export { newSteering } from "./risk/arrival";
export type { ServerSteering } from "./risk/arrival";
export { surfaceText } from "./risk/surface-text";
export type { SurfaceText } from "./risk/surface-text";
export { servedUndeclared } from "./risk/undeclared";
export type { UndeclaredList } from "./risk/undeclared";
export { distinctEntries, entriesFor, marketplaceEntry, matchKey, pluginFormat, pluginId, pluginServerName, POLICY_CLIENTS, policyInput, policyInputFromLock } from "./policy/model";
export type {
  MarketplaceEntry,
  PluginFormat,
  PluginPolicyEntry,
  PluginPolicySource,
  PluginPolicySources,
  PolicyClient,
  PolicyEntry,
  PolicyFloat,
  PolicyInput,
  PolicyNote,
  PolicySource,
  PolicySubjectKind,
} from "./policy/model";
export { claudeCodeHooks, CODEX_REFUSE_UNLISTED, CODEX_REFUSE_UNLISTED_PLUGIN, compareCodexRequirements, comparePolicy, DEFAULT_HOOK_COMMAND, DEFAULT_HOOK_TIMEOUT, generatePolicies, hasDrift, HOOK_MATCHER, policyDigest } from "./policy/formats";
export { enforcedAsPlain, PLUGIN_SERVER_UNWRAPPABLE, wrappedCommand, wrapperProblem, wrapPolicyInput } from "./policy/wrap";
export type { Wrapper } from "./policy/wrap";
export type { ClaudeCodeHook, GenerateOptions, PolicyDrift, PolicyFile, PolicyOutput } from "./policy/formats";
export { BOM_SPEC_VERSION, bomInputFromLock, cyclonedx, hashesOf, purlOf } from "./bom/cyclonedx";
export type { BomDecision, BomEntry, BomInput, BomOptions, BomUnaudited } from "./bom/cyclonedx";
