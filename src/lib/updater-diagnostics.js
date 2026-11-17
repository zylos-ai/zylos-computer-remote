import crypto from 'node:crypto';
import { safeBuild, safeVersion } from './diagnostics.js';

export const UPDATER_DIAGNOSTICS_CAPABILITY = 'updater_diagnostics_v1';
const REASONS = ['initializing', 'disabled', 'not_packaged', 'unsupported_platform', 'not_developer_id_signed', 'read_only_location', 'updater_unavailable', 'initialization_failed'];
const ERRORS = ['network_unreachable', 'network_timeout', 'http_error', 'invalid_update_metadata', 'no_update_available', 'update_version_changed', 'update_in_progress', 'update_feed_unavailable', 'update_check_in_progress', 'unknown_error'];
const CHECK_STATES = ['idle', 'checking', 'success', 'failed', 'not_configured', 'unsupported'];
const OPERATION_STATES = ['idle', 'interrupting', 'checking', 'downloading', 'preparing', 'restarting', 'error'];
const EVENTS = ['initializing', 'ready', 'unavailable', 'initialization_failed', 'check_started', 'check_succeeded', 'check_failed', 'signature_verification', 'signature_inspection', 'local_check_requested', 'startup_check_requested', 'check_unavailable'];
const SIGNATURE_CODES = ['signature_passed', 'signature_failed', 'signature_timed_out', 'signature_unavailable'];
const SIGNATURE_STATES = ['not_checked', 'passed', 'failed', 'timed_out', 'unavailable'];
const LOCATIONS = ['applications', 'disk_image', 'translocated', 'other', 'unknown'];
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const pick = (value, values) => values.includes(value) ? value : null;
const flag = value => typeof value === 'boolean' ? value : null;
const signaturePhase = value => ({
  status: pick(value?.status, SIGNATURE_STATES) || 'not_checked',
  duration_ms: Number.isFinite(value?.duration_ms) && value.duration_ms >= 0 && value.duration_ms <= 120_000 ? Math.round(value.duration_ms) : null,
});
const timestamp = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
};

// Reconstruct every returned field. A paired client is not permission to expose
// arbitrary error messages, URLs, filesystem paths, console text or credentials.
export function safeUpdaterDiagnostics(value) {
  const root = object(value), client = object(root.client), updater = object(root.updater);
  const signature = object(updater.signature), check = object(updater.check), operation = object(updater.operation);
  if (root.schema_version !== 1 || root.scope !== 'updater' || !timestamp(root.sampled_at)
    || typeof updater.initialized !== 'boolean' || typeof updater.enabled !== 'boolean'
    || typeof updater.feed_configured !== 'boolean' || !CHECK_STATES.includes(check.status)
    || !OPERATION_STATES.includes(operation.state) || !['current_process', 'bounded_history'].includes(root.retention)) return null;
  return {
    schema_version: 1, scope: 'updater', sampled_at: timestamp(root.sampled_at),
    client: { version: safeVersion(client.version), build: safeBuild(client.build),
      platform: pick(client.platform, ['darwin', 'linux', 'win32']), arch: pick(client.arch, ['arm64', 'x64']) },
    updater: { initialized: updater.initialized, enabled: updater.enabled, reason: pick(updater.reason, REASONS),
      feed_configured: updater.feed_configured,
      signature: { checked: signature.checked === true, valid: flag(signature.valid), developer_id: flag(signature.developer_id),
        team_id: typeof signature.team_id === 'string' && /^[A-Z0-9]{10}$/.test(signature.team_id) ? signature.team_id : null,
        verification: signaturePhase(signature.verification), inspection: signaturePhase(signature.inspection) },
      location: pick(updater.location, LOCATIONS) || 'unknown',
      check: { status: check.status, checked_at: timestamp(check.checked_at), error_code: pick(check.error_code, ERRORS),
        latest: safeVersion(check.latest), available: flag(check.available) },
      operation: { state: operation.state, error_code: pick(operation.error_code, ERRORS) },
    },
    retention: root.retention,
    ...(root.retention === 'bounded_history' ? { log_storage: {
      status: pick(object(root.log_storage).status, ['ready', 'unavailable']) || 'unavailable', record_limit: 256, byte_limit: 262144 } } : {}),
    recent_events: (Array.isArray(root.recent_events) ? root.recent_events : []).slice(-20)
      .filter(event => timestamp(event?.at) && EVENTS.includes(event?.event))
      .map(event => ({ at: timestamp(event.at), ...(timestamp(event.process_started_at) ? { process_started_at: event.process_started_at } : {}),
        ...(['signature_verification', 'signature_inspection'].includes(event.event) && Number.isSafeInteger(event.duration_ms)
          && event.duration_ms >= 0 && event.duration_ms <= 120000 ? { duration_ms: event.duration_ms } : {}),
        event: event.event, code: pick(event.code, [...ERRORS, ...REASONS, ...SIGNATURE_CODES]) })),
  };
}

