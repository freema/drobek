/**
 * JSON-Schema validation for collection records — PURE (ajv), unit tested in
 * isolation. A collection's schema is compiled when the config is validated
 * (configure_module refuses a malformed one) and every write is validated
 * against it server-side; an invalid record is rejected with actionable,
 * secret-free field errors (422 validation_failed).
 */
import { Ajv, type ValidateFunction } from 'ajv';
import { RE2JS } from 're2js';
import { Lru, jsonKey } from '@drobek/modules';
import { DataError } from './errors.js';

/**
 * A collection schema is written by the app's agent and runs in the server
 * process on every write, so a record must never cost more than its size:
 *  - `pattern`, `patternProperties` and `propertyNames` patterns run on a
 *    linear-time engine (RE2): no backtracking, so no lookahead, lookbehind
 *    or backreference;
 *  - a `$ref` points inside the schema (`#/...`) and never back at a schema
 *    that contains it, and the schema with every reference written out stays
 *    under MAX_EXPANDED_SCHEMA_NODES;
 *  - validation stops at the first error (`allErrors` off).
 */
const MAX_EXPANDED_SCHEMA_NODES = 10_000;

const UNSUPPORTED_PATTERN =
  'patterns run on a linear-time engine: lookahead, lookbehind and backreferences are not supported';

/** ajv's `code.regExp`: every pattern keyword of a schema is compiled here. */
function linearRegExp(pattern: string, flags: string): { test(value: string): boolean; toString(): string } {
  let compiled: ReturnType<typeof RE2JS.compile>;
  try {
    compiled = RE2JS.compile(pattern, flags.includes('i') ? RE2JS.CASE_INSENSITIVE : 0);
  } catch (err) {
    throw new Error(`pattern ${JSON.stringify(pattern)} cannot be used (${UNSUPPORTED_PATTERN}): ${(err as Error).message}`);
  }
  // ajv keys its compiled patterns by toString(): it must differ per pattern.
  return { test: (value: string) => compiled.matcher(value).find(), toString: () => `/${pattern}/${flags}` };
}
// ajv reads `.code` only to tell the default engine apart (standalone output).
linearRegExp.code = 'linearRegExp';

/**
 * A shared strict-ish Ajv. `strict:false` keeps common vibecoded schemas
 * (extra keywords, missing `type`) from being rejected outright — the goal is
 * data integrity, not schema pedantry.
 */
function makeAjv(): InstanceType<typeof Ajv> {
  return new Ajv({ allErrors: false, strict: false, allowUnionTypes: true, code: { regExp: linearRegExp } });
}

/** Keywords whose value is one subschema. */
const SCHEMA_KEYWORDS = [
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
  'items',
] as const;
/** Keywords whose value is a list of subschemas (`items` in its tuple form too). */
const SCHEMA_LIST_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems', 'items'] as const;
/** Keywords whose value maps a name to a subschema. `$defs`/`definitions` count only where referenced. */
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', 'dependencies'] as const;
const DYNAMIC_REFERENCES = ['$dynamicRef', '$recursiveRef', '$dynamicAnchor', '$recursiveAnchor'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Resolve a `#/a/b` JSON pointer inside `root`; undefined when it points nowhere (ajv then reports it). */
function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (ref === '#') return root;
  let node: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    let key: string;
    try {
      key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    } catch {
      return undefined;
    }
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isObject(node) && Object.hasOwn(node, key)) node = node[key];
    else return undefined;
  }
  return node;
}

/**
 * Refuse a schema whose references are not plain, acyclic pointers into the
 * schema itself, or that is too large once they are written out. Throws an
 * Error with the reason (compileSchema turns it into `invalid_schema`).
 */
