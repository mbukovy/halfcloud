import { randomBytes } from 'node:crypto';
import type { ForkService } from './fork-recipes.js';

export interface ForkEnvironmentSource {
  name: string;
  runtimeName: string;
  image: string;
  hostnames: string[];
  environment: Record<string, string>;
}

const postgresImage = /^(?:(?:docker\.io\/)?library\/|docker\.io\/)?postgres(?=[:@]|$)/;
type PostgresCredentials = { user: string; password: string };

export function inheritForkEnvironments(
  services: ForkService[],
  overrides: Record<string, string>[],
  urls: Map<string, string>,
  sources: Map<string, ForkEnvironmentSource>,
) {
  const aliases = new Map<string, string>();
  const publicUrls = new Map<string, string>();
  const postgresCredentials = new Map<string, PostgresCredentials>();
  const environments = services.map((service, index) => {
    const source = sources.get(service.serviceId)!;
    const settings = overrides[index]!;
    const environment = { ...source.environment };
    for (const alias of [service.name, source.name, source.runtimeName]) aliases.set(alias.toLowerCase(), service.name);
    const previewUrl = urls.get(service.name);
    if (previewUrl) for (const hostname of source.hostnames) publicUrls.set(hostname.toLowerCase(), previewUrl);
    if (!service.update && postgresImage.test(source.image) && !Object.hasOwn(settings, 'POSTGRES_PASSWORD_FILE')) {
      const password = settings.POSTGRES_PASSWORD ?? randomBytes(32).toString('hex');
      environment.POSTGRES_PASSWORD = password;
      delete environment.POSTGRES_PASSWORD_FILE;
      postgresCredentials.set(service.name, { user: settings.POSTGRES_USER || environment.POSTGRES_USER || 'postgres', password });
    }
    return environment;
  });

  return environments.map((environment, index) => {
    const settings = overrides[index]!;
    for (const [key, value] of Object.entries(environment)) {
      if (Object.hasOwn(settings, key)) continue;
      const alias = key.endsWith('_HOST') ? aliases.get(value.toLowerCase()) : undefined;
      environment[key] = alias ?? previewUrlValue(value, aliases, publicUrls, postgresCredentials);
    }
    for (const [hostKey, userKey, passwordKey] of [['DB_HOST', 'DB_USER', 'DB_PASSWORD'], ['PGHOST', 'PGUSER', 'PGPASSWORD']] as const) {
      const host = settings[hostKey] ?? environment[hostKey];
      const alias = host ? aliases.get(host.toLowerCase()) : undefined;
      const credentials = alias ? postgresCredentials.get(alias) : undefined;
      const user = settings[userKey] ?? environment[userKey];
      if (credentials && (!user || user === credentials.user) && !Object.hasOwn(settings, passwordKey)) {
        environment[passwordKey] = credentials.password;
      }
    }
    return { ...environment, ...settings };
  });
}

function previewUrlValue(value: string, aliases: Map<string, string>, publicUrls: Map<string, string>, postgresCredentials: Map<string, PostgresCredentials>) {
  if (!/^(?:https?|postgres(?:ql)?):\/\//i.test(value) || /\s/u.test(value) || !URL.canParse(value)) return value;
  const url = new URL(value);
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    const previewUrl = publicUrls.get(url.hostname);
    if (!previewUrl || url.username || url.password) return value;
    const suffix = value === url.origin ? '' : `${url.pathname}${url.search}${url.hash}`;
    return `${previewUrl}${suffix}`;
  }
  const alias = aliases.get(url.hostname.toLowerCase());
  if (!alias) return value;
  url.hostname = alias;
  const credentials = postgresCredentials.get(alias);
  if (credentials && (!url.username || url.username === encodeURIComponent(credentials.user))) {
    url.password = credentials.password.replaceAll('%', '%25');
  }
  return url.toString();
}
