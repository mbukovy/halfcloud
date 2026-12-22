import { GitRepositoryError } from './repositories.js';

export interface PreviewDeployment {
  id: string;
  recipeId: string;
  sourceAppId: string;
  branch: string;
  startedAt: string;
  updatedAt: string;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted';
  stage: 'preparing' | 'cloning' | 'building' | 'deploying' | 'initializing' | 'verifying' | 'finalizing';
  step: string;
  previewAppId?: string;
  commit?: string;
  service?: string;
  reason?: string;
  exitCode?: number;
  cleanup?: 'completed' | 'incomplete';
  inheritsSourceEnvironment?: boolean;
  readiness?: PreviewReadiness;
}

export interface PreviewReadiness {
  hostname?: string;
  containerState?: string;
  containerHealth?: string | null;
  localStatus?: number;
  publicStatus?: number;
  failure?: { endpoint: 'local' | 'public'; kind: 'dns' | 'tls' | 'timeout' | 'connection'; code?: string };
}

export function readinessConnectionFailure(endpoint: 'local' | 'public', error: unknown): NonNullable<PreviewReadiness['failure']> {
  const codes: Record<string, NonNullable<PreviewReadiness['failure']>['kind']> = {
    ENOTFOUND: 'dns', EAI_AGAIN: 'dns', ENODATA: 'dns',
    CERT_HAS_EXPIRED: 'tls', CERT_NOT_YET_VALID: 'tls', DEPTH_ZERO_SELF_SIGNED_CERT: 'tls',
    SELF_SIGNED_CERT_IN_CHAIN: 'tls', UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls',
    ERR_TLS_CERT_ALTNAME_INVALID: 'tls', ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR: 'tls', ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE: 'tls',
    TimeoutError: 'timeout', UND_ERR_CONNECT_TIMEOUT: 'timeout', UND_ERR_HEADERS_TIMEOUT: 'timeout', ETIMEDOUT: 'timeout',
    ECONNREFUSED: 'connection', ECONNRESET: 'connection', ENETUNREACH: 'connection', EHOSTUNREACH: 'connection', UND_ERR_SOCKET: 'connection',
  };
  const pending = [error];
  for (let index = 0; index < pending.length && index < 12; index++) {
    const item = pending[index];
    if (!(item instanceof Error)) continue;
    const { code } = item as NodeJS.ErrnoException;
    const known = code ?? item.name;
    if (Object.hasOwn(codes, known)) return { endpoint, kind: codes[known]!, code: known };
    pending.push(item.cause);
    if (item instanceof AggregateError) pending.push(...item.errors.slice(0, 4));
  }
  return { endpoint, kind: 'connection' };
}

export type PreviewProgress = (changes: Partial<Omit<PreviewDeployment, 'id' | 'recipeId' | 'sourceAppId' | 'branch' | 'startedAt' | 'updatedAt'>>) => void;

export class PreviewReadinessError extends Error {
  constructor(readonly service: string, readonly containerId: string, detail: string, readonly readiness: PreviewReadiness) {
    super(`${service}: ${detail}`);
  }
}

export class PreviewInitializationError extends Error {
  constructor(readonly exitCode: number, readonly reason: string) {
    super(`Initialization command failed with exit code ${exitCode}`);
  }
}

// Docker, Git and application output may contain credentials. Only emit known
// diagnostic categories, never the original error or container output.
export function previewFailureReason(error: unknown, stage: PreviewDeployment['stage'], logs = ''): string {
  if (!(error instanceof Error)) return `${stage}_failed`;
  if (error instanceof GitRepositoryError) return error.code;
  const detail = `${error.message}\n${logs}`;
  if (/no space left on device/i.test(detail)) return 'disk_full';
  if (/superuser password is not specified|at least one non-empty value for POSTGRES_PASSWORD/i.test(detail)) return 'postgres_password_missing';
  if (/missing environment variable|environment variable .+ is (required|missing)|E_MISSING_ENV_VALUE|E_INVALID_ENV_VALUE|DEMO_USER_EMAIL and DEMO_USER_PWD must both be set/i.test(detail)) return 'invalid_environment';
  if (/password authentication failed|28P01|pg_hba\.conf rejects connection/i.test(detail)) return 'database_authentication_failed';
  if (/database .+ does not exist|3D000/i.test(detail)) return 'database_missing';
  if (/relation .+ does not exist|42P01/i.test(detail)) return 'database_schema_missing';
  if (/permission denied (for database|to create database)|must be owner of (database|schema)/i.test(detail)) return 'database_permission_denied';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(logs)) return 'dependency_unreachable';
  if (/Application build timed out/i.test(detail)) return 'build_timeout';
  if (/Initialization command timed out/i.test(detail)) return 'initialization_timeout';
  if (/command .+ (is not defined|not found)|cannot find module|MODULE_NOT_FOUND/i.test(logs)) return 'initialization_command_unavailable';
  if (/Initialization command failed with exit code/i.test(detail)) return 'initialization_exit_nonzero';
  if (/manifest unknown|no matching manifest/i.test(detail)) return 'image_unavailable';
  if (/failed to compute cache key.*not found|failed to calculate checksum.*not found/i.test(detail)) return 'build_context_file_missing';
  if (/No public Service named|Invalid preview secret name/i.test(error.message)) return 'invalid_preview_environment_reference';
  if (/source App is no longer available/i.test(error.message)) return 'source_app_unavailable';
  if (/incomplete preview exists/i.test(error.message)) return 'incomplete_preview';
  if (/preview Services or deployment settings have changed/i.test(error.message)) return 'preview_settings_changed';
  if (/Public health check could not connect/i.test(error.message)) return 'public_health_check_unreachable';
  if (/Application health check could not connect/i.test(error.message)) return 'application_health_check_unreachable';
  if (/Public health check returned HTTP \d{3}/i.test(error.message)) return 'public_health_check_failed';
  if (/Application health check returned HTTP \d{3}/i.test(error.message)) return 'application_health_check_failed';
  if (/PostgreSQL is not accepting TCP connections/i.test(error.message)) return 'postgres_not_ready';
  if (/Service is not healthy and running/i.test(error.message)) return 'service_not_healthy';
  return error.cause instanceof Error ? previewFailureReason(error.cause, stage, logs) : `${stage}_failed`;
}