export function validateDiagnosticsQuery(query) {
  for (const key of query.keys()) if (key !== 'device' || query.getAll(key).length !== 1) {
    throw Object.assign(new Error('Only one optional device parameter is accepted'), { status: 400, code: 'invalid_diagnostics_query' });
  }
  const device = query.get('device');
  if (device !== null && (!device || device.length > 128 || !/^[A-Za-z0-9_-]+$/.test(device))) {
    throw Object.assign(new Error('Invalid device selection'), { status: 400, code: 'invalid_diagnostics_query' });
  }
  return { device: device ?? undefined };
}

export function createUpdaterDiagnostics({ resolveDevice, hub }) {
  const pending = new Set();
  const failure = (device, code, status = 409) => ({ device_id: device, status_code: status,
    body: { status: 'error', error: { code, message: 'Read-only updater diagnostics are unavailable' }, read_only: true } });
  const ready = conn => conn && conn.pause && conn.pause.emergency_stop === false && conn.pause.reason === null
    && Number.isSafeInteger(conn.pause.generation) && conn.pause.generation >= 0
    && typeof conn.pause.epoch === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(conn.pause.epoch)
    && ['idle', 'running'].includes(conn.state);
  return async ({ device }) => {
    const id = resolveDevice(device).device_id, conn = hub.live(id);
    if (!conn) return failure(id, 'device_offline', 503);
    if (!conn.capabilities.includes(UPDATER_DIAGNOSTICS_CAPABILITY)) return failure(id, 'capability_unavailable', 426);
    if (!ready(conn)) return failure(id, 'client_not_ready');
    if (pending.has(id)) return failure(id, 'diagnostics_busy', 429);
    const pause = JSON.stringify(conn.pause);
    pending.add(id);
    try {
      const callId = crypto.randomUUID();
      const response = await hub.dispatch(id, { call_id: callId, scope: 'updater',
        principal: { authenticated: true, kind: 'local_agent' } }, 'diagnostics.request');
      if (response.error) return failure(id, response.error, response.error === 'device_timeout' ? 504 : response.error === 'capability_unavailable' ? 426 : 503);
      if (hub.live(id) !== conn || !ready(conn) || JSON.stringify(conn.pause) !== pause) return failure(id, 'diagnostics_connection_changed');
      const result = response.result;
      if (result?.status !== 'ok') {
        const code = pick(result?.error?.code, ['paused', 'client_upgrading', 'connection_expired', 'bad_request', 'diagnostics_unavailable', 'diagnostics_revoked', 'unsupported_capability']) || 'diagnostics_unavailable';
        return failure(id, code, 403);
      }
      const diagnostics = safeUpdaterDiagnostics(result.diagnostics);
      if (!diagnostics) return failure(id, 'invalid_diagnostics_result', 502);
      return { device_id: id, status_code: 200, body: { status: 'ok', call_id: callId, read_only: true, diagnostics } };
    } finally { pending.delete(id); }
  };
}
