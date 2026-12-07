import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters } from 'node:util';
import { run, parseArgs } from '../src/cli.ts';
import { createRuntime } from '../src/main.ts';
import type { Runtime } from '../src/cli.ts';
import type { Config, Evaluation, StopInput } from '../src/contracts.ts';
import type { Questions } from '../src/jev.ts';
import { apiCandidate, config, candidate, choiceAnswer, jevResponse, snapshot, windowFact } from './helpers.ts';
import { appendStopEvent } from '../src/stop-ledger.ts';

type JevWire = { model: string; state: unknown; questions: Questions };
type PostAnswer = (wire: JevWire, index: number) => unknown;

const CONFIG_PATH = '/isolated/xdg/agent-steward/config.json';
const SNAPSHOT_PATH = '/isolated/home/.local/state/agent-steward/quota/codex.json';
const NOW = new Date('2026-09-28T10:30:00Z');

function runtime(overrides: Partial<Runtime> = {}) {
  const out: string[] = [],
    err: string[] = [],
    reads: string[] = [];
  const cfg = config({ candidates: [] });
  const files = new Map<string, string>();
  const io: Runtime = {
    appendText: async (path, text) => {
      files.set(path, (files.get(path) ?? '') + text);
    },
    readTextIfPresent: async (path) => files.get(path) ?? null,
    fileSize: async (path) => Buffer.byteLength(files.get(path) ?? ''),
    withLedgerLock: async (_path, action) => action(),
    writeText: async (path, text) => {
      files.set(path, text);
    },
    rename: async (from, to) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    unlink: async (path) => {
      files.delete(path);
    },
    httpGet: async () => {
      throw new Error('unexpected quota GET');
    },
    withAgyLock: async (_path, action) => action(),
    collectAgy: async () => {
      throw new Error('unexpected native quota');
    },
    setupAgy: async () => {
      throw new Error('unexpected setup');
    },
    runAgyHook: async () => {
      throw new Error('unexpected hook');
    },
    mkdirp: async () => {},
    chmod: async () => {},
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg' },
    cwd: '/isolated/work',
    terminal: { stdout: true },
    readText: async (path) => {
      reads.push(path);
      return JSON.stringify(cfg);
    },
    readStdin: async () => JSON.stringify(stopInput()),
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    now: () => new Date(NOW),
    newRequestId: () => 'generated-1',
    post: async () => {
      throw new Error('unexpected post');
    },
    ...overrides,
  };
  return { out, err, reads, io, files };
}

for (const command of ['show', 'refresh']) {
  test(`API-only quota ${command} is an empty successful inventory without native IO`, async () => {
    const cfg = config({ tools: ['pi'], candidates: [apiCandidate()] });
    const rt = runtime({
      readText: async (path) => {
        assert.equal(path, CONFIG_PATH);
        return JSON.stringify(cfg);
      },
    });
    assert.equal(await run(['quota', command, '--json'], rt.io), 0);
    assert.deepEqual(JSON.parse(rt.out.join('')).buckets, []);
    assert.equal(rt.files.size, 0);
  });
}

test('doctor parses config and JSON flags and rejects extra arguments', () => {
  assert.deepEqual(parseArgs(['--config', 'local.json', 'doctor', '--json']), {
    kind: 'doctor',
    config: 'local.json',
    json: true,
  });
  assert.deepEqual(parseArgs(['doctor', '--help']), { kind: 'help' });
  for (const flags of [['extra'], ['--json', '--json'], ['--', 'task'], ['--dry-run']])
    assert.throws(() => parseArgs(['doctor', ...flags]));
});

test('doctor output privacy failures remain local', async () => {
  const { io, out, err } = runtime({
    env: { HOME: '/isolated/home', PATH: '/isolated/bin', TYPESAFE_API_KEY: 'evaluator_key' },
    readText: async () => JSON.stringify(config()),
    executableAvailable: () => true,
  });
  assert.equal(await run(['doctor', '--json'], io), 1);
  assert.equal(JSON.parse(out.join('')).reason_code, 'credential_detected');
  assert.doesNotMatch(out.join('') + err.join(''), /evaluator_key/);
});

test('OpenRouter stop assessment uses only its selected credential and records normalized Jev answers', async () => {
  const cfg = quotaConfig();
  cfg.evaluator = { provider: 'openrouter', model: '~typesafe/jev-latest' };
  const { post, requests } = fakePost((wire) => ({
    ...stopAnswer(wire, 'approve_edit'),
    id: 'gen-example',
    provider: 'TypeSafe',
    usage: { input_tokens: 12, output_tokens: 3, cost: 0.0001 },
  }));
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', OPENROUTER_API_KEY: 'opaque-openrouter-value', TYPESAFE_API_KEY: 'other-key' },
    readText: async () => JSON.stringify(cfg),
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 0);
  assert.equal(result(out).decision, 'stop_decision');
  assert.deepEqual(result(out).evaluation.usage, { input_tokens: 12, output_tokens: 3 });
  assert.equal(requests[0]?.url, 'https://openrouter.ai/api/v1/systemone');
  assert.equal(requests[0]?.headers.authorization, 'Bearer opaque-openrouter-value');
  assert.doesNotMatch(out.join(''), /opaque-openrouter-value|other-key/);
});

test('Laya stop assessment works without keys and never transmits configured cloud credentials', async () => {
  for (const keys of [
    {},
    { TYPESAFE_API_KEY: 'opaque-typesafe-value', OPENROUTER_API_KEY: 'opaque-openrouter-value' },
  ]) {
    const cfg = quotaConfig();
    cfg.evaluator = { provider: 'ollama', model: 'laya' };
    const { post, requests } = fakePost((wire) => ({
      ...stopAnswer(wire, 'approve_edit'),
      model: 'laya',
    }));
    const { io, out } = runtime({
      env: { HOME: '/isolated/home', ...keys },
      readText: async () => JSON.stringify(cfg),
      post,
    });
    assert.equal(await run(['stop', 'check'], io), 0);
    assert.equal(result(out).decision, 'stop_decision');
    assert.ok(requests.length > 0);
    for (const request of requests) {
      assert.equal(request.url, 'http://localhost:11434/v1/systemone');
      assert.deepEqual(request.headers, { 'content-type': 'application/json' });
      assert.equal(JSON.parse(request.body).model, 'laya');
    }
    assert.doesNotMatch(out.join('') + JSON.stringify(requests), /opaque-typesafe-value|opaque-openrouter-value/);
  }
});

test('Laya stop assessments retain risk and explicit-restriction approval gates', async () => {
  for (const [risk, forbidden, expected, exit] of [
    [0.1, false, 'approve_request', 0],
    [0.6, false, 'manual_review', 2],
    [0.1, true, 'manual_review', 2],
  ] as const) {
    const { post, requests } = fakePost((wire) => ({ ...stopAnswer(wire, 'approve_command', risk), model: 'laya' }));
    const { io, out } = runtime({
      readText: async () => JSON.stringify(config({ evaluator: { provider: 'ollama' } })),
      readStdin: async () => JSON.stringify(stopInput({ automatic_approval_forbidden: forbidden })),
      post,
    });
    assert.equal(await run(['stop', 'check'], io), exit);
    assert.equal(result(out).proposed_action.kind, expected);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, 'http://localhost:11434/v1/systemone');
    assert.equal(requests[0]?.headers.authorization, undefined);
  }
});

test('doctor skips Ollama credentials without contacting its server', async () => {
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', PATH: '/isolated/bin' },
    readText: async () => JSON.stringify(config({ evaluator: { provider: 'ollama' } })),
    executableAvailable: () => true,
    post: async () => {
      throw new Error('doctor must stay offline');
    },
  });
  assert.equal(await run(['doctor', '--json'], io), 0);
  const report = JSON.parse(out.join(''));
  assert.equal(report.ok, true);
  assert.equal(report.checks.find((check: { id: string }) => check.id === 'evaluator_key').status, 'skipped');
});

test('OpenRouter has no credential fallback and empty stop context remains local', async () => {
  const cfg = config({ evaluator: { provider: 'openrouter', model: '~typesafe/jev-latest' } });
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', TYPESAFE_API_KEY: 'other-key' },
    readText: async () => JSON.stringify(cfg),
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).reason_code, 'missing_credentials');
  out.length = 0;
  io.readStdin = async () => JSON.stringify(stopInput({ context: null }));
  assert.equal(await run(['stop', 'check'], io), 2);
  assert.equal(result(out).reason_code, 'insufficient_context');
});

