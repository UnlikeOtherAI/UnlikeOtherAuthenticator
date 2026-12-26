import { createRequire } from 'node:module';

import type { FastifyServerOptions } from 'fastify';

type ValidationFn = ((data: unknown) => unknown) & { errors?: unknown };
type SerializerFn = (data: unknown) => string;
type ValidatorCompiler = (routeSchema: unknown) => ValidationFn;
type SerializerCompiler = (routeSchema: unknown) => SerializerFn;
type ValidatorFactory = (
  externalSchemas: Record<string, unknown>,
  options?: Record<string, unknown>,
) => ValidatorCompiler;
type SerializerFactory = (
  externalSchemas: Record<string, unknown>,
  options?: Record<string, unknown>,
) => SerializerCompiler;

let cachedFastifyRequire: NodeRequire | undefined;
let cachedAjvFactory: ValidatorFactory | undefined;
let cachedSerializerFactory: SerializerFactory | undefined;

function getFastifyRequire(): NodeRequire {
  if (!cachedFastifyRequire) {
    const localRequire = createRequire(import.meta.url);
    cachedFastifyRequire = createRequire(localRequire.resolve('fastify'));
  }
  return cachedFastifyRequire;
}

function loadAjvFactory(): ValidatorFactory {
  if (!cachedAjvFactory) {
    const mod = getFastifyRequire()('@fastify/ajv-compiler') as
      | (() => ValidatorFactory)
      | { AjvCompiler?: () => ValidatorFactory };
    const make = typeof mod === 'function' ? mod : mod.AjvCompiler;
    if (typeof make !== 'function') {
      throw new Error('Unable to load @fastify/ajv-compiler from fastify');
    }
    cachedAjvFactory = make();
  }
  return cachedAjvFactory;
}

function loadSerializerFactory(): SerializerFactory {
  if (!cachedSerializerFactory) {
    const mod = getFastifyRequire()('@fastify/fast-json-stringify-compiler') as
      | (() => SerializerFactory)
      | { SerializerCompiler?: () => SerializerFactory };
    const make = typeof mod === 'function' ? mod : mod.SerializerCompiler;
    if (typeof make !== 'function') {
      throw new Error('Unable to load @fastify/fast-json-stringify-compiler from fastify');
    }
    cachedSerializerFactory = make();
  }
  return cachedSerializerFactory;
}

/**
 * Defers Fastify's Ajv validator and fast-json-stringify serializer compilation
 * from `app.ready()` until the first request that exercises each route schema.
 *
 * Uses Fastify's own bundled compilers and exact default options, preserving
 * identical validation, coercion, error shapes, and response field stripping.
 */
export function createLazySchemaController(): NonNullable<
  FastifyServerOptions['schemaController']
> {
  return {
    compilersFactory: {
      buildValidator(externalSchemas: Record<string, unknown>, ajvServerOption?: Record<string, unknown>) {
        let realCompiler: ValidatorCompiler | undefined;
        return (routeSchema: unknown) => {
          let compiled: ValidationFn | undefined;
          const lazyValidate: ValidationFn = (data: unknown) => {
            if (!compiled) {
              realCompiler ??= loadAjvFactory()(externalSchemas, ajvServerOption);
              compiled = realCompiler(routeSchema);
            }
            const result = compiled(data);
            lazyValidate.errors = compiled.errors;
            return result;
          };
          return lazyValidate;
        };
      },
      buildSerializer(
        externalSchemas: Record<string, unknown>,
        serializerOptsServerOption?: Record<string, unknown>,
      ) {
        let realCompiler: SerializerCompiler | undefined;
        return (routeSchema: unknown) => {
          let compiled: SerializerFn | undefined;
          return (data: unknown) => {
            if (!compiled) {
              realCompiler ??= loadSerializerFactory()(externalSchemas, serializerOptsServerOption);
              compiled = realCompiler(routeSchema);
            }
            return compiled(data);
          };
        };
      },
    },
  } as NonNullable<FastifyServerOptions['schemaController']>;
}
