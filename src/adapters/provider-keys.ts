import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { HosError } from '../core.js';

const run = promisify(execFile);

export type Provider = 'anthropic' | 'google';

export const PROVIDERS: Provider[] = ['anthropic', 'google'];

export const GEMINI_MODELS = [
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  { id: 'gemini-4-argon', label: 'Gemini 4 Argon' },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
];

export function providerOf(model: string): Provider {
  return model.startsWith('gemini-') ? 'google' : 'anthropic';
}

export interface ProviderKeys {
  status(): Promise<Record<Provider, boolean>>;
  get(provider: Provider): Promise<string | null>;
  set(provider: Provider, value: string): Promise<void>;
  clear(provider: Provider): Promise<void>;
}

const SECURITY = '/usr/bin/security';
const SERVICE = 'hos.provider-key';
const NOT_FOUND = 44;
const TIMEOUT_MS = 30_000;

export function isProvider(name: string): name is Provider {
  return (PROVIDERS as string[]).includes(name);
}

export function readsProviderKeys(command: string): boolean {
  if (command.includes(SERVICE)) return true;
  const parts = command.split(/[;&|\n]/);
  const dumps = /\bsecurity\b/.test(command) && parts.some((part) => /\bdump-keychain\b.*\s-[A-Za-z]*d/.test(part));
  const anyService = parts.some((part) => /\bfind-generic-password\b/.test(part) && !/\s-[A-Za-z]*s(\s|$)|\s-s\S/.test(part));
  return dumps || anyService;
}

export function securityQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function addCommand(service: string, account: string, value: string): string {
  if (!/^[\x20-\x7e]+$/.test(value)) throw new HosError(400, 'a provider key is printable ASCII on one line');
  return `add-generic-password -U -s ${securityQuote(service)} -a ${securityQuote(account)} -w ${securityQuote(value)}\n`;
}

function exitCode(error: unknown): number | null {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'number' ? code : null;
}

function firstLine(text: string, secret?: string): string {
  const line = text.split('\n').find((l) => l.trim())?.trim() ?? '';
  return secret ? line.split(secret).join('[key]') : line;
}

export class KeychainProviderKeys implements ProviderKeys {
  private readonly service: string;
  private readonly accountPrefix: string;

  constructor(options: { service?: string; accountPrefix?: string } = {}) {
    this.service = options.service ?? SERVICE;
    this.accountPrefix = options.accountPrefix ?? '';
  }

  private account(provider: Provider): string {
    return `${this.accountPrefix}${provider}`;
  }

  private async find(provider: Provider, withValue: boolean): Promise<string | null> {
    try {
      const { stdout } = await run(SECURITY, ['find-generic-password', '-s', this.service, '-a', this.account(provider), ...(withValue ? ['-w'] : [])], { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
      return withValue ? stdout.replace(/\n$/, '') : '';
    } catch (error) {
      if (exitCode(error) === NOT_FOUND) return null;
      throw new HosError(500, `the macOS Keychain could not read the ${provider} key (security exit ${exitCode(error) ?? 'unknown'})`);
    }
  }

  async status(): Promise<Record<Provider, boolean>> {
    const entries = await Promise.all(PROVIDERS.map(async (p) => [p, (await this.find(p, false)) !== null] as const));
    return Object.fromEntries(entries) as Record<Provider, boolean>;
  }

  get(provider: Provider): Promise<string | null> {
    return this.find(provider, true);
  }

  async set(provider: Provider, value: string): Promise<void> {
    const command = addCommand(this.service, this.account(provider), value);
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
      child.stderr.on('data', (chunk: Buffer) => (stderr += String(chunk)));
      child.on('error', () => resolve({ code: null, stderr: '' }));
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(command);
    });
    if (code !== 0) throw new HosError(500, `the macOS Keychain refused the ${provider} key (security exit ${code ?? 'unknown'}${stderr ? `: ${firstLine(stderr, value)}` : ''})`);
  }

  async clear(provider: Provider): Promise<void> {
    try {
      await run(SECURITY, ['delete-generic-password', '-s', this.service, '-a', this.account(provider)], { timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    } catch (error) {
      if (exitCode(error) === NOT_FOUND) return;
      throw new HosError(500, `the macOS Keychain could not delete the ${provider} key (security exit ${exitCode(error) ?? 'unknown'})`);
    }
  }
}

export const KEYS_UNAVAILABLE = 'provider keys are stored on the Mac only for now';
export const ANTHROPIC_KEY_MISSING = 'set the Anthropic key in Settings → Provider keys';
export const GOOGLE_KEY_MISSING = 'set the Google key in Settings → Provider keys';

export function keyMissing(provider: Provider): string {
  return provider === 'google' ? GOOGLE_KEY_MISSING : ANTHROPIC_KEY_MISSING;
}

export function keysSet(status: Record<Provider, boolean>): string {
  const names = [status.anthropic && 'Anthropic', status.google && 'Google'].filter(Boolean);
  return `${names.join(' and ')} key set`;
}

export class UnavailableProviderKeys implements ProviderKeys {
  async status(): Promise<Record<Provider, boolean>> {
    return Object.fromEntries(PROVIDERS.map((p) => [p, false])) as Record<Provider, boolean>;
  }

  async get(): Promise<string | null> {
    return null;
  }

  async set(): Promise<void> {
    throw new HosError(409, KEYS_UNAVAILABLE);
  }

  async clear(): Promise<void> {}
}

export function providerKeysFor(platform: NodeJS.Platform = process.platform): ProviderKeys {
  return platform === 'darwin' ? new KeychainProviderKeys() : new UnavailableProviderKeys();
}
