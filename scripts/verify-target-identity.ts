/**
 * Trusted target identity gate.
 *
 * "打得通" != "打对了"。Reachability proves a socket answered; it does not prove which
 * system answered. Every other collector in this kernel stamps `provenance.environment_id`
 * from QC_ENVIRONMENT_ID (a caller-supplied declaration) and evidence-gate then compares it
 * against `packet.environment.expected_environment_id` (a packet-supplied declaration).
 * Declaration vs declaration is a tautology: it stays green even when the whole run measured
 * a different, look-alike stack.
 *
 * This gate is the only place the target's identity is OBSERVED on the wire. It resolves the
 * same base URL the candidate suite uses, runs it through the shared allowlist / production
 * guard, and reads the environment fingerprint header off a real response. evidence-gate then
 * binds every evidence event to this observation instead of to the declaration.
 *
 * The probe is unauthenticated on purpose: "who are you" must be answerable without
 * credentials, and credentials must never be offered to a host we have not yet identified.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readYAML, sha256File, type BugPacket, type GateResult } from './lib.ts';
import { validateProbeTarget } from './collect-oracle-evidence.ts';

export const DEFAULT_IDENTITY_HEADER = 'x-fesun-environment';
export const IDENTITY_REPORT_PATH = 'artifacts/target-identity.json';
const PROBE_TIMEOUT_MS = 15_000;

export interface TargetIdentityReport {
  computed_by: 'verify-target-identity.ts';
  generated_at: string;
  packet: string;
  packet_sha256: string;
  target_system: string;
  base_url_env: string;
  origin: string;
  identity_header: string;
  expected_environment_id: string;
  observed_environment_id: string | null;
  http_status: number | null;
  ok: boolean;
  reasons: string[];
}

export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

function arg(flag: string): string | undefined {
  const args = process.argv.slice(2);
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

export function identityHeaderOf(packet: BugPacket): string {
  return packet.environment.environment_id_header ?? DEFAULT_IDENTITY_HEADER;
}

/** Resolve the candidate base URL through the same allowlist/production guard as the Oracle. */
export function resolveIdentityProbeUrl(packet: BugPacket, env: NodeJS.ProcessEnv): URL {
  const rawAllowed = env[packet.environment.allowed_hosts_env];
  if (!rawAllowed) throw new Error(`缺 allowlist 环境变量 ${packet.environment.allowed_hosts_env}`);
  const allowedHosts = rawAllowed.split(',').map((host) => host.trim()).filter(Boolean);
  if (!allowedHosts.length) throw new Error(`${packet.environment.allowed_hosts_env} 为空，拒绝无边界探测`);
  const rawBase = env[packet.environment.base_url_env];
  if (!rawBase) throw new Error(`缺 base URL 环境变量 ${packet.environment.base_url_env}`);
  const base = validateProbeTarget(rawBase, allowedHosts);
  const probePath = packet.environment.identity_probe_path ?? '/';
  if (!probePath.startsWith('/')) throw new Error('identity_probe_path 必须是以 / 开头的相对路径');
  const url = new URL(probePath, base);
  if (url.origin !== base.origin || !allowedHosts.includes(url.hostname)) {
    throw new Error('identity probe URL 越过允许 origin');
  }
  return url;
}

export async function probeTargetIdentity(
  packet: BugPacket,
  packetPath: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<TargetIdentityReport> {
  const identityHeader = identityHeaderOf(packet);
  const report: TargetIdentityReport = {
    computed_by: 'verify-target-identity.ts',
    generated_at: new Date().toISOString(),
    packet: packetPath,
    packet_sha256: sha256File(packetPath),
    target_system: packet.environment.target_system,
    base_url_env: packet.environment.base_url_env,
    origin: '',
    identity_header: identityHeader,
    expected_environment_id: packet.environment.expected_environment_id,
    observed_environment_id: null,
    http_status: null,
    ok: false,
    reasons: [],
  };

  let url: URL;
  try {
    url = resolveIdentityProbeUrl(packet, env);
    report.origin = url.origin;
  } catch (error) {
    report.reasons.push((error as Error).message);
    return report;
  }

  try {
    // No credentials: identity must be provable before we trust the host with anything.
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: '*/*' },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    report.http_status = response.status;
    report.observed_environment_id = response.headers.get(identityHeader);
  } catch (error) {
    // A redirect, DNS failure or timeout all mean the responder was never identified.
    report.reasons.push(`identity probe 失败，无法确认对端身份: ${(error as Error).message}`);
    return report;
  }

  // Any HTTP status is acceptable — a 401/404 from the right stack still proves identity.
  // A missing fingerprint is not: an unlabelled responder is exactly the look-alike case.
  if (report.observed_environment_id === null) {
    report.reasons.push(
      `${report.origin} 未返回 ${identityHeader}，无法证明它就是 ${report.expected_environment_id}`,
    );
  } else if (report.observed_environment_id !== report.expected_environment_id) {
    report.reasons.push(
      `打得通但打错系统：期望 ${report.expected_environment_id}，实际 ${report.observed_environment_id}（${report.origin}）`,
    );
  }
  report.ok = report.reasons.length === 0;
  return report;
}

/**
 * Cross-check a stored identity observation against the Packet under judgement.
 * Binding on packet_sha256 stops a proof captured for one Packet being replayed for another.
 */
export function evaluateTargetIdentity(
  packet: BugPacket,
  packetPath: string,
  report: TargetIdentityReport | undefined,
): GateResult {
  const reasons: string[] = [];
  if (!report) {
    return { ok: false, reasons: ['缺 target-identity 观测产物，无法证明测的是目标系统'] };
  }
  if (report.computed_by !== 'verify-target-identity.ts') {
    reasons.push('target-identity 产物不是由受保护采集器生成');
  }
  if (report.ok !== true) {
    reasons.push(...(report.reasons.length ? report.reasons : ['target-identity 观测未通过']));
  }
  if (report.packet_sha256 !== sha256File(packetPath)) {
    reasons.push('target-identity 观测对应的 Packet 已变化，拒绝跨 Packet 复用身份证明');
  }
  if (report.base_url_env !== packet.environment.base_url_env) {
    reasons.push('target-identity 观测的 base_url_env 与 Packet 声明不一致');
  }
  if (report.identity_header !== identityHeaderOf(packet)) {
    reasons.push('target-identity 观测使用的指纹 header 与 Packet 声明不一致');
  }
  if (report.target_system !== packet.environment.target_system) {
    reasons.push('target-identity 观测的 target_system 与 Packet 声明不一致');
  }
  if (report.observed_environment_id !== packet.environment.expected_environment_id) {
    reasons.push(
      `观测到的环境指纹 ${report.observed_environment_id ?? 'missing'} != Packet 期望 ${packet.environment.expected_environment_id}`,
    );
  }
  return { ok: reasons.length === 0, reasons };
}

async function main(): Promise<void> {
  const packetPath = arg('--packet');
  if (!packetPath) throw new Error('缺 --packet');
  const report = await probeTargetIdentity(readYAML<BugPacket>(packetPath), packetPath);
  mkdirSync('artifacts', { recursive: true });
  writeFileSync(IDENTITY_REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error((error as Error).message); process.exit(1); });
}
