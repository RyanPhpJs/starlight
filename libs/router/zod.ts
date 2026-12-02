import { z, type ZodType } from "zod";

type Preprocessor = (value: unknown) => unknown;

function isZodSchema(value: unknown): value is ZodType {
  return typeof value === "object" && value !== null && "_zod" in value;
}

/**
 * Envolve um schema Zod com z.preprocess usando Proxy para manter:
 * - coerção de valores similares antes da validação;
 * - encadeamento completo de métodos específicos do tipo interno (.min(), .max(), .int(), .trim(), etc.);
 * - compatibilidade total com z.object(), .optional(), .nullable(), .default(), safeParseAsync(), etc.
 */
function createCoercedSchema<T extends ZodType>(inner: T, preprocess: Preprocessor): T {
  const piped = z.preprocess(preprocess, inner);

  return new Proxy(piped as unknown as T, {
    get(target, prop) {
      if (prop === "refine" || prop === "superRefine" || prop === "check") {
        const innerMethod: unknown = Reflect.get(inner, prop, inner);
        if (typeof innerMethod === "function") {
          return (...args: unknown[]) => {
            const next = (innerMethod as (...a: unknown[]) => unknown).apply(inner, args);
            return isZodSchema(next) ? createCoercedSchema(next, preprocess) : next;
          };
        }
      }

      if (prop in target) {
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      }

      if (prop in inner) {
        const innerValue = Reflect.get(inner, prop, inner);
        if (typeof innerValue === "function") {
          return (...args: unknown[]) => {
            const next = innerValue.apply(inner, args);
            return isZodSchema(next) ? createCoercedSchema(next, preprocess) : next;
          };
        }
        return innerValue;
      }

      return undefined;
    },
  });
}

// =============================
// Funções de coerção segura
// =============================

export function coerceToString(value: unknown): unknown {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  return value;
}

export function coerceToNumber(value: unknown): unknown {
  if (typeof value === "number") return value;
  if (typeof value === "bigint") {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return value;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return value;
}

const TRUE_STRINGS = new Set(["true", "1", "yes", "y", "on", "sim", "s"]);
const FALSE_STRINGS = new Set(["false", "0", "no", "n", "off", "nao", "não"]);

export function coerceToBoolean(value: unknown): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return value;
  }
  if (typeof value === "bigint") {
    if (value === 1n) return true;
    if (value === 0n) return false;
    return value;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (TRUE_STRINGS.has(normalized)) return true;
    if (FALSE_STRINGS.has(normalized)) return false;
  }
  return value;
}

export function coerceToBigInt(value: unknown): unknown {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      return BigInt(trimmed);
    }
  }
  return value;
}

export function coerceToDate(value: unknown): unknown {
  if (value instanceof Date) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return value;
    if (/^[+-]?\d+$/.test(trimmed)) {
      const parsedTs = new Date(Number(trimmed));
      if (!Number.isNaN(parsedTs.getTime())) return parsedTs;
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return value;
}

export function coerceToArray(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (value instanceof Set) return Array.from(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Mantém como valor único caso não seja JSON válido
      }
    }
    return [value];
  }
  if (value !== null && value !== undefined) {
    return [value];
  }
  return value;
}

export function coerceToObject(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        return value;
      }
    }
  }
  return value;
}

// =============================
// Funções proxy do Zod
// =============================

export function string(...args: Parameters<typeof z.string>) {
  return createCoercedSchema(z.string(...args), coerceToString);
}

export function email(...args: Parameters<typeof z.email>) {
  return createCoercedSchema(z.email(...args), coerceToString);
}

export function url(...args: Parameters<typeof z.url>) {
  return createCoercedSchema(z.url(...args), coerceToString);
}

export function uuid(...args: Parameters<typeof z.uuid>) {
  return createCoercedSchema(z.uuid(...args), coerceToString);
}

export function number(...args: Parameters<typeof z.number>) {
  return createCoercedSchema(z.number(...args), coerceToNumber);
}

export function int(...args: Parameters<typeof z.int>) {
  return createCoercedSchema(z.int(...args), coerceToNumber);
}

export function boolean(...args: Parameters<typeof z.boolean>) {
  return createCoercedSchema(z.boolean(...args), coerceToBoolean);
}

export function bigint(...args: Parameters<typeof z.bigint>) {
  return createCoercedSchema(z.bigint(...args), coerceToBigInt);
}

export function date(...args: Parameters<typeof z.date>) {
  return createCoercedSchema(z.date(...args), coerceToDate);
}

export function array<T extends ZodType>(
  schema: T,
  params?: Parameters<typeof z.array>[1]
) {
  return createCoercedSchema(z.array(schema, params), coerceToArray);
}

export function object<T extends z.ZodRawShape>(
  shape: T,
  params?: Parameters<typeof z.object>[1]
) {
  return createCoercedSchema(z.object(shape, params), coerceToObject);
}

export function record<K extends z.core.$ZodRecordKey, V extends ZodType>(
  keyType: K,
  valueType: V,
  params?: Parameters<typeof z.record>[2]
) {
  return createCoercedSchema(z.record(keyType, valueType, params), coerceToObject);
}

export function literal<const T extends z.util.Literal>(
  value: T,
  params?: Parameters<typeof z.literal>[1]
) {
  const schema = z.literal(value, params);
  const preprocess: Preprocessor = (input) => {
    if (typeof value === "string") return coerceToString(input);
    if (typeof value === "number") return coerceToNumber(input);
    if (typeof value === "boolean") return coerceToBoolean(input);
    if (typeof value === "bigint") return coerceToBigInt(input);
    return input;
  };
  return createCoercedSchema(schema, preprocess);
}

function zEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  params?: Parameters<typeof z.enum>[1]
) {
  const allowed = new Set<string>(values);
  const schema = z.enum(values, params);
  return createCoercedSchema(schema, (input) => {
    if (typeof input === "string") return input;
    const asString = coerceToString(input);
    if (typeof asString === "string" && allowed.has(asString)) {
      return asString;
    }
    return input;
  });
}

export { zEnum as enum };

export const tuple = z.tuple;
export const union = z.union;
export const optional = z.optional;
export const nullable = z.nullable;
export const any = z.any;
export const unknown = z.unknown;
export const nan = z.nan;
export const preprocess = z.preprocess;
export const custom = z.custom;
export const zNull = z.null;
export const zUndefined = z.undefined;

export type { ZodObject, ZodType, input, output, infer } from "zod";
export { z };

export const zod = {
  string,
  email,
  url,
  uuid,
  number,
  int,
  boolean,
  bigint,
  date,
  array,
  object,
  record,
  literal,
  enum: zEnum,
  tuple,
  union,
  optional,
  nullable,
  any,
  unknown,
  nan,
  null: z.null,
  undefined: z.undefined,
  preprocess,
  custom,
};

export default zod;
