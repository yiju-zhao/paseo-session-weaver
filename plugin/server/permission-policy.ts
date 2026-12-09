export type PermissionActionLike = {
  id: string;
  label?: string;
  behavior: 'allow' | 'deny';
  variant?: string;
};

export type PermissionRequestLike = {
  id?: string;
  provider?: string;
  kind?: string;
  name?: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
  detail?: unknown;
  metadata?: Record<string, unknown>;
  mcp?: { server?: string; tool?: string };
  actions?: ReadonlyArray<PermissionActionLike>;
};

export type ResolvedPermissionTool =
  | { kind: 'mcp'; server: string; tool: string | null }
  | { kind: 'builtin'; name: string }
  | { kind: 'unknown' };

export type ProviderModeLike = {
  id: string;
  permissionTier?: string;
  isUnattended?: boolean;
};

const KNOWN_MCP_SERVERS = ['paseo', 'agent-pm'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function stripServerPrefix(name: string, server: string): string | null {
  for (const prefix of [`mcp__${server}__`, `mcp_${server}_`, `${server}.`, `${server}/`, `${server}_`]) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  if (!name.includes('.') && !name.includes('/') && !name.startsWith('mcp_')) {
    return name;
  }
  return null;
}

/**
 * Resolves a permission request's target tool into a structured MCP `{ server, tool }` identity or bare built-in name.
 * Prefers Paseo >= 0.20.3's normalized `req.mcp` field and falls back safely to provider-specific metadata and wrappers
 * (Codex `CodexMcpElicitation`, legacy Antigravity `call_mcp_tool`, OpenCode `paseo_*`, and `mcp__<server>__<tool>`).
 */
export function resolvePermissionTool(req: PermissionRequestLike): ResolvedPermissionTool {
  if (isRecord(req.mcp)) {
    const server = nonEmptyString(req.mcp.server);
    if (server) {
      return { kind: 'mcp', server, tool: nonEmptyString(req.mcp.tool) };
    }
  }

  const detail = isRecord(req.detail) ? req.detail : undefined;
  const meta = isRecord(req.metadata) ? req.metadata : undefined;
  const input = isRecord(req.input) ? req.input : undefined;
  const name = nonEmptyString(req.name);

  const declaredServer =
    (detail?.type === 'mcp' ? nonEmptyString(detail.server) : null)
    ?? nonEmptyString(meta?.serverName)
    ?? nonEmptyString(meta?.server)
    ?? nonEmptyString(meta?.mcpServer);

  const declaredTool =
    (detail?.type === 'mcp' ? nonEmptyString(detail.tool) : null)
    ?? nonEmptyString(meta?.tool)
    ?? nonEmptyString(meta?.toolName);

  if (name === 'CodexMcpElicitation') {
    const match = typeof req.description === 'string'
      ? req.description.match(/^Allow the ([A-Za-z0-9._-]+) MCP server to run tool "([a-z][a-z0-9_]*)"\??$/)
      : null;
    const descServer = match?.[1] ?? null;
    const descTool = match?.[2] ?? null;
    if (declaredServer && descServer && declaredServer !== descServer) {
      return { kind: 'unknown' };
    }
    const server = declaredServer ?? descServer;
    if (!server) return { kind: 'unknown' };
    return { kind: 'mcp', server, tool: declaredTool ?? descTool };
  }

  if (name === 'call_mcp_tool') {
    const inputServer =
      nonEmptyString(input?.server_name)
      ?? nonEmptyString(input?.serverName)
      ?? nonEmptyString(input?.server)
      ?? nonEmptyString(input?.mcpServer);
    const inputTool =
      nonEmptyString(input?.tool_name)
      ?? nonEmptyString(input?.toolName)
      ?? nonEmptyString(input?.tool)
      ?? nonEmptyString(input?.name);
    if (declaredServer && inputServer && declaredServer !== inputServer) {
      return { kind: 'unknown' };
    }
    const server = declaredServer ?? inputServer;
    if (!server) return { kind: 'unknown' };
    return { kind: 'mcp', server, tool: declaredTool ?? inputTool };
  }

  if (declaredServer) {
    const tool = declaredTool ?? (name ? stripServerPrefix(name, declaredServer) : null);
    return { kind: 'mcp', server: declaredServer, tool };
  }

  if (!name) return { kind: 'unknown' };

  const claudeMcp = name.match(/^mcp__([A-Za-z0-9._-]+)__([A-Za-z0-9._-]+)$/);
  if (claudeMcp) {
    return { kind: 'mcp', server: claudeMcp[1]!, tool: claudeMcp[2]! };
  }

  for (const server of KNOWN_MCP_SERVERS) {
    for (const prefix of [`mcp_${server}_`, `${server}.`, `${server}/`, `${server}_`]) {
      if (name.startsWith(prefix) && name.length > prefix.length) {
        return { kind: 'mcp', server, tool: name.slice(prefix.length) };
      }
    }
  }

  const dotted = name.match(/^([A-Za-z0-9._-]+)[./]([A-Za-z0-9._-]+)$/);
  if (dotted) {
    return { kind: 'mcp', server: dotted[1]!, tool: dotted[2]! };
  }

  if (name.startsWith('mcp_')) {
    return { kind: 'unknown' };
  }

  return { kind: 'builtin', name };
}

/** Extracts the tool arguments object from a permission request across direct and wrapped MCP shapes. */
export function extractPermissionInput(req: PermissionRequestLike): Record<string, unknown> | undefined {
  const input = isRecord(req.input) ? req.input : undefined;
  if (nonEmptyString(req.name) === 'call_mcp_tool' && input && isRecord(input.arguments)) {
    return input.arguments;
  }
  if (input) return input;
  const detail = isRecord(req.detail) ? req.detail : undefined;
  if (detail && isRecord(detail.input)) return detail.input;
  return undefined;
}

/**
 * Selects a single-use allow action when available so auto-approvals never accidentally grant persistent
 * session-wide or "always allow" permissions on ACP/OpenCode providers.
 */
export function pickAllowActionId(actions: ReadonlyArray<PermissionActionLike> | undefined): string | undefined {
  if (!actions || actions.length === 0) return undefined;
  const allows = actions.filter(a => a.behavior === 'allow');
  if (allows.length === 0) return undefined;
  const isPersistent = (a: PermissionActionLike) => /\b(always|session|forever|remember)\b/i.test(`${a.id} ${a.label ?? ''}`);
  return (
    allows.find(a => /\bonce\b/i.test(`${a.id} ${a.label ?? ''}`) && !isPersistent(a))?.id
    ?? allows.find(a => a.variant === 'primary' && !isPersistent(a))?.id
    ?? allows.find(a => !isPersistent(a))?.id
    ?? allows[0]!.id
  );
}

/** Selects the preferred deny action ID from a permission request's action list. */
export function pickDenyActionId(actions: ReadonlyArray<PermissionActionLike> | undefined): string | undefined {
  if (!actions || actions.length === 0) return undefined;
  const denies = actions.filter(a => a.behavior === 'deny');
  if (denies.length === 0) return undefined;
  return denies.find(a => /\bonce\b/i.test(`${a.id} ${a.label ?? ''}`))?.id ?? denies[0]!.id;
}

/**
 * Picks a safe, supervised mode for providers without bespoke configuration.
 * Never selects unattended (`isUnattended: true`) or dangerous (`permissionTier: 'dangerous'`) modes.
 */
export function pickSafeModeId(modes: ReadonlyArray<ProviderModeLike> | undefined): string | undefined {
  if (!modes || modes.length === 0) return undefined;
  const safe = modes.filter(mode => mode.isUnattended !== true && mode.permissionTier !== 'dangerous');
  return (
    safe.find(mode => mode.id === 'default')?.id
    ?? safe.find(mode => mode.permissionTier === 'safe')?.id
    ?? safe.find(mode => mode.permissionTier === 'planning')?.id
    ?? safe[0]?.id
  );
}

/** Checks whether a permission request targets one of the attached Paseo analysis tools and nothing else. */
export function isAllowedAnalysisTool(
  req: PermissionRequestLike,
  toolNames: ReadonlySet<string>,
): boolean {
  if (req.kind !== 'tool') return false;
  const resolved = resolvePermissionTool(req);
  if (resolved.kind === 'mcp') {
    return resolved.server === 'paseo' && resolved.tool !== null && toolNames.has(resolved.tool);
  }
  if (resolved.kind === 'builtin') {
    return toolNames.has(resolved.name);
  }
  return false;
}
