function optionalHttpUrl(value: unknown, name: string): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${name}`);
  }
  try {
    new URL(value);
  } catch {
    throw new Error(`Invalid URL for ${name}`);
  }
  return value;
}

function optionalBoolFlag(value: unknown, name: string): boolean {
  if (value === undefined || value === '') return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Invalid boolean flag for ${name}`);
}

const rawEnv = import.meta.env as Record<string, unknown>;

export const adminEnv = {
  apiBaseUrl: optionalHttpUrl(rawEnv.VITE_API_BASE_URL, 'VITE_API_BASE_URL'),
  adminConfigUrl: optionalHttpUrl(rawEnv.VITE_ADMIN_CONFIG_URL, 'VITE_ADMIN_CONFIG_URL'),
  bypassAuth: import.meta.env.DEV && optionalBoolFlag(rawEnv.VITE_ADMIN_BYPASS_AUTH, 'VITE_ADMIN_BYPASS_AUTH'),
};
