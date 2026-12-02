import { PROVIDERS, type Provider, type ProviderKeys } from '../adapters/provider-keys.js';

export class FakeProviderKeys implements ProviderKeys {
  readonly calls: string[] = [];
  private readonly values: Partial<Record<Provider, string>>;

  constructor(values: Partial<Record<Provider, string>> = {}) {
    this.values = { ...values };
  }

  async status(): Promise<Record<Provider, boolean>> {
    this.calls.push('status');
    return Object.fromEntries(PROVIDERS.map((p) => [p, this.values[p] !== undefined])) as Record<Provider, boolean>;
  }

  async get(provider: Provider): Promise<string | null> {
    this.calls.push(`get ${provider}`);
    return this.values[provider] ?? null;
  }

  async set(provider: Provider, value: string): Promise<void> {
    this.calls.push(`set ${provider}`);
    this.values[provider] = value;
  }

  async clear(provider: Provider): Promise<void> {
    this.calls.push(`clear ${provider}`);
    delete this.values[provider];
  }
}
