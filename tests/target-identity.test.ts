import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_IDENTITY_HEADER,
  evaluateTargetIdentity,
  identityHeaderOf,
  probeTargetIdentity,
  resolveIdentityProbeUrl,
  type FetchLike,
  type TargetIdentityReport,
} from '../scripts/verify-target-identity.ts';
import { readYAML, sha256File, type BugPacket } from '../scripts/lib.ts';

const packetPath = 'examples/store-STO-190-fast/bug-packet.yaml';
const packet = readYAML<BugPacket>(packetPath);
const env: NodeJS.ProcessEnv = {
  STORE_E2E_BASE_URL: 'https://store-staging.internal',
  STORE_E2E_ALLOWED_HOSTS: 'store-staging.internal,other-staging.internal',
};

function responder(headers: Record<string, string>, status = 200): FetchLike {
  return async () => new Response(null, { status, headers });
}

function report(overrides: Partial<TargetIdentityReport> = {}): TargetIdentityReport {
  return {
    computed_by: 'verify-target-identity.ts',
    generated_at: '2026-07-18T00:00:00.000Z',
    packet: packetPath,
    packet_sha256: sha256File(packetPath),
    target_system: packet.environment.target_system,
    base_url_env: packet.environment.base_url_env,
    origin: 'https://store-staging.internal',
    identity_header: DEFAULT_IDENTITY_HEADER,
    expected_environment_id: packet.environment.expected_environment_id,
    observed_environment_id: packet.environment.expected_environment_id,
    http_status: 200,
    ok: true,
    reasons: [],
    ...overrides,
  };
}

test('未声明时使用默认环境指纹 header', () => {
  assert.equal(identityHeaderOf(packet), DEFAULT_IDENTITY_HEADER);
});

test('候选 base URL 走与 Oracle 相同的 allowlist 与 production 守卫', () => {
  assert.equal(resolveIdentityProbeUrl(packet, env).origin, 'https://store-staging.internal');
  assert.throws(
    () => resolveIdentityProbeUrl(packet, { ...env, STORE_E2E_BASE_URL: 'https://evil.example' }),
    /allowlist/,
  );
  assert.throws(
    () => resolveIdentityProbeUrl(packet, {
      ...env,
      STORE_E2E_BASE_URL: 'https://store-production.internal',
      STORE_E2E_ALLOWED_HOSTS: 'store-production.internal',
    }),
    /production/,
  );
  assert.throws(() => resolveIdentityProbeUrl(packet, { ...env, STORE_E2E_ALLOWED_HOSTS: '' }), /allowlist/);
  assert.throws(() => resolveIdentityProbeUrl(packet, { ...env, STORE_E2E_BASE_URL: '' }), /base URL/);
});

test('identity_probe_path 不得越过允许 origin', () => {
  const escaped: BugPacket = {
    ...packet,
    environment: { ...packet.environment, identity_probe_path: '//other-staging.internal/x' },
  };
  assert.throws(() => resolveIdentityProbeUrl(escaped, env), /origin/);
});

test('指纹一致时判定通过，非 2xx 同样算有效身份证明', async () => {
  const ok = await probeTargetIdentity(packet, packetPath, env,
    responder({ [DEFAULT_IDENTITY_HEADER]: 'store-staging' }, 401));
  assert.equal(ok.ok, true);
  assert.equal(ok.http_status, 401);
  assert.equal(ok.observed_environment_id, 'store-staging');
});

test('打得通但打错系统必须判定失败', async () => {
  const wrong = await probeTargetIdentity(packet, packetPath, env,
    responder({ [DEFAULT_IDENTITY_HEADER]: 'store-staging-docker' }));
  assert.equal(wrong.ok, false);
  assert.match(wrong.reasons.join('|'), /打错系统/);
});

test('对端不返回指纹视为身份不明', async () => {
  const missing = await probeTargetIdentity(packet, packetPath, env, responder({}));
  assert.equal(missing.ok, false);
  assert.equal(missing.observed_environment_id, null);
});

test('探测异常（重定向/超时/DNS）一律 fail closed', async () => {
  const failed = await probeTargetIdentity(packet, packetPath, env, async () => {
    throw new Error('unexpected redirect');
  });
  assert.equal(failed.ok, false);
  assert.match(failed.reasons.join('|'), /无法确认对端身份/);
});

test('身份探测不得携带凭据', async () => {
  let seen: RequestInit | undefined;
  await probeTargetIdentity(packet, packetPath, env, async (_url, init) => {
    seen = init;
    return new Response(null, { status: 200, headers: { [DEFAULT_IDENTITY_HEADER]: 'store-staging' } });
  });
  const headers = (seen?.headers ?? {}) as Record<string, string>;
  assert.equal(seen?.method, 'GET');
  assert.equal(seen?.redirect, 'error');
  assert.equal(Object.keys(headers).some((key) => /authorization|cookie/i.test(key)), false);
});

test('交叉校验：缺产物、错栈、自报 ok、跨 Packet 复用全部拒绝', () => {
  assert.equal(evaluateTargetIdentity(packet, packetPath, report()).ok, true);
  assert.equal(evaluateTargetIdentity(packet, packetPath, undefined).ok, false);
  assert.equal(evaluateTargetIdentity(packet, packetPath, report({ ok: false })).ok, false);
  // 自报 ok:true 但观测值是另一套栈 —— 只信观测值。
  const spoofed = evaluateTargetIdentity(packet, packetPath,
    report({ observed_environment_id: 'store-staging-docker' }));
  assert.equal(spoofed.ok, false);
  assert.match(spoofed.reasons.join('|'), /环境指纹/);
  assert.equal(
    evaluateTargetIdentity(packet, packetPath, report({ packet_sha256: '0'.repeat(64) })).ok,
    false,
  );
  assert.equal(
    evaluateTargetIdentity(packet, packetPath, report({ base_url_env: 'CRM_E2E_BASE_URL' })).ok,
    false,
  );
  assert.equal(
    evaluateTargetIdentity(packet, packetPath, report({ target_system: 'fesun-platform' })).ok,
    false,
  );
  assert.equal(
    evaluateTargetIdentity(packet, packetPath, report({ identity_header: 'x-other' })).ok,
    false,
  );
  assert.equal(
    evaluateTargetIdentity(packet, packetPath, report({ computed_by: 'attacker' as never })).ok,
    false,
  );
});