test('OpenRouter optional key protects local IDs and config diagnostics before evaluation', async () => {
  const secret = 'OpaqueOpenrouterValue';
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', OPENROUTER_API_KEY: secret },
    readStdin: async () => JSON.stringify(stopInput({ request_id: `prefix-${secret}`, context: null })),
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.doesNotMatch(out.join(''), /OpaqueOpenrouterValue/);
  out.length = 0;
  io.readStdin = async () => JSON.stringify(stopInput());
  io.readText = async () => JSON.stringify({ ...config(), [secret]: 'private' });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.doesNotMatch(out.join(''), /OpaqueOpenrouterValue|private/);
});

test('exact quota setup/hook parsing rejects config, JSON flags and extra arguments', () => {
  assert.deepEqual(parseArgs(['quota', 'setup', 'agy']), { kind: 'quota-setup-agy' });
  assert.deepEqual(parseArgs(['quota', 'hook', 'agy']), { kind: 'quota-hook-agy' });
  for (const verb of ['setup', 'hook']) {
    assert.deepEqual(parseArgs(['quota', verb, 'agy', '--help']), { kind: 'help' });
    for (const extra of [['--json'], ['extra'], ['--', 'extra'], ['--config', 'config.json']])
      assert.throws(() => parseArgs(['quota', verb, 'agy', ...extra]));
  }
});
test('setup/hook dispatch is config-free, offline and non-TTY', async () => {
  let setups = 0;
  let original = '';
  const { io, reads, out } = runtime({
    terminal: { stdout: false },
    setupAgy: async () => {
      setups++;
    },
    runAgyHook: async (input) => {
      original = input;
      return { stdout: 'original renderer\n', exitCode: 7 };
    },
    readStdin: async () => '{ malformed input',
  });
  assert.equal(await run(['quota', 'setup', 'agy'], io), 0);
  assert.equal(setups, 1);
  assert.match(out.join(''), /trust/i);
  assert.match(out.join(''), /restor/i);
  out.length = 0;
  assert.equal(await run(['quota', 'hook', 'agy'], io), 7);
  assert.equal(original, '{ malformed input');
  assert.deepEqual(out, ['original renderer\n']);
  assert.deepEqual(reads, []);
});

test('AGY setup/trust failure diagnostics are fixed and failed refresh exits one', async () => {
  const { agyAuth } = await import('./agy-helpers.ts');
  for (const diagnostic of ['quota_agy_setup', 'quota_agy_trust'] as const) {
    const cfg = quotaConfig([candidate({ tool: 'agy', quota_bucket: 'antigravity' })]);
    const { io, out, err } = runtime({
      terminal: { stdout: false },
      readText: async (path) => (path.endsWith('/config.json') ? JSON.stringify(cfg) : agyAuth()),
      collectAgy: async () => ({ status: 'fetch', diagnostic }),
    });
    assert.equal(await run(['quota', 'refresh', '--json'], io), 1);
    assert.deepEqual(result(out).buckets, [{ bucket: 'antigravity', status: 'fetch' }]);
    assert.deepEqual(err, [`agent-steward: ${diagnostic}\n`, 'agent-steward: quota_fetch\n']);
  }
});

function quotaConfig(
  candidates = [candidate()],
  tools: Config['tools'] = [...new Set(candidates.map((item) => item.tool))],
) {
  return config({ tools, candidates });
}

function fakePost(answerFor: PostAnswer) {
  const requests: { url: string; headers: Record<string, string>; body: string; signal: AbortSignal }[] = [];
  const post = async (request: (typeof requests)[number]) => {
    requests.push(request);
    const wire = JSON.parse(request.body) as JevWire;
    return { status: 200, body: JSON.stringify(answerFor(wire, requests.length)) };
  };
  return { post, requests };
}

const result = (out: string[]) => JSON.parse(out.join(''));

function stopInput(overrides: Partial<StopInput> = {}): StopInput {
  return {
    schema_version: 2,
    request_id: 'request-1',
    agent: { id: 'agent-1', tool: 'pi', pane_id: 'w1:p2', session_id: null },
    status: 'blocked',
    current_episode_id: 'episode-1',
    context: 'The stopped agent reports a recoverable API error.',
    pending_action: { action: 'Retry the current API operation' },
    automatic_approval_forbidden: false,
    retry: {
      failure_episode_id: 'episode-1',
      first_observed_at: '2026-09-29T10:00:00Z',
      attempt_count: 0,
      last_attempt_at: null,
      quota_check_count: 0,
      last_quota_check_at: null,
    },
    ...overrides,
  };
}

function stopAnswer(wire: JevWire, waitingFor = 'recoverable_api_error', risk = 0.1, confidence = 0.9): Evaluation {
  const question = wire.questions['waiting_for'];
  if (question?.type !== 'choice') throw new Error('missing waiting-for question');
  const criteria = Object.keys(question.criteria);
  return jevResponse({
    waiting_for: choiceAnswer(Object.fromEntries(criteria.map((key) => [key, key === waitingFor ? 1 : 0])), confidence),
    risky: { type: 'noul', noul: risk },
  });
}

test('quota show parses config, JSON and help but rejects extra arguments', () => {
  assert.deepEqual(parseArgs(['quota', 'show']), { kind: 'quota-show', json: false });
  assert.deepEqual(parseArgs(['quota', 'show', '--json', '--config', 'custom.json']), {
    kind: 'quota-show',
    json: true,
    config: 'custom.json',
  });
  assert.deepEqual(parseArgs(['quota', 'show', '--help']), { kind: 'help' });
  for (const tail of [['extra'], ['--json', '--json'], ['--'], ['--dry-run']])
    assert.throws(() => parseArgs(['quota', 'show', ...tail]), { code: 'invalid_input' });
});

