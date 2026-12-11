const SAFE_SEGMENT = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const MAX_PATHS = 20;

/**
 * A rejected integration config. The message is fixed and `paths` names fields only: a value, a
 * record key or a Zod message (which can quote the input) never gets in, because a config holds
 * secrets such as a bot token.
 */
export class IntegrationConfigError extends Error {
  readonly code = "config_invalid" as const;
  readonly integrationId: string;
  readonly paths: readonly string[];

  constructor(integrationId: string, paths: readonly string[]) {
    super("The integration config is not valid.");
    Object.defineProperty(this, "name", { value: new.target.name, enumerable: false });
    this.integrationId = integrationId;
    this.paths = paths;
  }
}

/** Schema field names only. Anything else (a free-form key, an index) collapses to `*`. */
export function safeIssuePaths(
  issues: readonly { readonly path: readonly PropertyKey[] }[],
): string[] {
  const paths = new Set<string>();
  for (const issue of issues.slice(0, MAX_PATHS)) {
    const segments = issue.path.map((segment) =>
      typeof segment === "string" && SAFE_SEGMENT.test(segment) ? segment : "*",
    );
    paths.add(segments.length === 0 ? "(root)" : segments.join("."));
  }
  return [...paths];
}
