import { createRequire } from 'node:module';
import type { ValidateFunction } from 'ajv';

const requireFromHere = createRequire(import.meta.url);

type AjvInstance = {
  compile: (schema: object) => ValidateFunction;
};

type AddFormatsFn = (ajv: AjvInstance) => void;

let sharedAjv: AjvInstance | undefined;

function resolveAddFormats(mod: unknown): AddFormatsFn | undefined {
  if (typeof mod === 'function') return mod as AddFormatsFn;
  if (mod && typeof mod === 'object' && 'default' in mod) {
    return resolveAddFormats((mod as { default?: unknown }).default);
  }
  return undefined;
}

function getSharedAjv(): AjvInstance {
  if (!sharedAjv) {
    const ajv2020Mod = requireFromHere('ajv/dist/2020.js') as {
      Ajv2020?: new (opts: Record<string, unknown>) => AjvInstance;
      default?: new (opts: Record<string, unknown>) => AjvInstance;
    };
    const Ajv2020 = ajv2020Mod.Ajv2020 ?? ajv2020Mod.default;
    if (!Ajv2020) {
      throw new Error('Failed to load Ajv2020 constructor');
    }
    const addFormats = resolveAddFormats(requireFromHere('ajv-formats'));
    const instance = new Ajv2020({ allErrors: true, strict: true });
    addFormats?.(instance);
    sharedAjv = instance;
  }
  return sharedAjv;
}

/**
 * Compile a JSON Schema 2020-12 validator lazily on first invocation using one
 * process-wide Ajv2020 instance instead of eagerly instantiating Ajv at boot.
 */
export function createLazyJsonSchemaValidator(
  schemaOrLoader: object | (() => object),
): (value: unknown) => boolean {
  let compiled: ValidateFunction | undefined;
  return (value: unknown): boolean => {
    if (!compiled) {
      const schema = typeof schemaOrLoader === 'function' ? schemaOrLoader() : schemaOrLoader;
      compiled = getSharedAjv().compile(schema);
    }
    return Boolean(compiled(value));
  };
}
