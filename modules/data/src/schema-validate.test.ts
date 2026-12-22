import { describe, expect, it } from 'vitest';
import { DataError } from './errors.js';
import { dataConfigSchema } from './config.js';
import {
  compileSchema,
  schemaCompileStats,
  schemaPropertyNames,
  validateDocument,
} from './schema-validate.js';

const todoSchema = {
  type: 'object',
  required: ['title', 'done'],
  properties: {
    title: { type: 'string' },
    done: { type: 'boolean' },
    priority: { type: 'number' },
  },
  additionalProperties: false,
};

describe('validateDocument', () => {
  it('accepts a schema-honoring document', () => {
    expect(() =>
      validateDocument(todoSchema, { title: 'ship U10', done: false })
    ).not.toThrow();
  });

  it('rejects a document missing a required field with field errors', () => {
    try {
      validateDocument(todoSchema, { title: 'no done flag' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DataError);
      expect((err as DataError).code).toBe('validation_failed');
      expect(Array.isArray((err as DataError).details)).toBe(true);
      expect(JSON.stringify((err as DataError).details)).toContain('done');
    }
  });

  it('rejects a wrong-typed field', () => {
    expect(() =>
      validateDocument(todoSchema, { title: 42, done: true })
    ).toThrowError(DataError);
  });

  it('rejects an additional property when additionalProperties:false', () => {
    expect(() =>
      validateDocument(todoSchema, { title: 'x', done: true, sneaky: 1 })
    ).toThrowError(DataError);
  });

  it('rejects a non-object document', () => {
    try {
      validateDocument(todoSchema, [1, 2, 3]);
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as DataError).code).toBe('validation_failed');
    }
  });
});

describe('compileSchema', () => {
  it('throws invalid_schema on a malformed schema', () => {
    try {
      compileSchema({ type: 123 });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as DataError).code).toBe('invalid_schema');
    }
  });

  it('throws invalid_schema on a non-object schema', () => {
    try {
      compileSchema('nope');
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as DataError).code).toBe('invalid_schema');
    }
  });
});

describe('schemaPropertyNames', () => {
  it('returns the declared top-level property names', () => {
    expect([...schemaPropertyNames(todoSchema)].sort()).toEqual([
      'done',
      'priority',
      'title',
    ]);
  });

  it('returns an empty set when no properties are declared', () => {
    expect(schemaPropertyNames({ type: 'object' }).size).toBe(0);
  });
});

describe('compiled validators are cached by content', () => {
  it('the same schema JSON in fresh objects compiles once; key order does not matter', () => {
    const before = schemaCompileStats.compiles;
    const make = () => ({ type: 'object', properties: { h1cache: { type: 'string' } }, required: ['h1cache'] });
    const a = compileSchema(make());
    const b = compileSchema(JSON.parse(JSON.stringify(make())));
    const c = compileSchema({ required: ['h1cache'], properties: { h1cache: { type: 'string' } }, type: 'object' });
    expect(schemaCompileStats.compiles - before).toBe(1);
    expect(b).toBe(a);
    expect(c).toBe(a);
    compileSchema({ ...make(), required: [] });
    expect(schemaCompileStats.compiles - before).toBe(2);
  });

  it('parsing a data config twice compiles each collection schema once', () => {
    const config = {
      collections: Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`h1c${i}`, { schema: { type: 'object', properties: { [`f${i}`]: { type: 'number' } } } }])
      ),
    };
    const before = schemaCompileStats.compiles;
    expect(dataConfigSchema.safeParse(structuredClone(config)).success).toBe(true);
    expect(dataConfigSchema.safeParse(structuredClone(config)).success).toBe(true);
    expect(schemaCompileStats.compiles - before).toBe(20);
  });

  it('a malformed schema is refused every time without recompiling', () => {
    const before = schemaCompileStats.compiles;
    expect(() => compileSchema({ type: 'h1-bad' })).toThrow(DataError);
    expect(() => compileSchema({ type: 'h1-bad' })).toThrow(DataError);
    expect(schemaCompileStats.compiles - before).toBe(1);
  });
});

