import { defineRpc, defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';
import { DEFAULT_TOOL_LIMIT } from '../../src/shared/storage.ts';

export const settings = defineSettings({
  id: 'collection',
  scope: 'host',
  version: 1,
  schema: z.object({
    selectedHosts: z.array(z.string().min(1)).default([]),
    readClosed: z.boolean().default(false),
    toolLimit: z.number().int().positive().default(DEFAULT_TOOL_LIMIT),
    showSidebarInRemote: z.boolean().default(false),
  }),
});
export type Preferences = z.output<typeof settings.schema>;


export const importProgress = defineRpc({
  name: 'history.progress',
  input: z.object({}),
  output: z.object({
    lastSync: z.array(z.object({ serverId: z.string(), at: z.string().nullable() })),
    sources: z.array(z.object({ serverId: z.string(), total: z.number(), completed: z.number(), ready: z.boolean() })),
    unknownFileCounts: z.array(z.object({ serverId: z.string(), workspaceId: z.string(), isDirty: z.boolean().nullable(),
      root: z.string(), branch: z.string().nullable(), ahead: z.number().nullable(), behind: z.number().nullable() })),
  }),
});

export const centerStatus = defineRpc({
  name: 'center.status',
  input: z.object({ action: z.enum(['retry', 'fresh']).optional() }),
  output: z.object({
    configPath: z.string(),
    running: z.boolean(),
    reason: z.string(),
    canStartFresh: z.boolean(),
    mode: z.enum(['local', 'remote']).optional(),
    remoteTransport: z.enum(['https', 'paseo-host']).optional(),
    remoteUrl: z.string().optional(),
    remoteHostLabel: z.string().nullable().optional(),
    remoteConnected: z.boolean().optional(),
    remoteServerId: z.string().nullable().optional(),
  }),
});

export const remoteCenterConfig = defineRpc({
  name: 'center.remote',
  input: z.object({
    action: z.enum(['get', 'save', 'test', 'clear', 'reveal_local_token', 'reveal_pairing', 'set_network']).default('get'),
    transport: z.enum(['https', 'paseo-host']).optional(),
    hostServerId: z.string().optional(),
    hostLabel: z.string().optional(),
    pluginId: z.string().optional(),
    pairingCode: z.string().optional(),
    url: z.string().optional(),
    token: z.string().optional(),
    certSha256: z.string().optional(),
    allowNetwork: z.boolean().optional(),
  }),
  output: z.object({
    mode: z.enum(['local', 'remote']),
    remoteTransport: z.enum(['https', 'paseo-host']).optional(),
    remoteUrl: z.string(),
    remoteHostLabel: z.string().nullable().optional(),
    remotePluginId: z.string().nullable().optional(),
    hasRemoteToken: z.boolean(),
    remoteTokenLast4: z.string().nullable(),
    remoteCertPinned: z.boolean().optional(),
    remoteConnected: z.boolean(),
    remoteServerId: z.string().nullable(),
    remoteError: z.string(),
    remoteCollectionMode: z.enum(['push', 'collected_by_primary', 'pending']).optional(),
    localListen: z.string().nullable(),
    localPort: z.number().nullable(),
    localTokenLast4: z.string().nullable(),
    localCertFingerprint: z.string().nullable().optional(),
    localToken: z.string().nullable().optional(),
    suggestedLocalUrl: z.string().nullable().optional(),
    pairingCode: z.string().nullable().optional(),
  }),
});

/** Internal Host Mode RPC invoked by Paseo-host Client Mode peers to verify readiness. */
export const remoteCenterPing = defineRpc({
  name: 'remote.ping',
  input: z.object({}),
  output: z.union([
    z.object({ ok: z.literal(true), serverId: z.string(), version: z.string() }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});

/** Internal Host Mode RPC invoked by Paseo-host Client Mode peers to negotiate direct-pull vs push. */
export const remoteCollectorEnroll = defineRpc({
  name: 'remote.collector.enroll',
  input: z.object({
    serverId: z.string().min(1).max(120),
    label: z.string().max(120).default(''),
  }),
  output: z.union([
    z.object({ mode: z.literal('collected_by_primary') }),
    z.object({
      mode: z.literal('push'),
      sourceId: z.string(),
      serverId: z.string(),
      machine: z.string(),
    }),
  ]),
});

/** Internal Host Mode RPC invoked by Paseo-host Client Mode peers to push collector ingest ops. */
export const remoteCollectorIngest = defineRpc({
  name: 'remote.collector.ingest',
  input: z.object({
    op: z.enum(['lease', 'release', 'snapshot', 'batch', 'checkpoint']),
    serverId: z.string().min(1).max(120),
    label: z.string().max(120).default(''),
    payload: z.unknown(),
  }),
  output: z.union([
    z.object({ ok: z.literal(true), result: z.unknown() }),
    z.object({
      ok: z.literal(false),
      status: z.number().int(),
      code: z.string(),
      message: z.string(),
      checkpoint: z.unknown().optional(),
    }),
  ]),
});

export const storageState = defineRpc({
  name: 'storage.usage',
  input: z.object({ previewLimit: z.number().int().positive().optional() }),
  output: z.object({ used: z.number(), limit: z.number(), oldest: z.string().nullable(), blocked: z.boolean(),
    preview: z.object({ used: z.number(), clearBytes: z.number(), oldest: z.string().nullable() }).optional() }).nullable(),
});

export const catalogOverview = defineRpc({
  name: 'settings.catalog-overview', input: z.object({}), output: z.boolean(),
});

export const contextSkills = defineRpc({
  name: 'settings.context-skills',
  input: z.object({ action: z.enum(['status', 'install']).default('status') }),
  output: z.object({
    available: z.boolean(),
    skills: z.array(z.object({
      name: z.string(),
      description: z.string(),
      sha256: z.string(),
    })),
    targets: z.array(z.object({
      id: z.string(),
      label: z.string(),
      dir: z.string(),
      installed: z.boolean(),
      upToDate: z.boolean(),
    })),
    allInstalled: z.boolean(),
    allUpToDate: z.boolean(),
  }),
});
