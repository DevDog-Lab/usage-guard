import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DEFAULT_ORCA_BIN } from '../usage/runners.ts';
import {
  OrchestrationMutationError,
  type OrchestrationCliBridge,
  type OrchestrationStartReceipt,
  type OrchestrationStopReceipt,
  type OrchestrationWorkerSnapshot,
} from './orchestration.ts';

const execFileAsync = promisify(execFile);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function extractProjectFallbackFromWorktreeId(worktreeId: string | null): {
  readonly projectName: string | null;
  readonly workspaceName: string | null;
} {
  if (!worktreeId) return { projectName: null, workspaceName: null };
  const idx = worktreeId.indexOf('::');
  const fsPath = idx >= 0 ? worktreeId.slice(idx + 2) : worktreeId;
  const parts = fsPath.split('/').filter(Boolean);
  if (parts.length === 0) return { projectName: null, workspaceName: null };
  const wtIdx = parts.lastIndexOf('worktree');
  if (wtIdx >= 0 && wtIdx + 2 < parts.length) {
    return {
      projectName: parts[wtIdx + 1] ?? null,
      workspaceName: parts[parts.length - 1] ?? null,
    };
  }
  return {
    projectName: parts[parts.length - 1] ?? null,
    workspaceName: null,
  };
}

export interface AgentSessionMetadata {
  readonly orcaSessionId: string;
  readonly kind: string | null;
  readonly repo: string | null;
  readonly workspace: string | null;
  readonly title: string | null;
  readonly worktreeId: string | null;
  readonly agent: string | null;
  readonly state: string | null;
  readonly lastAssistantMessage: string | null;
  readonly updatedAt: number | null;
}

export interface AgentLaunchParams {
  readonly agent: string;
  readonly worktreeId: string;
  readonly surface?: 'chat' | 'terminal' | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly prompt?: string | null;
  readonly retryLaunchOperationId?: string | null;
  readonly focus?: boolean;
}

export interface AgentModelDescriptor {
  readonly id: string;
  readonly resolvedModel: string | null;
  readonly label: string;
  readonly isDefault: boolean;
  readonly efforts: readonly string[];
  readonly effortsKnown: boolean;
}

export interface AgentSessionShowInfo {
  readonly orcaSessionId: string;
  readonly agent: string | null;
  readonly state: string | null;
  readonly worktreeId: string | null;
  readonly repo: string | null;
  readonly workspace: string | null;
  readonly title: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly provider?: string | null;
  readonly accountFingerprint?: string | null;
  readonly effortSource?: 'runtime' | 'receipt_admitted' | 'none';
}

export interface AgentLaunchReceipt {
  readonly kind: string | null;
  readonly orcaSessionId: string | null;
  readonly terminalHandle: string | null;
  readonly operationId: string | null;
  readonly detail: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly effortSource?: 'runtime' | 'receipt_admitted' | 'none';
  readonly worktreeId?: string | null;
  readonly agent?: string | null;
  readonly provider?: string | null;
  readonly accountFingerprint?: string | null;
}

export interface WorkerReleaseReceipt {
  readonly dispatchId: string;
  readonly state: string;
  readonly processAction: string | null;
}

export interface RunCreateReceipt {
  readonly runId: string;
  readonly objective: string | null;
  readonly status: string | null;
}

export interface OrchestrationTaskRecord {
  readonly id: string;
  readonly status: string;
  readonly title: string | null;
  readonly dependsOn: readonly string[];
}

export interface OrchestrationGateRecord {
  readonly id: string;
  readonly taskId: string | null;
  readonly status: string;
  readonly title: string | null;
}

/**
 * Extracts unique Native Chat coordinator `orcaSessionId` candidates from `orca orchestration inbox`
 * messages addressed to a worker dispatch (`from: "orca_session_id:<uuid>"`), newest first.
 */