describe('a collection schema cannot make validation slow', () => {
  const elapsed = (fn: () => void): number => {
    const t0 = performance.now();
    try {
      fn();
    } catch {
      // a refusal is as good as a quick verdict
    }
    return performance.now() - t0;
  };

  it('a nested-quantifier pattern is matched in linear time', () => {
    const schema = { type: 'object', properties: { s: { type: 'string', pattern: '^(a+)+$' } } };
    expect(elapsed(() => validateDocument(schema, { s: `${'a'.repeat(28)}!` }))).toBeLessThan(250);
    expect(() => validateDocument(schema, { s: 'aaaa' })).not.toThrow();
    expect(() => validateDocument(schema, { s: 'aab' })).toThrowError(DataError);
  });

  it('patternProperties and propertyNames run on the same engine', () => {
    const schema = {
      type: 'object',
      patternProperties: { '^(x+)+$': { type: 'number' } },
      propertyNames: { pattern: '^([a-z]+)+$' },
    };
    expect(elapsed(() => validateDocument(schema, { [`${'x'.repeat(28)}!`]: 1 }))).toBeLessThan(250);
    expect(() => validateDocument(schema, { xxx: 1, abc: 'free' })).not.toThrow();
    expect(() => validateDocument(schema, { xxx: 'not a number' })).toThrowError(DataError);
  });

  it('everyday patterns keep working, Unicode included', () => {
    const schema = {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' },
        zip: { type: 'string', pattern: '^\\d{3} ?\\d{2}$' },
        name: { type: 'string', pattern: '^\\p{Lu}\\p{L}+$' },
      },
    };
    expect(() => validateDocument(schema, { slug: 'my-first-post', zip: '110 00', name: 'Žofie' })).not.toThrow();
    expect(() => validateDocument(schema, { slug: 'Not A Slug' })).toThrowError(DataError);
    expect(() => validateDocument(schema, { name: 'žofie' })).toThrowError(DataError);
  });

  it('refuses a pattern the linear engine cannot run, naming the reason', () => {
    for (const pattern of ['^(?=.*\\d).{8,}$', '^(a)\\1$', '(?<!x)y']) {
      try {
        compileSchema({ type: 'object', properties: { s: { type: 'string', pattern } } });
        throw new Error('should have thrown');
      } catch (err) {
        expect((err as DataError).code).toBe('invalid_schema');
        expect((err as DataError).message).toMatch(/lookahead|lookbehind|backreference/);
      }
    }
  });

  it('refuses a schema that refers to itself', () => {
    const selfRef = { type: 'object', properties: { child: { $ref: '#' } } };
    const viaDefs = {
      type: 'object',
      properties: { tree: { $ref: '#/$defs/node' } },
      $defs: { node: { anyOf: [{ $ref: '#/$defs/node' }, { type: 'array', items: { $ref: '#/$defs/node' } }] } },
    };
    for (const schema of [selfRef, viaDefs]) {
      try {
        compileSchema(schema);
        throw new Error('should have thrown');
      } catch (err) {
        expect((err as DataError).code).toBe('invalid_schema');
        expect((err as DataError).message).toMatch(/refers to itself/);
      }
    }
    expect(dataConfigSchema.safeParse({ collections: { tree: { schema: viaDefs } } }).success).toBe(false);
  });

  it('refuses references that multiply into a huge schema', () => {
    const $defs: Record<string, unknown> = { d0: { type: 'string' } };
    for (let i = 1; i <= 40; i += 1) $defs[`d${i}`] = { anyOf: [{ $ref: `#/$defs/d${i - 1}` }, { $ref: `#/$defs/d${i - 1}` }] };
    const schema = { type: 'object', properties: { v: { $ref: '#/$defs/d40' } }, $defs };
    let code = '';
    const ms = elapsed(() => {
      try {
        validateDocument(schema, { v: 1 });
      } catch (err) {
        code = (err as DataError).code;
        throw err;
      }
    });
    expect(code).toBe('invalid_schema');
    expect(ms).toBeLessThan(250);
  });

  it('refuses references outside the schema and dynamic references', () => {
    for (const schema of [
      { type: 'object', properties: { a: { $ref: 'https://example.com/schema.json' } } },
      { type: 'object', properties: { a: { $dynamicRef: '#node' } } },
      { type: 'object', properties: { a: { $recursiveRef: '#' } } },
    ]) {
      expect(() => compileSchema(schema)).toThrowError(DataError);
    }
  });

  it('keeps plain references to shared definitions working', () => {
    const schema = {
      type: 'object',
      properties: { home: { $ref: '#/$defs/address' }, work: { $ref: '#/definitions/address2' } },
      $defs: { address: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } } },
      definitions: { address2: { $ref: '#/$defs/address' } },
    };
    expect(() => validateDocument(schema, { home: { city: 'Brno' }, work: { city: 'Praha' } })).not.toThrow();
    expect(() => validateDocument(schema, { home: {} })).toThrowError(DataError);
  });

  it('a data value that merely looks like a reference is not followed', () => {
    const schema = { type: 'object', properties: { kind: { enum: [{ $ref: '#' }, 'x'], default: { $ref: '#' } } } };
    expect(() => compileSchema(schema)).not.toThrow();
  });
});