function assertBoundedSchema(root: Record<string, unknown>): void {
  const sizes = new Map<object, number>();
  const open = new Set<object>();
  const sizeOf = (node: unknown): number => {
    if (!isObject(node)) return 1;
    const known = sizes.get(node);
    if (known !== undefined) return known;
    if (open.has(node)) throw new Error('a $ref refers to itself (recursive schemas are not supported)');
    open.add(node);
    let size = 1;
    const add = (child: unknown) => {
      size += sizeOf(child);
      if (size > MAX_EXPANDED_SCHEMA_NODES) {
        throw new Error(`the schema is too large once its $ref are written out (over ${MAX_EXPANDED_SCHEMA_NODES} subschemas)`);
      }
    };
    for (const keyword of DYNAMIC_REFERENCES) {
      if (Object.hasOwn(node, keyword)) throw new Error(`${keyword} is not supported`);
    }
    if (Object.hasOwn(node, '$ref')) {
      const ref = node.$ref;
      if (typeof ref !== 'string' || !(ref === '#' || ref.startsWith('#/'))) {
        throw new Error('a $ref must point inside the schema, e.g. "#/$defs/address"');
      }
      add(resolvePointer(root, ref));
    }
    for (const keyword of SCHEMA_KEYWORDS) {
      if (isObject(node[keyword])) add(node[keyword]);
    }
    for (const keyword of SCHEMA_LIST_KEYWORDS) {
      const list = node[keyword];
      if (Array.isArray(list)) for (const child of list) add(child);
    }
    for (const keyword of SCHEMA_MAP_KEYWORDS) {
      const map = node[keyword];
      if (isObject(map)) for (const child of Object.values(map)) add(child);
    }
    open.delete(node);
    sizes.set(node, size);
    return size;
  };
  sizeOf(root);
}

/**
 * Compiled validators by the schema's CONTENT (sha256 of its stable JSON): the
 * config is re-parsed into fresh objects, so an identity-keyed cache would
 * never hit. A failed compile is cached too (as its message).
 */
const SCHEMA_CACHE_ENTRIES = 500;
const cache = new Lru<ValidateFunction | { error: string }>(SCHEMA_CACHE_ENTRIES);

/** Compiles done so far (tests). */
export const schemaCompileStats = { compiles: 0 };

/** A JSON Schema must be a plain object. */
function assertSchemaShape(jsonSchema: unknown): Record<string, unknown> {
  if (typeof jsonSchema !== 'object' || jsonSchema === null || Array.isArray(jsonSchema)) {
    throw new DataError('invalid_schema', 'schema must be a JSON Schema object');
  }
  return jsonSchema as Record<string, unknown>;
}

/**
 * Compile a collection schema, throwing `invalid_schema` if ajv cannot compile
 * it. Returns the validator (memoized by the schema's content).
 */
export function compileSchema(jsonSchema: unknown): ValidateFunction {
  const schema = assertSchemaShape(jsonSchema);
  const key = jsonKey(schema);
  let entry = cache.get(key);
  if (!entry) {
    schemaCompileStats.compiles += 1;
    try {
      assertBoundedSchema(schema);
      // ajv keeps a reference to the schema: compile a private copy.
      entry = makeAjv().compile(structuredClone(schema));
    } catch (err) {
      entry = { error: (err as Error).message };
    }
    cache.set(key, entry);
  }
  if (typeof entry !== 'function') throw new DataError('invalid_schema', `schema does not compile: ${entry.error}`);
  return entry;
}

interface FieldError {
  path: string;
  message: string;
}

/**
 * Validate `doc` against `jsonSchema`. Throws `validation_failed` with the
 * first ajv field error on a mismatch. The record must itself be a plain object.
 */
export function validateDocument(jsonSchema: unknown, doc: unknown): void {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new DataError('validation_failed', 'a record must be a JSON object', {
      details: [{ path: '', message: 'expected an object' }],
    });
  }
  const validate = compileSchema(jsonSchema);
  if (!validate(doc)) {
    const errors: FieldError[] = (validate.errors ?? []).map((e) => ({
      path: e.instancePath || (e.params as { missingProperty?: string })?.missingProperty || '',
      message: e.message ?? 'invalid',
    }));
    throw new DataError('validation_failed', 'the record does not match the collection schema', { details: errors });
  }
}

/**
 * The set of top-level property names declared by a collection schema — with
 * a schema, the ONLY fields a query may filter/sort on. Empty when the schema
 * declares no `properties`.
 */
export function schemaPropertyNames(jsonSchema: unknown): Set<string> {
  const schema = assertSchemaShape(jsonSchema);
  const props = schema.properties;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) {
    return new Set();
  }
  return new Set(Object.keys(props as Record<string, unknown>));
}