export function extractCoordinatorSessionIdsFromInbox(payload: unknown): readonly string[] {
  if (!isRecord(payload)) return [];
  const result = isRecord(payload['result']) ? payload['result'] : payload;
  const messages = Array.isArray(result['messages']) ? result['messages'] : [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const msg of messages) {
    if (!isRecord(msg)) continue;
    const from = asStringOrNull(msg['from']);
    if (from && from.startsWith('orca_session_id:')) {
      const id = from.slice('orca_session_id:'.length).trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

export function extractCoordinatorSessionIdFromInbox(payload: unknown): string | null {
  return extractCoordinatorSessionIdsFromInbox(payload)[0] ?? null;
}

/**
 * Parses `orca agent models --environment local --agent <agent> --json` without fabricating models.
 * Preserves the distinction between `efforts: []` + `effortsKnown: true` (model has no configurable
 * efforts) and `effortsKnown: false` (backend did not report effort support).
 */
export function parseAgentModelsResponse(
  raw: unknown,
  agent: string,
): readonly AgentModelDescriptor[] {
  if (!isRecord(raw)) return [];
  const result = isRecord(raw['result']) ? raw['result'] : raw;
  const reportedAgent = asStringOrNull(result['agent']);
  const requestedAgent = agent.trim();
  if (
    reportedAgent &&
    requestedAgent &&
    reportedAgent.toLowerCase() !== requestedAgent.toLowerCase()
  ) {
    return [];
  }
  const rawModels = Array.isArray(result['models']) ? result['models'] : [];
  const models: AgentModelDescriptor[] = [];

  for (const item of rawModels) {
    if (!isRecord(item)) continue;
    const id = asStringOrNull(item['id']);
    if (!id) continue;

    const rawEfforts = Array.isArray(item['efforts']) ? item['efforts'] : null;
    const efforts: string[] = [];
    if (rawEfforts) {
      for (const entry of rawEfforts) {
        if (typeof entry === 'string' && entry.trim()) {
          efforts.push(entry.trim());
        } else if (isRecord(entry)) {
          const value = asStringOrNull(entry['value']);
          if (value) efforts.push(value);
        }
      }
    }

    const effortsKnown =
      typeof item['effortsKnown'] === 'boolean'
        ? item['effortsKnown']
        : rawEfforts !== null;

    models.push({
      id,
      resolvedModel: asStringOrNull(item['resolvedModel']),
      label: asStringOrNull(item['label']) ?? id,
      isDefault: item['isDefault'] === true,
      efforts,
      effortsKnown,
    });
  }

  return models;
}

/**
 * Parses `orca agent list --environment local --json` into a map keyed by `orcaSessionId`.
 */
export function parseAgentSessionMetadata(payload: unknown): ReadonlyMap<string, AgentSessionMetadata> {
  const map = new Map<string, AgentSessionMetadata>();
  if (!isRecord(payload)) return map;
  const result = isRecord(payload['result']) ? payload['result'] : payload;
  const rawSessions = Array.isArray(result['sessions'])
    ? result['sessions']
    : Array.isArray(result['agents'])
      ? result['agents']
      : [];
  for (const item of rawSessions) {
    if (!isRecord(item)) continue;
    const id = asStringOrNull(item['orcaSessionId']);
    if (!id) continue;
    map.set(id, {
      orcaSessionId: id,
      kind: asStringOrNull(item['kind']),
      repo: asStringOrNull(item['repo']),
      workspace: asStringOrNull(item['workspace']),
      title: asStringOrNull(item['title']),
      worktreeId: asStringOrNull(item['worktreeId']),
      agent: asStringOrNull(item['agent']),
      state: asStringOrNull(item['state']),
      lastAssistantMessage: asStringOrNull(item['lastAssistantMessage']),
      updatedAt:
        typeof item['updatedAt'] === 'number' && Number.isFinite(item['updatedAt'])
          ? item['updatedAt']
          : null,
    });
  }
  return map;
}

/**
 * Parses one page of `orca orchestration worker-list --environment local --json --full`.
 */
export function parseOrchestrationWorkerListPage(payload: unknown): {
  readonly workers: readonly OrchestrationWorkerSnapshot[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
} {
  if (!isRecord(payload)) {
    return { workers: [], hasMore: false, nextCursor: null };
  }
  const result = isRecord(payload['result']) ? payload['result'] : payload;
  const rawWorkers = Array.isArray(result['workers']) ? result['workers'] : [];
  const workers: OrchestrationWorkerSnapshot[] = [];

  for (const item of rawWorkers) {
    if (!isRecord(item) || typeof item['dispatchId'] !== 'string') continue;
    const dispatchId = item['dispatchId'];
    const projection = isRecord(item['projection']) ? item['projection'] : {};
    const resource = isRecord(item['resource']) ? item['resource'] : {};
    const provider = isRecord(projection['provider']) ? projection['provider'] : {};
    const stage = isRecord(projection['stage']) ? projection['stage'] : {};
    const liveness = isRecord(projection['liveness']) ? projection['liveness'] : {};
    const host = isRecord(projection['host']) ? projection['host'] : {};
    const workspace = isRecord(projection['workspace']) ? projection['workspace'] : {};
    const parent = isRecord(projection['parent']) ? projection['parent'] : {};

    const worktreeId = asStringOrNull(workspace['id']) ?? asStringOrNull(resource['worktreeId']);
    const terminalHandle =
      asStringOrNull(item['agentTerminalHandle']) ?? asStringOrNull(resource['terminalHandle']);
    const rawIncarnation = asStringOrNull(resource['endpointIncarnation']);
    const sessionId =
      rawIncarnation && rawIncarnation.startsWith('structured:')
        ? rawIncarnation.slice('structured:'.length)
        : null;
    const fallback = extractProjectFallbackFromWorktreeId(worktreeId);

    workers.push({
      dispatchId,
      runId: asStringOrNull(item['runId']) ?? asStringOrNull(projection['runId']) ?? '',
      taskId: asStringOrNull(item['taskId']),
      parentDispatchId: asStringOrNull(parent['dispatchId']),
      worktreeId,
      terminalHandle,
      sessionId,
      projectName: fallback.projectName,
      workspaceName: fallback.workspaceName,
      threadTitle: null,
      agent: asStringOrNull(provider['id']),
      model: asStringOrNull(provider['model']),
      activity: asStringOrNull(stage['activity']),
      outcome: asStringOrNull(projection['outcome']),
      liveness: asStringOrNull(liveness['verdict']),
      hostKind: asStringOrNull(host['kind']),
      role: asStringOrNull(projection['role']),
      owned:
        resource['ownershipState'] === 'owned' && resource['ownerDispatchId'] === dispatchId,
    });
  }

  const page = isRecord(result['page']) ? result['page'] : {};
  return {
    workers,
    hasMore: page['hasMore'] === true,
    nextCursor: asStringOrNull(page['nextCursor']),
  };
}

/**
 * Live CLI bridge for official `orca orchestration` commands using `execFile` (zero shell).
 */
export class OrcaOrchestrationCliBridge implements OrchestrationCliBridge {
  private readonly orcaBin: string;
  private readonly timeoutMs: number;

  constructor(options?: { readonly orcaBin?: string; readonly timeoutMs?: number }) {
    this.orcaBin = options?.orcaBin ?? DEFAULT_ORCA_BIN;
    this.timeoutMs = options?.timeoutMs ?? 90_000;
  }

  private async runJson(args: readonly string[]): Promise<Record<string, unknown>> {
    try {
      const { stdout } = await execFileAsync(this.orcaBin, [...args], {
        timeout: this.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      const parsed: unknown = JSON.parse(stdout);
      if (!isRecord(parsed) || parsed['ok'] !== true) {
        const errObj = isRecord(parsed) && isRecord(parsed['error']) ? parsed['error'] : {};
        const errData = isRecord(errObj['data']) ? errObj['data'] : {};
        const reqId =
          asStringOrNull(errData['operationId']) ??
          asStringOrNull(errData['orchestrationRequestId']);
        const msg = asStringOrNull(errObj['message']) ?? 'orca_cli_error';
        throw new OrchestrationMutationError(msg, reqId, false);
      }
      return isRecord(parsed['result']) ? parsed['result'] : {};
    } catch (err) {
      if (err instanceof OrchestrationMutationError) throw err;
      const e = err as NodeJS.ErrnoException & { killed?: boolean; stdout?: string; stderr?: string };
      if (typeof e.stdout === 'string' && e.stdout.trim()) {
        try {
          const parsed: unknown = JSON.parse(e.stdout);
          if (isRecord(parsed) && isRecord(parsed['error'])) {
            const errData = isRecord(parsed['error']['data']) ? parsed['error']['data'] : {};
            throw new OrchestrationMutationError(
              asStringOrNull(parsed['error']['message']) ?? e.message,
              asStringOrNull(errData['operationId']) ??
                asStringOrNull(errData['orchestrationRequestId']),
              Boolean(e.killed),
            );
          }
        } catch (parseErr) {
          if (parseErr instanceof OrchestrationMutationError) throw parseErr;
        }
      }
      // Non-JSON / transport error without orchestrationRequestId: classify conservatively as ambiguous
      // so post-send failures fence `resumeUncertain=true` rather than launching duplicates.
      throw new OrchestrationMutationError(
        e.message || 'orca_cli_failed',
        null,
        true,
      );
    }
  }

  /**
   * Gap #2 fix: strict variant that distinguishes CLI failure from an empty session list.
   */
  async listAgentSessionMetadataStrict(): Promise<
    | { readonly ok: true; readonly sessions: ReadonlyMap<string, AgentSessionMetadata> }
    | { readonly ok: false; readonly error: string }
  > {
    try {
      const result = await this.runJson(['agent', 'list', '--environment', 'local', '--json']);
      if (!Array.isArray(result['sessions']) && !Array.isArray(result['agents'])) {
        return { ok: false, error: 'malformed_response_shape' };
      }
      return { ok: true, sessions: parseAgentSessionMetadata(result) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'agent_list_failed',
      };
    }
  }

  async listAgentSessionMetadata(): Promise<ReadonlyMap<string, AgentSessionMetadata>> {
    const res = await this.listAgentSessionMetadataStrict();
    return res.ok ? res.sessions : new Map();
  }

  async listAgentModels(agent: string): Promise<
    | { readonly ok: true; readonly models: readonly AgentModelDescriptor[] }
    | { readonly ok: false; readonly error: string }
  > {
    const trimmed = agent.trim();
    if (!trimmed) {
      return { ok: false, error: 'missing_agent' };
    }
    try {
      const result = await this.runJson([
        'agent',
        'models',
        '--environment',
        'local',
        '--agent',
        trimmed,
        '--json',
      ]);
      if (!Array.isArray(result['models'])) {
        return { ok: false, error: 'malformed_response_shape' };
      }
      return { ok: true, models: parseAgentModelsResponse(result, trimmed) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'agent_models_failed',
      };
    }
  }

  async showAgentSession(orcaSessionId: string): Promise<
    | { readonly ok: true; readonly session: AgentSessionShowInfo }
    | { readonly ok: false; readonly error: string }
  > {
    const trimmed = orcaSessionId.trim();
    if (!trimmed) {
      return { ok: false, error: 'missing_session_id' };
    }
    const idArg = trimmed.startsWith('orca_session_id:')
      ? trimmed
      : `orca_session_id:${trimmed}`;
    const rawId = trimmed.startsWith('orca_session_id:')
      ? trimmed.slice('orca_session_id:'.length).trim()
      : trimmed;
    try {
      const result = await this.runJson([
        'agent',
        'show',
        '--environment',
        'local',
        idArg,
        '--json',
      ]);
      const places = Array.isArray(result['places']) ? result['places'] : null;
      const firstPlace = places && places.length > 0 && isRecord(places[0]) ? places[0] : {};
      const resolvedId =
        asStringOrNull(firstPlace['orcaSessionId']) ?? asStringOrNull(result['orcaSessionId']);
      if (!resolvedId && (!places || places.length === 0)) {
        return { ok: false, error: 'malformed_response_shape' };
      }
      const settings = isRecord(firstPlace['settings'])
        ? firstPlace['settings']
        : isRecord(result['settings'])
          ? result['settings']
          : {};
      const runtimeSettings = isRecord(settings['runtime']) ? settings['runtime'] : {};
      const configuredSettings = isRecord(settings['configured']) ? settings['configured'] : {};
      const runtimeEffort = asStringOrNull(runtimeSettings['effort']);
      const directEffort =
        asStringOrNull(firstPlace['effort']) ?? asStringOrNull(result['effort']);
      const configuredEffort = asStringOrNull(configuredSettings['effort']);
      const effort = runtimeEffort ?? directEffort ?? configuredEffort;
      const effortSource: 'runtime' | 'receipt_admitted' | 'none' = runtimeEffort
        ? 'runtime'
        : directEffort
          ? 'runtime'
          : configuredEffort
            ? 'receipt_admitted'
            : 'none';
      const provider =
        asStringOrNull(runtimeSettings['provider']) ??
        asStringOrNull(firstPlace['provider']) ??
        asStringOrNull(result['provider']) ??
        asStringOrNull(configuredSettings['provider']);
      const accountFingerprint =
        asStringOrNull(runtimeSettings['accountFingerprint']) ??
        asStringOrNull(firstPlace['accountFingerprint']) ??
        asStringOrNull(result['accountFingerprint']) ??
        asStringOrNull(configuredSettings['accountFingerprint']);
      return {
        ok: true,
        session: {
          orcaSessionId: resolvedId ?? rawId,
          agent: asStringOrNull(firstPlace['agent']) ?? asStringOrNull(result['agent']),
          state: asStringOrNull(firstPlace['state']) ?? asStringOrNull(result['state']),
          worktreeId:
            asStringOrNull(firstPlace['worktreeId']) ?? asStringOrNull(result['worktreeId']),
          repo: asStringOrNull(firstPlace['repo']) ?? asStringOrNull(result['repo']),
          workspace:
            asStringOrNull(firstPlace['workspace']) ?? asStringOrNull(result['workspace']),
          title: asStringOrNull(firstPlace['title']) ?? asStringOrNull(result['title']),
          model:
            asStringOrNull(runtimeSettings['model']) ??
            asStringOrNull(firstPlace['model']) ??
            asStringOrNull(result['model']) ??
            asStringOrNull(configuredSettings['model']),
          effort,
          effortSource,
          provider,
          accountFingerprint,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'agent_show_failed',
      };
    }
  }

  async launchFreshAgent(params: AgentLaunchParams): Promise<AgentLaunchReceipt> {
    const args = buildAgentLaunchArgs(params);
    const result = await this.runJson(args);
    const outcome = isRecord(result['outcome']) ? result['outcome'] : {};
    const receipt = isRecord(result['receipt']) ? result['receipt'] : {};
    const receiptEffective = isRecord(receipt['effective']) ? receipt['effective'] : {};
    const session = isRecord(result['session']) ? result['session'] : {};
    const terminal = isRecord(result['terminal']) ? result['terminal'] : {};
    const launch = isRecord(result['launch']) ? result['launch'] : {};
    const launchEffective = isRecord(launch['effective']) ? launch['effective'] : {};
    const settings = isRecord(session['settings'])
      ? session['settings']
      : isRecord(result['settings'])
        ? result['settings']
        : isRecord(outcome['settings'])
          ? outcome['settings']
          : {};
    const runtimeSettings = isRecord(settings['runtime']) ? settings['runtime'] : {};
    const configuredSettings = isRecord(settings['configured']) ? settings['configured'] : {};
    const runtimeEffort = asStringOrNull(runtimeSettings['effort']);
    const admittedEffort =
      asStringOrNull(receiptEffective['effort']) ??
      asStringOrNull(launchEffective['effort']) ??
      asStringOrNull(receipt['effort']) ??
      asStringOrNull(configuredSettings['effort']) ??
      asStringOrNull(session['effort']) ??
      asStringOrNull(outcome['effort']) ??
      asStringOrNull(result['effort']);
    const effort = runtimeEffort ?? admittedEffort;
    const effortSource: 'runtime' | 'receipt_admitted' | 'none' = runtimeEffort
      ? 'runtime'
      : admittedEffort
        ? 'receipt_admitted'
        : 'none';
    const provider =
      asStringOrNull(runtimeSettings['provider']) ??
      asStringOrNull(receiptEffective['provider']) ??
      asStringOrNull(launchEffective['provider']) ??
      asStringOrNull(receipt['provider']) ??
      asStringOrNull(session['provider']) ??
      asStringOrNull(outcome['provider']) ??
      asStringOrNull(configuredSettings['provider']) ??
      asStringOrNull(result['provider']);
    const accountFingerprint =
      asStringOrNull(runtimeSettings['accountFingerprint']) ??
      asStringOrNull(receiptEffective['accountFingerprint']) ??
      asStringOrNull(launchEffective['accountFingerprint']) ??
      asStringOrNull(receipt['accountFingerprint']) ??
      asStringOrNull(session['accountFingerprint']) ??
      asStringOrNull(outcome['accountFingerprint']) ??
      asStringOrNull(configuredSettings['accountFingerprint']) ??
      asStringOrNull(result['accountFingerprint']);
    return {
      kind: asStringOrNull(outcome['kind']) ?? asStringOrNull(result['kind']),
      orcaSessionId:
        asStringOrNull(result['orcaSessionId']) ??
        asStringOrNull(session['orcaSessionId']) ??
        asStringOrNull(outcome['orcaSessionId']) ??
        asStringOrNull(outcome['sessionId']) ??
        asStringOrNull(session['sessionId']) ??
        asStringOrNull(result['sessionId']),
      terminalHandle:
        asStringOrNull(result['terminalHandle']) ??
        asStringOrNull(terminal['handle']) ??
        asStringOrNull(outcome['terminalHandle']) ??
        asStringOrNull(outcome['handle']),
      operationId:
        asStringOrNull(result['operationId']) ??
        asStringOrNull(receipt['operationId']),
      detail: asStringOrNull(receipt['detail']),
      model:
        asStringOrNull(runtimeSettings['model']) ??
        asStringOrNull(receiptEffective['model']) ??
        asStringOrNull(launchEffective['model']) ??
        asStringOrNull(receipt['model']) ??
        asStringOrNull(configuredSettings['model']) ??
        asStringOrNull(session['model']) ??
        asStringOrNull(outcome['model']) ??
        asStringOrNull(result['model']),
      effort,
      effortSource,
      worktreeId:
        asStringOrNull(session['worktreeId']) ??
        asStringOrNull(outcome['worktreeId']) ??
        asStringOrNull(receipt['worktreeId']) ??
        asStringOrNull(terminal['worktreeId']) ??
        asStringOrNull(result['worktreeId']),
      agent:
        asStringOrNull(session['agent']) ??
        asStringOrNull(outcome['agent']) ??
        asStringOrNull(receipt['agent']) ??
        asStringOrNull(result['agent']),
      provider,
      accountFingerprint,
    };
  }

  async releaseWorker(
    dispatchId: string,
    retryRequestId?: string | null,
  ): Promise<WorkerReleaseReceipt> {
    const args = buildWorkerReleaseArgs(dispatchId, retryRequestId);
    const result = await this.runJson(args);
    return {
      dispatchId: asStringOrNull(result['dispatchId']) ?? dispatchId,
      state: asStringOrNull(result['state']) ?? 'unknown',
      processAction: asStringOrNull(result['processAction']),
    };
  }

  async createRun(
    objective: string,
    callerHandle?: string | null,
    retryRequestId?: string | null,
  ): Promise<RunCreateReceipt> {
    const args = buildRunCreateArgs(objective, callerHandle, retryRequestId);
    const result = await this.runJson(args);
    const run = isRecord(result['run']) ? result['run'] : result;
    return {
      runId: asStringOrNull(run['id']) ?? asStringOrNull(result['runId']) ?? '',
      objective: asStringOrNull(run['objective']),
      status: asStringOrNull(run['status']),
    };
  }

  async listRunTasksStrict(runId: string): Promise<
    | { readonly ok: true; readonly tasks: readonly OrchestrationTaskRecord[] }
    | { readonly ok: false; readonly error: string }
  > {
    try {
      const result = await this.runJson(buildTaskListArgs(runId));
      if (!Array.isArray(result['tasks'])) {
        return { ok: false, error: 'malformed_response_shape' };
      }
      return { ok: true, tasks: parseOrchestrationTaskList(result) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'task_list_failed',
      };
    }
  }

  async listRunGatesStrict(runId: string): Promise<
    | { readonly ok: true; readonly gates: readonly OrchestrationGateRecord[] }
    | { readonly ok: false; readonly error: string }
  > {
    try {
      const result = await this.runJson(buildGateListArgs(runId));
      if (!Array.isArray(result['gates'])) {
        return { ok: false, error: 'malformed_response_shape' };
      }
      return { ok: true, gates: parseOrchestrationGateList(result) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'gate_list_failed',
      };
    }
  }

  async sendAgentMessage(
    orcaSessionId: string,
    text: string,
    options?: { readonly now?: boolean },
  ): Promise<{ readonly ok: boolean; readonly requestId?: string | null; readonly error?: string }> {
    const idArg = orcaSessionId.startsWith('orca_session_id:')
      ? orcaSessionId
      : `orca_session_id:${orcaSessionId}`;
    const args = [
      'agent',
      'send',
      '--environment',
      'local',
      '--id',
      idArg,
      '--text',
      text,
      '--json',
    ];
    if (options?.now) {
      args.push('--now');
    }
    try {
      const result = await this.runJson(args);
      const receipt = isRecord(result['receipt']) ? result['receipt'] : {};
      const mutation = isRecord(result['mutation']) ? result['mutation'] : {};
      const requestId =
        asStringOrNull(receipt['requestId']) ??
        asStringOrNull(mutation['requestId']) ??
        null;
      return { ok: true, requestId };
    } catch (err) {
      return {
        ok: false,
        requestId: null,
        error: err instanceof Error ? err.message : 'agent_send_failed',
      };
    }
  }

  async waitAgentTurn(
    requestId: string,
    timeoutSeconds = 30,
  ): Promise<{
    readonly ok: boolean;
    readonly status: string | null;
    readonly outcome: string | null;
    readonly error?: string;
  }> {
    const trimmed = requestId.trim();
    if (!trimmed) {
      return { ok: false, status: null, outcome: null, error: 'missing_request_id' };
    }
    const boundedTimeout = Math.max(
      1,
      Math.min(600, Number.isFinite(timeoutSeconds) ? Math.floor(timeoutSeconds) : 30),
    );
    const args = [
      'agent',
      'wait',
      '--environment',
      'local',
      '--request-id',
      trimmed,
      '--timeout',
      String(boundedTimeout),
      '--json',
    ];
    const execTimeoutMs = Math.max(this.timeoutMs, (boundedTimeout + 15) * 1000);
    const parseWaitPayload = (
      stdout: string,
    ): {
      readonly ok: boolean;
      readonly status: string | null;
      readonly outcome: string | null;
      readonly error?: string;
    } | null => {
      if (!stdout.trim()) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        return null;
      }
      if (!isRecord(parsed)) return null;
      const result = isRecord(parsed['result']) ? parsed['result'] : parsed;
      const status =
        asStringOrNull(result['status']) ?? asStringOrNull(result['state']);
      const rawOutcome = result['outcome'];
      const outcome = isRecord(rawOutcome)
        ? asStringOrNull(rawOutcome['kind']) ?? asStringOrNull(rawOutcome['status'])
        : asStringOrNull(rawOutcome);
      if (parsed['ok'] === true) {
        const outcomeOk =
          outcome === null ||
          outcome === 'success' ||
          outcome === 'succeeded' ||
          outcome === 'completed';
        const statusOk = status === 'done' || status === null;
        if (statusOk && outcomeOk) {
          return { ok: true, status, outcome };
        }
        return {
          ok: false,
          status,
          outcome,
          error:
            asStringOrNull(result['error']) ??
            outcome ??
            status ??
            'agent_wait_not_done',
        };
      }
      const errObj = isRecord(parsed['error']) ? parsed['error'] : {};
      const errData = isRecord(errObj['data']) ? errObj['data'] : {};
      return {
        ok: false,
        status:
          status ??
          asStringOrNull(errData['status']) ??
          asStringOrNull(errData['state']),
        outcome: outcome ?? asStringOrNull(errData['outcome']),
        error: asStringOrNull(errObj['message']) ?? status ?? 'agent_wait_failed',
      };
    };

    try {
      const { stdout } = await execFileAsync(this.orcaBin, args, {
        timeout: execTimeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
      return (
        parseWaitPayload(stdout) ?? {
          ok: false,
          status: null,
          outcome: null,
          error: 'malformed_response_shape',
        }
      );
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stdout?: string; killed?: boolean };
      if (typeof e.stdout === 'string') {
        const parsed = parseWaitPayload(e.stdout);
        if (parsed) return parsed;
      }
      return {
        ok: false,
        status: e.killed ? 'timed_out' : null,
        outcome: null,
        error: e.message || 'agent_wait_failed',
      };
    }
  }

  async findCoordinatorSessionIdsForDispatch(dispatchId: string): Promise<readonly string[]> {
    try {
      const result = await this.runJson([
        'orchestration',
        'inbox',
        '--environment',
        'local',
        '--terminal',
        `dispatch:${dispatchId}`,
        '--limit',
        '10',
        '--json',
      ]);
      return extractCoordinatorSessionIdsFromInbox(result);
    } catch {
      return [];
    }
  }

  async getRunObjective(runId: string): Promise<string | null> {
    try {
      const result = await this.runJson([
        'orchestration',
        'run-show',
        '--environment',
        'local',
        '--id',
        runId,
        '--json',
      ]);
      const run = isRecord(result['run']) ? result['run'] : result;
      return asStringOrNull(run['objective']);
    } catch {
      return null;
    }
  }

  async openWorkerTarget(input: {
    readonly terminalHandle?: string | null;
    readonly worktreeId?: string | null;
  }): Promise<{ readonly opened: boolean; readonly mode: 'terminal' | 'worktree' | 'unsupported'; readonly error?: string }> {
    const handle = input.terminalHandle ?? null;
    if (handle && handle.startsWith('term_')) {
      try {
        await this.runJson([
          'terminal',
          'switch',
          '--environment',
          'local',
          '--terminal',
          handle,
          '--json',
        ]);
        return { opened: true, mode: 'terminal' };
      } catch (err) {
        return {
          opened: false,
          mode: 'terminal',
          error: err instanceof Error ? err.message : 'terminal_switch_failed',
        };
      }
    }
    const worktreeId = input.worktreeId ?? null;
    if (worktreeId) {
      try {
        await this.runJson([
          'worktree',
          'activate',
          '--environment',
          'local',
          '--worktree',
          `id:${worktreeId}`,
          '--json',
        ]);
        return { opened: true, mode: 'worktree' };
      } catch (err) {
        return {
          opened: false,
          mode: 'worktree',
          error: err instanceof Error ? err.message : 'worktree_activate_failed',
        };
      }
    }
    return { opened: false, mode: 'unsupported', error: 'No workspace or terminal handle available' };
  }

  async listWorkers(): Promise<readonly OrchestrationWorkerSnapshot[]> {
    const all: OrchestrationWorkerSnapshot[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    while (true) {
      const args = [
        'orchestration',
        'worker-list',
        '--environment',
        'local',
        '--json',
        '--full',
        '--limit',
        '100',
      ];
      if (cursor) args.push('--cursor', cursor);

      const result = await this.runJson(args);
      const page = parseOrchestrationWorkerListPage(result);
      all.push(...page.workers);

      if (!page.hasMore) break;
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
        throw new OrchestrationMutationError('Worker list pagination cursor cycle detected');
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }

    const sessions = await this.listAgentSessionMetadata();
    if (sessions.size === 0) return all;

    return all.map((w) => {
      const matched = w.sessionId ? sessions.get(w.sessionId) : undefined;
      if (!matched) return w;
      return {
        ...w,
        projectName: matched.repo ?? w.projectName ?? null,
        workspaceName: matched.workspace ?? w.workspaceName ?? null,
        threadTitle: matched.title ?? w.threadTitle ?? null,
      };
    });
  }

  async getWorkerLaunchEffort(dispatchId: string): Promise<string | null> {
    const result = await this.runJson([
      'orchestration',
      'worker-show',
      '--environment',
      'local',
      '--dispatch',
      dispatchId,
      '--full',
      '--json',
    ]);
    const worker = isRecord(result['worker']) ? result['worker'] : {};
    const startOpts = isRecord(worker['startOptions']) ? worker['startOptions'] : {};
    const launch = isRecord(startOpts['launch']) ? startOpts['launch'] : {};
    const effective = isRecord(launch['effective']) ? launch['effective'] : {};
    return asStringOrNull(effective['effort']);
  }

  async getTaskStatus(runId: string, taskId: string): Promise<string | null> {
    const result = await this.runJson([
      'orchestration',
      'task-list',
      '--environment',
      'local',
      '--run',
      runId,
      '--json',
    ]);
    const tasks = Array.isArray(result['tasks']) ? result['tasks'] : [];
    for (const t of tasks) {
      if (isRecord(t) && t['id'] === taskId) {
        return asStringOrNull(t['status']);
      }
    }
    return null;
  }

  async getRunAuthority(
    runId: string,
    worktreeId: string | null,
  ): Promise<{
    readonly status: string | null;
    readonly coordinatorHandle: string | null;
    readonly worktreeExists: boolean;
  }> {
    const result = await this.runJson([
      'orchestration',
      'run-show',
      '--environment',
      'local',
      '--id',
      runId,
      '--full',
      '--json',
    ]);
    const run = isRecord(result['run']) ? result['run'] : {};
    let worktreeExists = true;
    if (worktreeId) {
      try {
        await this.runJson([
          'worktree',
          'show',
          '--environment',
          'local',
          '--worktree',
          `id:${worktreeId}`,
          '--json',
        ]);
      } catch {
        worktreeExists = false;
      }
    }
    return {
      status: asStringOrNull(run['status']),
      coordinatorHandle: asStringOrNull(run['coordinator_handle']),
      worktreeExists,
    };
  }

  /**
   * Creates a lightweight monitoring terminal in `worktreeId` and binds it to `runId`
   * via `orca orchestration run-use`. Only called for vacant Runs (`coordinator_handle === null`)
   * or explicit user 1-click binding in the UI.
   */
  async provisionAndBindVacantRun(runId: string, worktreeId: string): Promise<string | null> {
    const termRes = await this.runJson([
      'terminal',
      'create',
      '--environment',
      'local',
      '--worktree',
      `id:${worktreeId}`,
      '--json',
    ]);
    const termObj = isRecord(termRes['terminal']) ? termRes['terminal'] : termRes;
    const handle = asStringOrNull(termObj['handle']) ?? asStringOrNull(termObj['terminalId']);
    if (!handle) return null;

    await this.runJson([
      'orchestration',
      'run-use',
      '--environment',
      'local',
      '--id',
      runId,
      '--from',
      handle,
      '--json',
    ]);
    return handle;
  }

  /**
   * Wakes a Run's coordinator (including Native Chat coordinators where `coordinator_handle === null`)
   * via official `orca orchestration send --from <tempSender> --to run:<runId> --type handoff`
   * WITHOUT calling `run-use`, so the coordinator keeps its Run binding and continues receiving `worker_done`.
   */
  async wakeRunCoordinator(
    runId: string,
    subject: string,
    body: string,
    worktreeId?: string | null,
  ): Promise<boolean> {
    if (!worktreeId) return false;
    let senderHandle: string | null = null;
    try {
      const termRes = await this.runJson([
        'terminal',
        'create',
        '--environment',
        'local',
        '--worktree',
        `id:${worktreeId}`,
        '--json',
      ]);
      const termObj = isRecord(termRes['terminal']) ? termRes['terminal'] : termRes;
      senderHandle = asStringOrNull(termObj['handle']) ?? asStringOrNull(termObj['terminalId']);
      if (!senderHandle) return false;

      await this.runJson([
        'orchestration',
        'send',
        '--environment',
        'local',
        '--from',
        senderHandle,
        '--to',
        `run:${runId}`,
        '--type',
        'handoff',
        '--subject',
        subject,
        '--body',
        body,
        '--json',
      ]);
      return true;
    } catch {
      return false;
    } finally {
      if (senderHandle) {
        await this.runJson([
          'terminal',
          'close',
          '--environment',
          'local',
          '--terminal',
          senderHandle,
        ]).catch(() => {});
      }
    }
  }

  async stopWorker(
    dispatchId: string,
    retryRequestId: string | null,
  ): Promise<OrchestrationStopReceipt> {
    const args = ['orchestration', 'worker-stop', '--environment', 'local', '--dispatch', dispatchId];
    if (retryRequestId) args.push('--retry-request', retryRequestId);
    args.push('--json');

    const result = await this.runJson(args);
    return {
      state: asStringOrNull(result['state']) ?? 'unknown',
      processAction: asStringOrNull(result['processAction']) ?? 'unknown',
    };
  }

  async startWorkerRetry(params: {
    readonly runId: string;
    readonly taskId: string;
    readonly retryOfDispatchId: string;
    readonly worktreeId: string;
    readonly agent: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly retryRequestId: string | null;
    readonly callerHandle?: string | null;
  }): Promise<OrchestrationStartReceipt> {
    const args = buildWorkerStartRetryArgs(params);
    const result = await this.runJson(args);
    return {
      dispatchId: asStringOrNull(result['dispatchId']) ?? '',
    };
  }
}

export function buildWorkerStartRetryArgs(params: {
  readonly runId: string;
  readonly taskId: string;
  readonly retryOfDispatchId: string;
  readonly worktreeId: string;
  readonly agent: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly retryRequestId: string | null;
  readonly callerHandle?: string | null;
}): readonly string[] {
  // Note: Creation-only flags such as `--setup` are rejected by Orca for existing worktrees
  // (`orca orchestration worker-start --help`), so we omit `--setup` when passing `id:<worktree>`.
  const args = [
    'orchestration',
    'worker-start',
    '--environment',
    'local',
    '--run',
    params.runId,
    '--task',
    params.taskId,
    '--retry-of',
    params.retryOfDispatchId,
    '--worktree',
    `id:${params.worktreeId}`,
    '--agent',
    params.agent,
  ];
  if (params.callerHandle) {
    args.push('--from', params.callerHandle);
  }
  if (params.model) {
    args.push('--model', params.model);
    if (params.effort) {
      args.push('--effort', params.effort);
    }
  }
  if (params.retryRequestId) {
    args.push('--retry-request', params.retryRequestId);
  }
  args.push('--json');
  return args;
}

/**
 * Pure argument builder for `orca agent launch`.
 * Strictly enforces `--effort` ONLY when `--model` is present, and preserves `--retry-launch`
 * idempotency on timeout/ambiguous errors.
 */
export function buildAgentLaunchArgs(params: AgentLaunchParams): readonly string[] {
  const args = [
    'agent',
    'launch',
    '--environment',
    'local',
    '--agent',
    params.agent,
    '--worktree',
    `id:${params.worktreeId}`,
  ];
  if (params.surface) {
    args.push('--surface', params.surface);
  }
  if (params.model) {
    args.push('--model', params.model);
    if (params.effort) {
      args.push('--effort', params.effort);
    }
  }
  if (typeof params.prompt === 'string' && params.prompt.trim().length > 0) {
    args.push('--prompt', params.prompt);
  }
  if (params.retryLaunchOperationId) {
    args.push('--retry-launch', params.retryLaunchOperationId);
  }
  if (params.focus) {
    args.push('--focus');
  }
  args.push('--json');
  return args;
}

export function buildWorkerReleaseArgs(
  dispatchId: string,
  retryRequestId?: string | null,
): readonly string[] {
  const args = [
    'orchestration',
    'worker-release',
    '--environment',
    'local',
    '--dispatch',
    dispatchId,
  ];
  if (retryRequestId) {
    args.push('--retry-request', retryRequestId);
  }
  args.push('--json');
  return args;
}

export function buildRunCreateArgs(
  objective: string,
  callerHandle?: string | null,
  retryRequestId?: string | null,
): readonly string[] {
  const args = [
    'orchestration',
    'run-create',
    '--environment',
    'local',
    '--objective',
    objective,
  ];
  if (callerHandle) {
    args.push('--from', callerHandle);
  }
  if (retryRequestId) {
    args.push('--retry-request', retryRequestId);
  }
  args.push('--json');
  return args;
}

export function buildTaskListArgs(runId: string): readonly string[] {
  return ['orchestration', 'task-list', '--environment', 'local', '--run', runId, '--json'];
}

export function buildGateListArgs(runId: string): readonly string[] {
  return ['orchestration', 'gate-list', '--environment', 'local', '--run', runId, '--json'];
}

export function parseOrchestrationTaskList(payload: unknown): readonly OrchestrationTaskRecord[] {
  if (!isRecord(payload)) return [];
  const result = isRecord(payload['result']) ? payload['result'] : payload;
  const rawTasks = Array.isArray(result['tasks']) ? result['tasks'] : [];
  const tasks: OrchestrationTaskRecord[] = [];
  for (const item of rawTasks) {
    if (!isRecord(item)) continue;
    const id = asStringOrNull(item['id']);
    if (!id) continue;
    const rawDeps = Array.isArray(item['dependsOn'])
      ? item['dependsOn']
      : Array.isArray(item['depends_on'])
        ? item['depends_on']
        : [];
    const dependsOn = rawDeps.filter((d): d is string => typeof d === 'string' && d.trim().length > 0);
    tasks.push({
      id,
      status: asStringOrNull(item['status']) ?? 'unknown',
      title: asStringOrNull(item['title']),
      dependsOn,
    });
  }
  return tasks;
}

export function parseOrchestrationGateList(payload: unknown): readonly OrchestrationGateRecord[] {
  if (!isRecord(payload)) return [];
  const result = isRecord(payload['result']) ? payload['result'] : payload;
  const rawGates = Array.isArray(result['gates']) ? result['gates'] : [];
  const gates: OrchestrationGateRecord[] = [];
  for (const item of rawGates) {
    if (!isRecord(item)) continue;
    const id = asStringOrNull(item['id']);
    if (!id) continue;
    gates.push({
      id,
      taskId: asStringOrNull(item['taskId']) ?? asStringOrNull(item['task_id']),
      status: asStringOrNull(item['status']) ?? 'unknown',
      title: asStringOrNull(item['title']),
    });
  }
  return gates;
}