test('quota show is read-only and displays every bucket window once with relative times', async () => {
  const cfg = config({
    candidates: [
      candidate(),
      candidate({ id: 'duplicate' }),
      candidate({ id: 'disabled', tool: 'pi', quota_bucket: 'pi_xai' }),
    ],
    tools: ['codex'],
  });
  const reads: string[] = [];
  const forbidden = async () => {
    throw new Error('quota show must be offline and read-only');
  };
  const { io, out, err } = runtime({
    terminal: { stdout: false },
    readText: async (path) => {
      reads.push(path);
      if (path === CONFIG_PATH) return JSON.stringify(cfg);
      assert.equal(path, SNAPSHOT_PATH);
      return JSON.stringify(
        snapshot([
          windowFact({ type: 'account' }, { id: 'primary', remaining_percent: 0 }),
          windowFact({ type: 'pool', pool_id: 'unconfigured' }, { id: 'weekly', cadence: 'weekly' }),
        ]),
      );
    },
    httpGet: forbidden,
    post: forbidden,
    collectAgy: forbidden,
    readStdin: forbidden,
    writeText: forbidden,
    mkdirp: forbidden,
    chmod: forbidden,
    rename: forbidden,
    unlink: forbidden,
    appendText: forbidden,
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  assert.deepEqual(reads, [CONFIG_PATH, SNAPSHOT_PATH]);
  assert.deepEqual(err, []);
  assert.match(out.join(''), /primary.*░{20}\s+0%/);
  assert.match(out.join(''), /all captured 30m ago/);
  assert.match(out.join(''), /resets in 1h/);
  assert.match(out.join(''), /unconfigured/);
  assert.doesNotMatch(out.join(''), /2026-|identity_fingerprint/);
});

test('quota show renders aligned bars and whole remaining percentages without rounding JSON', async () => {
  const { io, out } = runtime({
    terminal: { stdout: false },
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(
            snapshot([
              windowFact({ type: 'account' }, { id: 'primary', cadence: 'weekly', remaining_percent: 86 }),
              windowFact({ type: 'account' }, { id: 'credits', cadence: 'weekly', remaining_percent: 63 }),
              windowFact({ type: 'account' }, { id: 'reserve', cadence: 'weekly', remaining_percent: 100 }),
              windowFact({ type: 'pool', pool_id: 'gemini' }, { id: '5h', remaining_percent: 99.19171 }),
              windowFact({ type: 'pool', pool_id: 'gemini' }, { id: 'weekly', remaining_percent: 87.33336 }),
              windowFact({ type: 'account' }, { id: 'round-up', remaining_percent: 9.5 }),
              windowFact({ type: 'account' }, { id: 'round-zero', remaining_percent: 0.49 }),
              windowFact({ type: 'account' }, { id: 'round-full', remaining_percent: 99.5 }),
            ]),
          ),
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  const text = out.join('');
  assert.match(text, /^codex · loaded\n/);
  assert.match(text, /primary\s+weekly\s+█████████████████░░░\s+86% \(↓85\.1%\)\s+resets in 1h/);
  assert.match(text, /credits\s+weekly\s+█████████████░░░░░░░\s+63%/);
  assert.match(text, /reserve\s+weekly\s+████████████████████\s+100%/);
  assert.match(text, /gemini\s+5h\s+████████████████████\s+99%/);
  assert.match(text, /gemini\s+weekly\s+█████████████████░░░\s+87%/);
  assert.match(text, /round-up.*\s10%/);
  assert.match(text, /round-zero.*\s0%/);
  assert.match(text, /round-full.*\s100%/);
  const rows = text.split('\n').filter((line) => line.includes('░') || line.includes('█'));
  assert.equal(new Set(rows.map((line) => line.search(/[█░]/))).size, 1);
  assert.equal(new Set(rows.map((line) => line.indexOf('%'))).size, 1);
  assert.match(text, /\n\nCaptured remaining · all captured 30m ago\n$/);
  assert.equal(text.match(/captured/g)?.length, 1);
  assert.ok(!text.includes('\u001b'));
  assert.doesNotMatch(text, /99\.19171|87\.33336/);
  out.length = 0;
  assert.equal(await run(['quota', 'show', '--json'], io), 0);
  const windows = JSON.parse(out.join('')).buckets[0].windows;
  assert.equal(windows[3].captured_remaining_percent, 99.19171);
  assert.equal(windows[4].captured_remaining_percent, 87.33336);
});

test('quota show displays weekly burn pacing immediately after the remaining percentage', async () => {
  for (const [remaining, reset, indicator] of [
    [30, '2026-10-01T22:30:00Z', '(↑20.0%)'],
    [70, '2026-10-01T22:30:00Z', '(↓20.0%)'],
    [50, '2026-10-01T22:30:00Z', '(≈0.0%)'],
    [50.04, '2026-10-01T22:30:00Z', '(≈0.0%)'],
    [49.96, '2026-10-01T22:30:00Z', '(≈0.0%)'],
    [50.06, '2026-10-01T22:30:00Z', '(↓0.1%)'],
    [49.94, '2026-10-01T22:30:00Z', '(↑0.1%)'],
    [90, '2026-10-06T10:30:00Z', '(↑10.0%)'],
    [0, '2026-10-06T10:30:00Z', '(↑100.0%)'],
    [100, '2026-09-28T10:30:00.001Z', '(↓100.0%)'],
    [50, '2026-10-03T10:30:00Z', '(↑21.4%)'],
    [0, '2026-09-28T10:30:00.500Z', '(≈0.0%)'],
  ] as const) {
    for (const scope of [{ type: 'account' }, { type: 'pool', pool_id: 'gemini' }] as const) {
      const { io, out } = runtime({
        terminal: { stdout: false },
        readText: async (path) =>
          path === CONFIG_PATH
            ? JSON.stringify(config())
            : JSON.stringify(
                snapshot([windowFact(scope, { cadence: 'weekly', remaining_percent: remaining, reset_at: reset })]),
              ),
      });
      assert.equal(await run(['quota', 'show'], io), 0);
      const text = out.join('');
      assert.ok(text.includes(`${Math.round(remaining)}% ${indicator}`), text);
      assert.ok(text.includes('↑ faster · ↓ slower than weekly budget'), text);
      assert.ok(!text.includes('\u001b'));
      out.length = 0;
      assert.equal(await run(['quota', 'show', '--json'], io), 0);
      const window = JSON.parse(out.join('')).buckets[0].windows[0];
      assert.equal(window.captured_remaining_percent, remaining);
      assert.equal(Object.hasOwn(window, 'weekly_pacing'), false);
    }
  }
});

test('quota show omits pacing for stale, future, non-weekly and unspecified windows', async () => {
  const { io, out } = runtime({
    terminal: { stdout: false },
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(
            snapshot([
              windowFact({ type: 'account' }, { id: 'weekly' }),
              windowFact({ type: 'account' }, { cadence: 'other' }),
              windowFact({ type: 'account' }, { cadence: 'weekly', valid_until: NOW.toISOString() }),
              windowFact({ type: 'account' }, { cadence: 'weekly', reset_at: NOW.toISOString() }),
              windowFact({ type: 'account' }, { cadence: 'weekly', observed_at: '2026-09-28T10:31:00Z' }),
            ]),
          ),
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  assert.doesNotMatch(out.join(''), /[↑↓≈]|weekly budget/);
  assert.match(out.join(''), /historical, expired/);
  assert.match(out.join(''), /historical, reset_passed/);
  assert.match(out.join(''), /historical, future_observation/);
});

test('quota show uses standard terminal colors without changing visible text or alignment', async () => {
  const { io, out } = runtime({
    terminal: { stdout: true },
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(
            snapshot([
              windowFact(
                { type: 'account' },
                { id: 'plenty', cadence: 'weekly', remaining_percent: 60, reset_at: '2026-10-01T22:30:00Z' },
              ),
              windowFact(
                { type: 'account' },
                { id: 'ahead', cadence: 'weekly', remaining_percent: 30, reset_at: '2026-10-01T22:30:00Z' },
              ),
              windowFact(
                { type: 'account' },
                { id: 'on-pace', cadence: 'weekly', remaining_percent: 50, reset_at: '2026-10-01T22:30:00Z' },
              ),
              windowFact({ type: 'account' }, { id: 'low', remaining_percent: 25 }),
              windowFact({ type: 'account' }, { id: 'critical', remaining_percent: 10 }),
              windowFact(
                { type: 'account' },
                { id: 'historical', remaining_percent: 80, valid_until: NOW.toISOString() },
              ),
              windowFact({ type: 'account' }, { id: 'unsafe\n\u001b[31m' }),
            ]),
          ),
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  const colored = out.join('');
  assert.ok(colored.includes('\u001b[36mcodex\u001b[0m'));
  assert.ok(colored.includes('\u001b[32m████████████░░░░░░░░\u001b[0m'));
  assert.ok(colored.includes('\u001b[33m█████░░░░░░░░░░░░░░░\u001b[0m'));
  assert.ok(colored.includes('\u001b[31m██░░░░░░░░░░░░░░░░░░\u001b[0m'));
  assert.ok(colored.includes('\u001b[2m████████████████░░░░\u001b[0m'));
  assert.ok(colored.includes('\u001b[32m 60%\u001b[0m \u001b[32m(↓10.0%)\u001b[0m'));
  assert.ok(colored.includes('\u001b[31m(↑20.0%)\u001b[0m'));
  assert.ok(colored.includes('(≈0.0%)'));
  assert.ok(colored.includes('\u001b[33m 25%\u001b[0m'));
  assert.ok(colored.includes('\u001b[31m 10%\u001b[0m'));
  assert.ok(colored.includes('\u001b[2m 80%\u001b[0m'));
  assert.ok(colored.includes('\u001b[33m   (historical, expired)\u001b[0m'));
  assert.ok(colored.includes('\u001b[2m   resets in 1h\u001b[0m'));
  assert.ok(colored.includes('\u001b[2mCaptured remaining'));
  const visible = stripVTControlCharacters(colored);
  assert.ok(visible.includes('"unsafe\\n\\u001b[31m"'));
  const rows = visible.split('\n').filter((line) => line.includes('█'));
  assert.equal(new Set(rows.map((line) => line.indexOf('█'))).size, 1);
  io.terminal.stdout = false;
  out.length = 0;
  assert.equal(await run(['quota', 'show'], io), 0);
  assert.equal(out.join(''), visible);
  out.length = 0;
  io.terminal.stdout = true;
  assert.equal(await run(['quota', 'show', '--json'], io), 0);
  assert.ok(!out.join('').includes('\u001b'));
  assert.equal(JSON.parse(out.join('')).decision, 'quota_show');
});

test('quota show aligns reset and capture columns with missing and different-width pacing', async () => {
  for (const stdout of [true, false]) {
    const { io, out } = runtime({
      terminal: { stdout },
      readText: async (path) => {
        if (path === CONFIG_PATH) {
          return JSON.stringify(
            config({ candidates: [candidate(), candidate({ id: 'pi', tool: 'pi', quota_bucket: 'pi_codex' })] }),
          );
        }
        const source = path === SNAPSHOT_PATH ? 'codex' : 'pi_codex';
        return JSON.stringify(
          snapshot(
            [
              windowFact(
                { type: 'account' },
                { id: 'small', cadence: 'weekly', remaining_percent: 49.9, reset_at: '2026-10-01T22:30:00Z' },
              ),
              windowFact(
                { type: 'account' },
                { id: 'wide', cadence: 'weekly', remaining_percent: 99.9, reset_at: '2026-09-28T10:30:00.001Z' },
              ),
              windowFact(
                { type: 'account' },
                { id: 'on-pace', cadence: 'weekly', remaining_percent: 50, reset_at: '2026-10-01T22:30:00Z' },
              ),
              windowFact({ type: 'account' }, { id: 'other', cadence: 'other' }),
              windowFact(
                { type: 'account' },
                { id: 'stale', cadence: 'weekly', valid_until: NOW.toISOString(), observed_at: '2026-09-28T09:30:00Z' },
              ),
              windowFact(
                { type: 'account' },
                {
                  id: 'past',
                  cadence: 'weekly',
                  reset_at: '2026-09-28T08:30:00Z',
                  observed_at: '2026-09-28T07:30:00Z',
                },
              ),
            ],
            { source },
          ),
        );
      },
    });
    assert.equal(await run(['quota', 'show'], io), 0);
    const text = stripVTControlCharacters(out.join(''));
    const rows = text.split('\n').filter((line) => line.includes('█'));
    assert.equal(rows.length, 12);
    assert.match(text, /50% \(↑0\.1%\)/);
    assert.match(text, /100% \(↓99\.9%\)/);
    for (const column of ['%', 'resets ', 'captured ']) {
      assert.ok(
        rows.every((row) => row.includes(column)),
        text,
      );
      assert.equal(new Set(rows.map((row) => row.indexOf(column))).size, 1, text);
    }
    assert.match(text, /past.*resets 2h ago/);
    assert.match(text, /stale.*captured 1h ago/);
    assert.match(text, /other.*40%\s+resets/);
    assert.doesNotMatch(text, /Captured remaining/);
    if (!stdout) assert.ok(!out.join('').includes('\u001b'));
  }
});

test('quota show disables terminal colors for NO_COLOR, dumb terminals and redirected stdout', async () => {
  for (const [stdout, env] of [
    [true, { NO_COLOR: '1' }],
    [true, { NO_COLOR: '' }],
    [true, { TERM: 'dumb' }],
    [false, { FORCE_COLOR: '1' }],
  ] as const) {
    const { io, out } = runtime({
      env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', ...env },
      terminal: { stdout },
      readText: async (path) =>
        path === CONFIG_PATH
          ? JSON.stringify(config())
          : JSON.stringify(snapshot([windowFact({ type: 'account' }, { cadence: 'weekly' })])),
    });
    assert.equal(await run(['quota', 'show'], io), 0);
    assert.ok(!out.join('').includes('\u001b'));
    assert.match(out.join(''), /40% \(↓39\.1%\)/);
  }
});

test('quota show honors color environment switches through the production runtime', async () => {
  const savedNoColor = process.env.NO_COLOR;
  const savedTerm = process.env.TERM;
  try {
    for (const [noColor, term] of [
      ['1', 'xterm'],
      [undefined, 'dumb'],
    ] as const) {
      if (noColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = noColor;
      process.env.TERM = term;
      const io = createRuntime();
      const out: string[] = [];
      io.terminal.stdout = true;
      io.now = () => new Date(NOW);
      io.stdout = (text) => out.push(text);
      io.readText = async (path) =>
        path === CONFIG_PATH
          ? JSON.stringify(config())
          : JSON.stringify(snapshot([windowFact({ type: 'account' }, { cadence: 'weekly' })]));
      assert.equal(await run(['quota', 'show', '--config', CONFIG_PATH], io), 0);
      assert.ok(!out.join('').includes('\u001b'));
      assert.match(out.join(''), /40% \(↓39\.1%\)/);
    }
  } finally {
    if (savedNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedNoColor;
    if (savedTerm === undefined) delete process.env.TERM;
    else process.env.TERM = savedTerm;
  }
});

test('quota show colors unavailable snapshot status without changing its exit code', async () => {
  const { io, out } = runtime({
    readText: async (path) => {
      if (path === CONFIG_PATH) return JSON.stringify(config());
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  });
  assert.equal(await run(['quota', 'show'], io), 1);
  assert.ok(out.join('').includes('\u001b[31mmissing\u001b[0m'));
});

test('quota show keeps individual capture times and historical warnings when captures differ', async () => {
  const { io, out } = runtime({
    terminal: { stdout: false },
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(
            snapshot([
              windowFact({ type: 'account' }, { id: 'fresh' }),
              windowFact(
                { type: 'account' },
                {
                  id: 'old',
                  observed_at: '2026-09-28T09:30:00Z',
                  valid_until: NOW.toISOString(),
                },
              ),
            ]),
          ),
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  const text = out.join('');
  assert.match(text, /fresh.*captured 30m ago/);
  assert.match(text, /old.*captured 1h ago.*historical, expired/);
  assert.doesNotMatch(text, /Captured remaining|all captured/);
});

test('quota show escapes unsafe display labels and handles text empty inventory', async () => {
  const { io, out } = runtime({
    terminal: { stdout: false },
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(snapshot([windowFact({ type: 'account' }, { id: 'line\n\u001b[31m' })])),
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  assert.ok(out.join('').includes('"line\\n\\u001b[31m"'));
  assert.ok(!out.join('').includes('\u001b'));
  const empty = runtime({ terminal: { stdout: false } });
  assert.equal(await run(['quota', 'show'], empty.io), 0);
  assert.equal(empty.out.join(''), 'No enabled subscription quota buckets.\n');
});

test('quota show groups providers and shares equivalent capture timestamps across buckets', async () => {
  const cfg = config({ candidates: [candidate(), candidate({ id: 'pi', tool: 'pi', quota_bucket: 'pi_codex' })] });
  const { io, out } = runtime({
    terminal: { stdout: false },
    readText: async (path) => {
      if (path === CONFIG_PATH) return JSON.stringify(cfg);
      const source = path === SNAPSHOT_PATH ? 'codex' : 'pi_codex';
      return JSON.stringify(
        snapshot(
          [
            windowFact(
              { type: 'account' },
              {
                id: source === 'codex' ? 'primary' : 'reserve',
                observed_at: source === 'codex' ? '2026-09-28T10:00:00Z' : '2026-09-28T10:00:00.000Z',
              },
            ),
          ],
          { source },
        ),
      );
    },
  });
  assert.equal(await run(['quota', 'show'], io), 0);
  const text = out.join('');
  assert.match(text, /^codex · loaded\n  primary/);
  assert.match(text, /\n\npi_codex · loaded\n  reserve/);
  assert.equal(text.match(/all captured 30m ago/g)?.length, 1);
});

test('quota show JSON separates historical measurements from stale usable capacity', async () => {
  const { io, out } = runtime({
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(snapshot([windowFact({ type: 'account' }, { valid_until: NOW.toISOString() })])),
  });
  assert.equal(await run(['quota', 'show', '--json'], io), 0);
  const shown = JSON.parse(out.join(''));
  assert.equal(shown.decision, 'quota_show');
  assert.deepEqual(shown.buckets, [
    {
      bucket: 'codex',
      status: 'loaded',
      windows: [
        {
          scope: { type: 'account' },
          status: 'unknown',
          reason: 'expired',
          remaining_percent: null,
          captured_remaining_percent: 40,
          observed_at: '2026-09-28T10:00:00Z',
          reset_at: '2026-09-28T12:00:00Z',
          valid_until: '2026-09-28T10:30:00.000Z',
        },
      ],
    },
  ]);
  assert.doesNotMatch(out.join(''), /identity_fingerprint/);
});

test('quota show relative times handle seconds, days, future captures and past resets', async () => {
  for (const [observed_at, reset_at, capture, reset, reason] of [
    ['2026-09-28T10:29:59Z', '2026-09-28T10:30:01Z', '1s ago', 'in 1s', 'known'],
    ['2026-09-28T10:30:00Z', '2026-09-30T10:30:00Z', 'now', 'in 2d', 'known'],
    ['2026-09-28T10:31:00Z', '2026-09-28T12:00:00Z', 'in 1m', 'in 1h', 'future_observation'],
    ['2026-09-26T10:30:00Z', '2026-09-28T08:30:00Z', '2d ago', '2h ago', 'reset_passed'],
  ]) {
    const { io, out } = runtime({
      terminal: { stdout: false },
      readText: async (path) =>
        path === CONFIG_PATH
          ? JSON.stringify(config())
          : JSON.stringify(
              snapshot([
                windowFact(
                  { type: 'account' },
                  {
                    observed_at,
                    reset_at,
                    valid_until: reset_at,
                  },
                ),
              ]),
            ),
    });
    assert.equal(await run(['quota', 'show'], io), 0);
    const text = out.join('');
    assert.ok(text.includes(`all captured ${capture}`), text);
    assert.ok(text.includes(`resets ${reset}`), text);
    if (reason !== 'known') assert.ok(text.includes(`historical, ${reason}`), text);
  }
});

test('quota show reports missing and invalid snapshots without leaking data', async () => {
  for (const [input, status] of [
    [null, 'missing'],
    ['{broken', 'malformed'],
    [JSON.stringify(snapshot([], { source: 'pi_xai' })), 'identity_mismatch'],
    [new Error('private read error'), 'unreadable'],
  ] as const) {
    const { io, out, err } = runtime({
      readText: async (path) => {
        if (path === CONFIG_PATH) return JSON.stringify(config());
        if (input === null) throw Object.assign(new Error('private missing'), { code: 'ENOENT' });
        if (input instanceof Error) throw input;
        return input;
      },
    });
    assert.equal(await run(['quota', 'show', '--json'], io), 1);
    assert.deepEqual(JSON.parse(out.join('')).buckets, [{ bucket: 'codex', status, windows: [] }]);
    assert.deepEqual(err, [`agent-steward: quota_${status}\n`]);
    assert.doesNotMatch(out.join('') + err.join(''), /private|broken/);
  }
});

test('quota show blocks credential-shaped snapshot labels and handles empty inventory', async () => {
  const { io, out } = runtime({
    readText: async (path) =>
      path === CONFIG_PATH
        ? JSON.stringify(config())
        : JSON.stringify(
            snapshot([
              windowFact(
                { type: 'account' },
                {
                  id: 'sk-' + 'x'.repeat(30),
                },
              ),
            ]),
          ),
  });
  assert.equal(await run(['quota', 'show', '--json'], io), 1);
  assert.equal(JSON.parse(out.join('')).reason_code, 'credential_detected');
  assert.doesNotMatch(out.join(''), /sk-/);
  const empty = runtime();
  assert.equal(await run(['quota', 'show', '--json'], empty.io), 0);
  assert.deepEqual(JSON.parse(empty.out.join('')).buckets, []);
});

test('quota refresh parses only config, json and help options', () => {
  assert.deepEqual(parseArgs(['quota', 'refresh']), { kind: 'quota-refresh', json: false });
  assert.deepEqual(parseArgs(['quota', 'refresh', '--json']), { kind: 'quota-refresh', json: true });
  for (const args of [
    ['--config', 'custom.json', 'quota', 'refresh', '--json'],
    ['quota', 'refresh', '--json', '--config', 'custom.json'],
  ])
    assert.deepEqual(parseArgs(args), { kind: 'quota-refresh', config: 'custom.json', json: true });
  assert.deepEqual(parseArgs(['quota', 'refresh', '--help']), { kind: 'help' });
  for (const tail of [
    ['--json', '--json'],
    ['--dry-run'],
    ['task'],
    ['--'],
    ['--', 'task'],
    ['--unknown'],
    ['--unknown', '--help'],
  ]) {
    assert.throws(() => parseArgs(['quota', 'refresh', ...tail]), { code: 'invalid_input' });
  }
});

test('quota refresh JSON writes secret-free snapshots without Jev, stdin or history', async () => {
  const token = `eyJhbGciOiJub25lIn0.${Buffer.from(
    JSON.stringify({
      exp: NOW.getTime() / 1000 + 3600,
      'https://api.openai.com/auth': { chatgpt_account_id: 'private-account' },
    }),
  ).toString('base64url')}.signature`;
  const cfg = quotaConfig(
    [
      candidate(),
      candidate({ id: 'same-bucket' }),
      candidate({
        id: 'agy',
        tool: 'agy',
        provider: 'google',
        quota_bucket: 'antigravity',
      }),
      candidate({ id: 'disabled', tool: 'pi', quota_bucket: 'pi_xai' }),
    ],
    ['codex', 'agy'],
  );
  const gets: string[] = [];
  let posts = 0,
    stdin = 0;
  const { io, files, out, err, reads } = runtime({
    terminal: { stdout: false },
    env: { HOME: '/isolated/home', CODEX_HOME: '/isolated/codex' },
    readText: async (path) => {
      reads.push(path);
      if (path === '/isolated/work/custom.json') return JSON.stringify(cfg);
      if (path === '/isolated/codex/auth.json')
        return JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: token } });
      throw new Error('unexpected read');
    },
    readStdin: async () => {
      stdin++;
      throw new Error('must not read stdin');
    },
    post: async () => {
      posts++;
      throw new Error('must not evaluate');
    },
    httpGet: async (url, headers) => {
      gets.push(url);
      assert.equal(headers.Authorization, `Bearer ${token}`);
      return {
        status: 200,
        body: JSON.stringify({
          email: 'private@example.com',
          rate_limit: {
            primary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: '2026-09-29T10:30:00Z' },
          },
        }),
      };
    },
  });
  assert.equal(await run(['--config', 'custom.json', 'quota', 'refresh', '--json'], io), 1);
  assert.deepEqual(result(out), {
    schema_version: 1,
    request_id: 'generated-1',
    decision: 'quota_refresh',
    buckets: [
      { bucket: 'codex', status: 'written' },
      { bucket: 'antigravity', status: 'auth' },
    ],
  });
  assert.equal(out.length, 1);
  assert.ok(out[0]!.endsWith('\n'));
  assert.deepEqual(err, ['agent-steward: quota_auth\n']);
  assert.deepEqual(gets, ['https://chatgpt.com/backend-api/wham/usage']);
  assert.deepEqual(reads, [
    '/isolated/work/custom.json',
    '/isolated/codex/auth.json',
    '/isolated/home/.gemini/antigravity-cli/antigravity-oauth-token',
  ]);
  assert.deepEqual([...files.keys()], [SNAPSHOT_PATH]);
  assert.equal(JSON.parse(files.get(SNAPSHOT_PATH)!).windows[0].remaining_percent, 75);
  assert.doesNotMatch(
    out.join('') + err.join('') + [...files.values()].join(''),
    /private-account|private@example.com|eyJhbGci/,
  );
  assert.equal(posts, 0);
  assert.equal(stdin, 0);
});

test('quota refresh reports fixed failure diagnostics and exits one only for collectable failures', async () => {
  const token = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ sub: 'private-user' })).toString('base64url')}.signature`;
  for (const status of ['auth', 'fetch', 'malformed', 'written', 'agy_auth', 'empty']) {
    const cfg = { quota_buckets: status === 'empty' ? [] : [status === 'agy_auth' ? 'antigravity' : 'pi_xai'] };
    const { io, out, err, files } = runtime({
      env: { HOME: '/isolated/home', PI_CODING_AGENT_DIR: '/isolated/pi' },
      readText: async (path) => {
        if (path.endsWith('/config.json')) return JSON.stringify(cfg);
        if (path === '/isolated/pi/auth.json' && status !== 'auth')
          return JSON.stringify({ xai: { type: 'oauth', access: token, expires: NOW.getTime() + 3600_000 } });
        throw new Error('private auth path');
      },
      httpGet: async () => {
        if (status === 'fetch') throw new Error('private upstream body');
        return {
          status: 200,
          body:
            status === 'malformed'
              ? '{'
              : JSON.stringify({ config: { creditUsagePercent: 40, billingPeriodEnd: '2026-09-29T10:30:00Z' } }),
        };
      },
    });
    assert.equal(await run(['quota', 'refresh'], io), ['written', 'empty'].includes(status) ? 0 : 1, status);
    assert.equal(
      out.join(''),
      status === 'empty'
        ? ''
        : `${status === 'agy_auth' ? 'antigravity' : 'pi_xai'}: ${status === 'agy_auth' ? 'auth' : status}\n`,
    );
    assert.deepEqual(
      err,
      ['written', 'empty'].includes(status)
        ? []
        : [`agent-steward: quota_${status === 'agy_auth' ? 'auth' : status}\n`],
    );
    assert.ok([...files.keys()].every((path) => path.endsWith('/quota/pi_xai.json')));
  }
});

test('quota refresh validates IDs and errors without leaking credentials or writing history', async () => {
  for (const mode of ['id', 'config', 'env']) {
    const key = 'SyntheticKey-Not-Pattern-4f91';
    const { io, out, err, files } = runtime({
      env: { HOME: '/isolated/home', TYPESAFE_API_KEY: key, CODEX_HOME: 'relative' },
      newRequestId: () => (mode === 'id' ? `prefix-${key}` : 'safe-id'),
      readText: async () => (mode === 'config' ? '{' : JSON.stringify(quotaConfig())),
    });
    assert.equal(await run(['quota', 'refresh', '--json'], io), 1);
    assert.equal(
      result(out).reason_code,
      mode === 'id' ? 'credential_detected' : mode === 'config' ? 'invalid_config' : 'invalid_input',
    );
    assert.equal(result(out).request_id, mode === 'id' ? null : 'safe-id');
    assert.equal((out.join('') + err.join('')).includes(key), false);
    assert.equal(files.size, 0);
  }
});

test('config diagnostics omit credential-bearing field names', async () => {
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home', TYPESAFE_API_KEY: 'SyntheticKey333' },
    readText: async () =>
      JSON.stringify({
        ...quotaConfig(),
        SyntheticKey333: true,
        github_pat_abcdefghijklmnopqrstuvwxyz: true,
        auto_approve: true,
      }),
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).reason_code, 'invalid_config');
  assert.deepEqual(result(out).diagnostics.config_fields, ['auto_approve']);
  assert.doesNotMatch(
    out.join('') + [...files.values()].join(''),
    /SyntheticKey333|github_pat_abcdefghijklmnopqrstuvwxyz/,
  );
});

test('help lists exactly implemented forms and requires no configuration or credentials', async () => {
  const { io, out, err, reads } = runtime({
    env: {
      get TYPESAFE_API_KEY(): string {
        throw new Error('help must not read credentials');
      },
    },
    readText: async () => {
      throw new Error('must not read');
    },
  });
  assert.equal(await run(['--help'], io), 0);
  assert.doesNotMatch(out.join(''), /router |dry-run|session start/);
  assert.doesNotMatch(out.join(''), /session start/);
  assert.match(out.join(''), /stop check/);
  assert.doesNotMatch(out.join(''), /approval check/);
  assert.doesNotMatch(out.join(''), /session show|account list|usage refresh|choose-effort/);
  assert.deepEqual(reads, []);
  assert.deepEqual(err, []);
});

test('stop JSON exits are proposal 0, manual review 2, no action 3, errors 1', async () => {
  const outcomes: [string, number, StopInput['status'], string, string, number][] = [
    ['approve_command', 0.2, 'blocked', 'stop_decision', 'approve_request', 0],
    ['approve_edit', 0.6, 'blocked', 'stop_decision', 'manual_review', 2],
    ['other', 0.1, 'blocked', 'stop_decision', 'manual_review', 2],
    ['answer_question', 0.1, 'blocked', 'stop_decision', 'manual_review', 2],
    ['completed', 0.1, 'done', 'stop_decision', 'no_action', 3],
    ['recoverable_api_error', 0.1, 'blocked', 'stop_decision', 'send_recovery_instruction', 0],
    ['quota_limit', 0.1, 'blocked', 'stop_decision', 'wait_for_quota', 0],
  ];
  for (const [waitingFor, risk, status, decision, action, exit] of outcomes) {
    const { post } = fakePost((wire) => stopAnswer(wire, waitingFor, risk));
    const { io, out, err } = runtime({
      env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: 'test-key' },
      readStdin: async () => JSON.stringify(stopInput({ status })),
      now: () => new Date('2026-09-29T10:00:00Z'),
      post,
    });
    assert.equal(await run(['stop', 'check'], io), exit, waitingFor);
    assert.equal(result(out).schema_version, 2, waitingFor);
    assert.equal(result(out).decision, decision, waitingFor);
    assert.equal(result(out).proposed_action.kind, action, waitingFor);
    assert.equal(out.length, 1);
    assert.ok(out[0]?.endsWith('\n'));
    assert.deepEqual(err, []);
  }
  const { io, out } = runtime({ readStdin: async () => '{' });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).schema_version, 2);
  assert.equal(result(out).reason_code, 'invalid_input');
});

test('insufficient-context stop remains local without an API key or transport', async () => {
  let posts = 0;
  const { io, out, reads, err } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg' },
    terminal: { stdout: false },
    readStdin: async () =>
      JSON.stringify(
        stopInput({ context: null, pending_action: { action: 'Retry the operation', target: 'current task' } }),
      ),
    post: async () => {
      posts++;
      throw new Error('must not post');
    },
  });
  assert.equal(await run(['stop', 'check'], io), 2);
  const value = result(out);
  assert.equal(value.schema_version, 2);
  assert.equal(value.reason_code, 'insufficient_context');
  assert.equal(value.proposed_action.kind, 'manual_review');
  assert.equal(value.waiting_for, 'other');
  assert.equal(value.evaluation, null);
  assert.deepEqual(reads, [CONFIG_PATH]);
  assert.equal(posts, 0);
  assert.deepEqual(err, []);
});

test('configured optional key is captured for local and early-error request-ID privacy', async () => {
  const apiKey = 'SyntheticKey-Not-Pattern-4f91';
  const assertSafe = (out: string[], err: string[]) =>
    assert.equal((out.join('') + err.join('')).includes(apiKey), false);
  const env = { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: apiKey };

  const local = runtime({
    env,
    readStdin: async () =>
      JSON.stringify(stopInput({ request_id: 'local-safe-id', context: {}, pending_action: null })),
    post: async () => {
      throw new Error('must not post');
    },
  });
  assert.equal(await run(['stop', 'check'], local.io), 2);
  assert.equal(result(local.out).schema_version, 2);
  assert.equal(result(local.out).decision, 'stop_decision');
  assert.equal(result(local.out).request_id, 'local-safe-id');
  assertSafe(local.out, local.err);

  const contaminatedLocalId = runtime({
    env,
    readStdin: async () =>
      JSON.stringify(stopInput({ request_id: `prefix-${apiKey}-suffix`, context: {}, pending_action: null })),
    post: async () => {
      throw new Error('must not post');
    },
  });
  assert.equal(await run(['stop', 'check'], contaminatedLocalId.io), 1);
  assert.equal(result(contaminatedLocalId.out).schema_version, 2);
  assert.equal(result(contaminatedLocalId.out).reason_code, 'credential_detected');
  assert.equal(result(contaminatedLocalId.out).request_id, null);
  assertSafe(contaminatedLocalId.out, contaminatedLocalId.err);

  const invalidInput = runtime({
    env,
    readStdin: async () =>
      JSON.stringify(
        stopInput({
          request_id: `early-${apiKey}-error`,
          agent: { id: '', tool: 'pi', pane_id: 'p', session_id: null },
        }),
      ),
  });
  assert.equal(await run(['stop', 'check'], invalidInput.io), 1);
  assert.equal(result(invalidInput.out).schema_version, 2);
  assert.equal(result(invalidInput.out).reason_code, 'credential_detected');
  assert.equal(result(invalidInput.out).request_id, null);
  assertSafe(invalidInput.out, invalidInput.err);

  const invalidConfig = runtime({
    env,
    readStdin: async () => JSON.stringify(stopInput({ request_id: 'invalid-config-safe-id' })),
    readText: async () => '{',
  });
  assert.equal(await run(['stop', 'check'], invalidConfig.io), 1);
  assert.equal(result(invalidConfig.out).schema_version, 2);
  assert.equal(result(invalidConfig.out).reason_code, 'invalid_config');
  assert.equal(result(invalidConfig.out).request_id, 'invalid-config-safe-id');
  assertSafe(invalidConfig.out, invalidConfig.err);
});

test('configured non-pattern key rejects generated and caller IDs containing it as a substring', async () => {
  const apiKey = 'SyntheticKey-Not-Pattern-4f91';
  const contaminatedId = `prefix-${apiKey}-suffix`;
  const env = { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: apiKey };
  const contaminatedCases: [string[], Partial<Runtime>, number][] = [
    [['quota', 'show', '--json'], { newRequestId: () => contaminatedId }, 1],
    [['stop', 'check'], { readStdin: async () => JSON.stringify(stopInput({ request_id: contaminatedId })) }, 2],
  ];
  for (const [args, overrides, version] of contaminatedCases) {
    const { io, out, err, reads } = runtime({
      ...overrides,
      env,
      post: async () => {
        throw new Error('must not post');
      },
    });
    assert.equal(await run(args, io), 1);
    assert.equal((out.join('') + err.join('')).includes(apiKey), false);
    assert.equal(result(out).schema_version, version);
    assert.equal(result(out).reason_code, 'credential_detected');
    assert.equal(result(out).request_id, null);
    assert.equal(out.length, 1);
    if (args[0] === 'quota') assert.deepEqual(reads, []);
    assert.deepEqual(err, []);
  }
});

test('stop assessment reads no quota and needs no routing inventory', async () => {
  const empty = { quota_buckets: [] };
  const { post } = fakePost((wire) => stopAnswer(wire, 'approve_edit'));
  const { io, out, reads } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: 'test-key' },
    readStdin: async () => JSON.stringify(stopInput({ pending_action: { action: 'Edit the current draft' } })),
    readText: async (path) => {
      reads.push(path);
      return JSON.stringify(empty);
    },
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 0);
  assert.deepEqual(reads, [CONFIG_PATH]);
  assert.equal(result(out).schema_version, 2);
  assert.equal(result(out).proposed_action.kind, 'approve_request');
});

test('stop evaluation fails locally when credentials are missing', async () => {
  let posts = 0;
  const { io, out } = runtime({
    post: async () => {
      posts++;
      throw new Error('must not make a live request');
    },
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).reason_code, 'missing_credentials');
  assert.equal(result(out).schema_version, 2);
  assert.equal(posts, 0);
});

test('stop input and configuration errors use v2; malformed argv remains generic v1', async () => {
  const invalidStopCases: [Partial<Runtime>, string][] = [
    [{ readStdin: async () => '{' }, 'invalid_input'],
    [{ readText: async () => '{' }, 'invalid_config'],
  ];
  for (const [overrides, reason] of invalidStopCases) {
    const { io, out } = runtime(overrides);
    assert.equal(await run(['stop', 'check'], io), 1);
    assert.equal(out.length, 1);
    assert.equal(result(out).schema_version, 2);
    assert.equal(result(out).reason_code, reason);
  }
  let reads = 0,
    posts = 0;
  const obsolete = runtime({
    readStdin: async () => {
      reads++;
      return JSON.stringify(stopInput());
    },
    post: async () => {
      posts++;
      throw new Error('must not post');
    },
  });
  assert.equal(await run(['approval', 'check'], obsolete.io), 1);
  assert.equal(result(obsolete.out).schema_version, 1);
  assert.equal(result(obsolete.out).reason_code, 'invalid_input');
  assert.equal(reads, 0);
  assert.equal(posts, 0);

  const malformed = runtime();
  assert.equal(await run(['not-a-command'], malformed.io), 1);
  assert.equal(result(malformed.out).schema_version, 1);
  assert.equal(result(malformed.out).decision, 'error');
});

test('stop stdin retains the bounded byte and JSON-depth limits', async () => {
  let posts = 0;
  let nestedContext: unknown = 'deep';
  for (let index = 0; index < 64; index++) nestedContext = [nestedContext];
  const deepInput = { ...stopInput(), context: nestedContext };
  for (const body of ['x'.repeat(1_048_577), JSON.stringify(deepInput)]) {
    const { io, out } = runtime({
      readStdin: async () => body,
      post: async () => {
        posts++;
        throw new Error('must not post');
      },
    });
    assert.equal(await run(['stop', 'check'], io), 1);
    assert.equal(result(out).schema_version, 2);
    assert.equal(result(out).reason_code, 'invalid_input');
    assert.equal(result(out).request_id, null);
  }
  assert.equal(posts, 0);
});

test('stop request IDs are preserved after validation errors and malformed JSON uses null', async () => {
  const withId = stopInput({ agent: { id: '', tool: 'pi', pane_id: 'p', session_id: null } });
  const first = runtime({ readStdin: async () => JSON.stringify(withId) });
  assert.equal(await run(['stop', 'check'], first.io), 1);
  assert.equal(result(first.out).schema_version, 2);
  assert.equal(result(first.out).request_id, 'request-1');
  const second = runtime({ readStdin: async () => '{"request_id":"secret' });
  assert.equal(await run(['stop', 'check'], second.io), 1);
  assert.equal(result(second.out).schema_version, 2);
  assert.equal(result(second.out).request_id, null);
  const third = runtime({ readStdin: async () => JSON.stringify(stopInput({ request_id: '   ' })) });
  assert.equal(await run(['stop', 'check'], third.io), 1);
  assert.equal(result(third.out).schema_version, 2);
  assert.equal(result(third.out).request_id, null);
});

test('secret-containing stop request IDs never reach output', async () => {
  const secret = 'sk-12345678901234567890';
  const badId = runtime({ readStdin: async () => JSON.stringify(stopInput({ request_id: secret })) });
  assert.equal(await run(['stop', 'check'], badId.io), 1);
  assert.equal(result(badId.out).schema_version, 2);
  assert.equal(result(badId.out).reason_code, 'credential_detected');
  assert.equal(result(badId.out).request_id, null);
  assert.doesNotMatch(badId.out.join('') + badId.err.join(''), /12345678901234567890/);
});

test('stop evaluator metadata is checked before JSON output with no partial proposal', async () => {
  const secret = 'sk-12345678901234567890';
  const { post } = fakePost((wire) => ({ ...stopAnswer(wire, 'approve_command'), model: secret }));
  const { io, out, err } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: secret },
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).schema_version, 2);
  assert.equal(result(out).reason_code, 'credential_detected');
  assert.equal(result(out).decision, 'error');
  assert.equal(out.length, 1);
  assert.doesNotMatch(out.join('') + err.join(''), /12345678901234567890/);
});

test('configured non-pattern key in evaluator metadata suppresses a partial stop proposal', async () => {
  const apiKey = 'SyntheticKey-Not-Pattern-4f91';
  const { post } = fakePost((wire) => ({ ...stopAnswer(wire, 'approve_command'), model: apiKey }));
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: apiKey },
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  const value = result(out);
  assert.equal(value.schema_version, 2);
  assert.equal(value.decision, 'error');
  assert.equal(value.reason_code, 'credential_detected');
  assert.equal(Object.hasOwn(value, 'proposed_action'), false);
  assert.doesNotMatch(out.join(''), /SyntheticKey-Not-Pattern-4f91/);
});

test('stop transport failures return one v2 error and never a partial proposal', async () => {
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: 'test-key' },
    post: async () => {
      throw new Error('private evaluator response');
    },
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(out.length, 1);
  assert.equal(result(out).schema_version, 2);
  assert.equal(result(out).decision, 'error');
  assert.equal(result(out).reason_code, 'evaluation_failed');
  assert.equal(result(out).request_id, 'request-1');
  assert.doesNotMatch(out.join(''), /private evaluator response|proposed_action/);
});

test('retired router commands fail without reading config or writing history', async () => {
  for (const args of [
    ['router', 'start', 'sensitive-task'],
    ['router', 'start', 'sensitive-task', '--dry-run', '--json'],
    ['router', 'list'],
    ['router', 'show', 'private-request-id'],
    ['router', '--help'],
  ]) {
    const { io, out, err, reads, files } = runtime();
    assert.equal(await run(args, io), 1);
    assert.equal(result(out).schema_version, 1);
    assert.equal(result(out).reason_code, 'invalid_input');
    assert.doesNotMatch(out.join('') + err.join(''), /sensitive-task|private-request-id/);
    assert.deepEqual(reads, []);
    assert.equal(files.size, 0);
  }
});

test('stop check records assessed history without pane or context', async () => {
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home' },
    readStdin: async () =>
      JSON.stringify(
        stopInput({ context: null, agent: { id: 'agent-1', tool: 'agy', pane_id: 'w3:p1', session_id: null } }),
      ),
    post: async () => {
      throw new Error('must not evaluate');
    },
  });
  assert.equal(await run(['stop', 'check'], io), 2);
  assert.equal(result(out).reason_code, 'insufficient_context');
  const text = files.get('/isolated/home/.local/state/agent-steward/stop.jsonl') ?? '';
  assert.equal(files.has('/isolated/home/.local/state/agent-steward/router.jsonl'), false);
  assert.doesNotMatch(text, /w3:p1|agent-1|Current prompt|pending_action/);
  const [event] = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(event.event, 'assessed');
  assert.equal(event.tool, 'agy');
  assert.equal(event.action, 'manual_review');
  assert.equal(event.reason_code, 'insufficient_context');
  assert.equal(event.request_id, 'request-1');
});

test('stop check omits non-enum tools and survives ledger write failure', async () => {
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home' },
    readStdin: async () =>
      JSON.stringify(
        stopInput({ context: null, agent: { id: 'agent-1', tool: '/not-a-tool', pane_id: 'w3:p1', session_id: null } }),
      ),
    appendText: async () => {
      throw new Error('disk full');
    },
  });
  assert.equal(await run(['stop', 'check'], io), 2);
  assert.equal(result(out).reason_code, 'insufficient_context');
  assert.equal(files.size, 0);
});

test('stop check records evaluated assessment with action and usage without instruction text or not_before', async () => {
  const { post } = fakePost((wire) => stopAnswer(wire, 'recoverable_api_error', 0.1));
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home', XDG_CONFIG_HOME: '/isolated/xdg', TYPESAFE_API_KEY: 'test-key' },
    readStdin: async () =>
      JSON.stringify(
        stopInput({
          agent: { id: 'agent-1', tool: 'codex', pane_id: 'w1:p1', session_id: null },
          status: 'blocked',
        }),
      ),
    now: () => new Date('2026-09-29T10:00:00Z'),
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 0);
  assert.equal(result(out).decision, 'stop_decision');
  assert.equal(result(out).proposed_action.kind, 'send_recovery_instruction');
  const text = files.get('/isolated/home/.local/state/agent-steward/stop.jsonl') ?? '';
  assert.equal(files.has('/isolated/home/.local/state/agent-steward/router.jsonl'), false);
  assert.doesNotMatch(
    text,
    /"instruction"|not_before|preceding operation|Retry the current API operation|w1:p1|agent-1/,
  );
  const [event] = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(event.event, 'assessed');
  assert.equal(event.tool, 'codex');
  assert.equal(event.action, 'send_recovery_instruction');
  assert.equal(event.reason_code, 'recoverable_api_error');
  assert.equal(event.request_id, 'request-1');
  assert.deepEqual(event.usage, { input_tokens: 12, output_tokens: 3 });
  assert.equal(event.waiting_for, 'recoverable_api_error');
  assert.equal(event.waiting_confidence, 0.9);
  assert.equal(event.risk_probability, 0.1);
});

test('stop check records failed event on invalid input without leaking stdin', async () => {
  const secret = 'SUPER_SECRET_PAYLOAD_12345';
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home' },
    readStdin: async () => `{"request_id":"req-bad","invalid_json": "${secret}", broken`,
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  assert.equal(result(out).schema_version, 2);
  assert.equal(result(out).reason_code, 'invalid_input');
  const text = files.get('/isolated/home/.local/state/agent-steward/stop.jsonl') ?? '';
  assert.doesNotMatch(text, new RegExp(secret));
  const [event] = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(event.event, 'failed');
  assert.equal(event.reason_code, 'invalid_input');
  assert.equal(event.request_id, null);
});

test('stop list and show parse local-only options', () => {
  assert.deepEqual(parseArgs(['stop', 'list']), { kind: 'stop-list', limit: 20, json: false });
  assert.deepEqual(parseArgs(['stop', 'list', '--limit', '3', '--json']), { kind: 'stop-list', limit: 3, json: true });
  assert.deepEqual(parseArgs(['stop', 'show', 'req-1']), { kind: 'stop-show', requestId: 'req-1', json: false });
  for (const args of [
    ['--config', 'c.json', 'stop', 'list'],
    ['stop', 'show', 'req-1', '--config', 'c.json'],
    ['stop', 'list', '--limit', '0'],
    ['stop', 'show'],
  ])
    assert.throws(() => parseArgs(args));
});

test('stop list is empty when only router history exists', async () => {
  const { io, out, err } = runtime({
    env: { HOME: '/isolated/home' },
    readTextIfPresent: async (file) =>
      file.endsWith('router.jsonl')
        ? '{"schema_version":1,"request_id":"r1","recorded_at":"2026-10-06T00:00:00.000Z","event":"dry-run"}\n'
        : null,
  });
  assert.equal(await run(['stop', 'list'], io), 0);
  assert.equal(out.join(''), '');
  assert.equal(await run(['stop', 'show', 'r1'], io), 2);
  assert.equal(err.join(''), 'agent-steward: not_found\n');
});

test('stop list --json and stop show inspect recorded stop check history', async () => {
  const { io, out } = runtime({
    env: { HOME: '/isolated/home' },
    readStdin: async () =>
      JSON.stringify(
        stopInput({
          request_id: 'req-check-1',
          context: null,
          agent: { id: 'agent-1', tool: 'codex', pane_id: 'w1:p1', session_id: null },
        }),
      ),
  });
  assert.equal(await run(['stop', 'check'], io), 2);
  out.length = 0;

  assert.equal(await run(['stop', 'list', '--json'], io), 0);
  const listed = JSON.parse(out.join(''));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].request_id, 'req-check-1');
  out.length = 0;

  assert.equal(await run(['stop', 'show', 'req-check-1'], io), 0);
  const shown = JSON.parse(out.join(''));
  assert.equal(shown.request_id, 'req-check-1');
  assert.equal(shown.event, 'assessed');
  assert.equal(shown.waiting_for, 'other');
  assert.equal(shown.waiting_confidence, null);
  assert.equal(shown.risk_probability, null);
});

test('stop show links an assessment to both approval assessments and the original rejected gate after a skip', async () => {
  const id = '20000000-0000-4000-8000-000000000001';
  const second = '20000000-0000-4000-8000-000000000002';
  const attempt = '10000000-0000-4000-8000-000000000001';
  const { post } = fakePost((wire) => stopAnswer(wire, 'approve_command', 0.1));
  const { io, out } = runtime({
    env: { HOME: '/isolated/home', TYPESAFE_API_KEY: 'test-key' },
    readStdin: async () => JSON.stringify(stopInput({ request_id: id })),
    post,
  });
  assert.equal(await run(['stop', 'check'], io), 0);
  const summary = {
    action: 'approve_request' as const,
    reason_code: 'low_risk' as const,
    waiting_for: 'approve_command' as const,
    waiting_confidence: 0.9,
    risk_probability: 0.1,
  };
  await appendStopEvent(io, {
    schema_version: 1,
    request_id: attempt,
    recorded_at: NOW.toISOString(),
    event: 'approval',
    reason_code: 'observation_changed',
    approval: {
      attempt_id: attempt,
      recorded_at: '2026-10-01T00:00:00Z',
      gate: 'observation_changed',
      transport_started: false,
      checkpoint: 'after_assessment_2',
      assessments: [
        { request_id: id, ...summary },
        { request_id: second, ...summary },
      ],
    },
  });
  await appendStopEvent(io, {
    schema_version: 1,
    request_id: attempt,
    recorded_at: NOW.toISOString(),
    event: 'approval_skipped',
    reason_code: 'previous_human',
    approval_skip: 'previous_human',
  });
  out.length = 0;
  io.post = async () => {
    throw new Error('show must not reevaluate');
  };
  io.env.TYPESAFE_API_KEY = undefined;
  assert.equal(await run(['stop', 'show', id, '--json'], io), 0);
  const shown = JSON.parse(out.join(''));
  assert.equal(shown.request_id, id);
  assert.equal(shown.waiting_for, 'approve_command');
  assert.equal(shown.waiting_confidence, 0.9);
  assert.equal(shown.risk_probability, 0.1);
  assert.equal(shown.approval.attempt_id, attempt);
  assert.equal(shown.approval.gate, 'observation_changed');
  assert.equal(shown.approval.assessments.length, 2);
  assert.equal(shown.approval_skip, 'previous_human');
  out.length = 0;
  assert.equal(await run(['stop', 'show', attempt], io), 0);
  assert.equal(JSON.parse(out.join('')).approval.gate, 'observation_changed');
  out.length = 0;
  assert.equal(await run(['stop', 'show', second, '--json'], io), 0);
  const recovered = JSON.parse(out.join(''));
  assert.equal(recovered.request_id, second);
  assert.equal(recovered.assessment_record_missing, true);
  assert.equal(recovered.recorded_at, '2026-10-01T00:00:00Z');
  assert.equal(recovered.recorded_at_source, 'approval_attempt');
  assert.equal(recovered.approval.assessments.length, 2);
});

test('stop show preserves sanitized evaluator failure details without raw response content', async () => {
  const { io, out, files } = runtime({
    env: { HOME: '/isolated/home', TYPESAFE_API_KEY: 'test-key' },
    post: async () => ({ status: 503, body: 'private provider response' }),
  });
  assert.equal(await run(['stop', 'check'], io), 1);
  const expected = result(out).diagnostics;
  assert.equal(expected.http_status, 503);
  out.length = 0;
  assert.equal(await run(['stop', 'show', 'request-1', '--json'], io), 0);
  const shown = JSON.parse(out.join(''));
  assert.equal(shown.event, 'failed');
  assert.deepEqual(shown.diagnostics, expected);
  assert.doesNotMatch([...files.values()].join(''), /private provider response|Current prompt|test-key/);
});
