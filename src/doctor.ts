import { delimiter, isAbsolute } from 'node:path';
import { loadConfig } from './config.ts';
import { StewardError } from './contracts.ts';
import type { Config } from './contracts.ts';
import { quotaBuckets } from './quota.ts';

export type DoctorIO = Parameters<typeof loadConfig>[1] & {
  env: Parameters<typeof loadConfig>[1]['env'] & { PATH?: string };
  executableAvailable?: (tool: 'agy', path: string) => boolean;
};

type Check = {
  id: string;
  status: 'pass' | 'fail' | 'skipped';
  message: string;
  fix?: string;
  kind?: 'read' | 'json' | 'schema';
  fields?: string[];
};

export async function diagnose(override: string | undefined, io: DoctorIO) {
  const checks: Check[] = [];
  let config: Config | undefined;
  try {
    config = await loadConfig(override, io);
    checks.push({ id: 'config', status: 'pass', message: 'Configuration is valid.' });
  } catch (error) {
    const kind = error instanceof StewardError ? error.diagnostics?.kind : undefined;
    const fields = error instanceof StewardError ? error.diagnostics?.config_fields : undefined;
    const details = {
      read: ['Configuration could not be read.', 'Create a readable config file or select one with --config.'],
      json: ['Configuration is not valid bounded JSON.', 'Correct the config JSON and keep it within input limits.'],
      schema: ['Configuration fields are invalid.', 'Correct the config fields; see examples/config.json.'],
    } as const;
    const configKind = kind === 'json' || kind === 'schema' ? kind : 'read';
    checks.push({
      id: 'config',
      status: 'fail',
      kind: configKind,
      message: details[configKind][0],
      fix: details[configKind][1],
      ...(fields?.length ? { fields } : {}),
    });
  }

  if (config === undefined) {
    checks.push({ id: 'evaluator_key', status: 'skipped', message: 'Requires valid configuration.' });
  } else {
    if (quotaBuckets(config).includes('antigravity')) {
      const path = io.env.PATH;
      if (path === undefined || !path.split(delimiter).every(isAbsolute)) {
        checks.push({
          id: 'path',
          status: 'fail',
          message: 'PATH is missing or contains empty or relative entries.',
          fix: 'Set PATH to nonempty absolute directory entries.',
        });
        checks.push({ id: 'executable.agy', status: 'skipped', message: 'Requires a safe PATH.' });
      } else {
        checks.push({ id: 'path', status: 'pass', message: 'PATH contains only nonempty absolute entries.' });
        let available = false;
        try {
          available = io.executableAvailable?.('agy', path) === true;
        } catch {
          // A failed local lookup cannot establish executable availability.
        }
        checks.push(
          available
            ? {
                id: 'executable.agy',
                status: 'pass',
                message: 'Executable is available; version and login are unverified.',
              }
            : {
                id: 'executable.agy',
                status: 'fail',
                message: 'Executable is unavailable.',
                fix: 'Install agy or add its directory to PATH.',
              },
        );
      }
    }
    if (config.evaluator.provider === 'ollama') {
      checks.push({
        id: 'evaluator_key',
        status: 'skipped',
        message: 'Local Ollama requires no API key; server and model availability are unverified.',
      });
    } else {
      const keyName = config.evaluator.provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'TYPESAFE_API_KEY';
      const present = (io.env[keyName] ?? '').trim().length > 0;
      checks.push(
        present
          ? {
              id: 'evaluator_key',
              status: 'pass',
              message: 'Selected evaluator key is present; validity is unverified.',
            }
          : {
              id: 'evaluator_key',
              status: 'fail',
              message: 'Selected evaluator key is missing.',
              fix: `Set ${keyName} in the environment; do not put credentials in config.`,
            },
      );
    }
  }
  return { schema_version: 1, ok: checks.every((check) => check.status !== 'fail'), checks };
}

export function renderDoctor(report: Awaited<ReturnType<typeof diagnose>>): string {
  const icons = { pass: '✅', fail: '❌', skipped: '⏭️' };
  return report.checks
    .map(
      (check) =>
        `${icons[check.status]} ${check.id} — ${check.message}${check.fields?.length ? ` Fields: ${check.fields.join(', ')}.` : ''}${check.fix ? `\n\tFix: ${check.fix}` : ''}\n`,
    )
    .join('');
}
