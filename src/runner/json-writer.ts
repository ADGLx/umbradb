/**
 * A route's answer checked and written in one pass. `z.encode` copies the whole answer to check it, and
 * `encodeAsciiJson` (`./api-json.ts`) then walks the copy; {@link jsonWriter} makes, once from the output schema, a
 * function that does both at each value.
 *
 * **It only ever says yes.** The writer gives exactly the text the two steps give, or `undefined`: a value it does not
 * take, for any reason, is left to them, and they give the error or the answer (`jsonAnswers`, `./route-http.ts`). So it
 * may refuse a value the schema takes, which costs time, and must never write one the schema refuses.
 *
 * **What it covers.** Objects (`z.object`, `z.strictObject`) and their optional fields, arrays, unions, nullable values,
 * text, numbers, booleans, enums, literals, the integers of `../helpers/bigint-text.ts`, and any check on them. A
 * schema with another part, or one that holds itself, has no writer. `test/runner/json-writer.test.ts` lists the
 * schema of every route here, and whether it has one.
 *
 * No code is generated (`eval`, `new Function`): the core also runs in web pages that forbid it.
 */

import type { z } from "zod";
import { writesDigits } from "../helpers/bigint-text.js";
import { encodeAsciiJson } from "./api-json.js";

/** A value's JSON text as the schema writes it, or undefined for one the writer does not take. */
export type JsonWriter = (value: unknown) => string | undefined;

type Schema = z.core.$ZodType;

/** Text JSON writes as it is, between quotes: ASCII without `"`, `\`, `<`, `>`, `&` and control characters. */
const PLAIN = /^[ !#-%'-;=?-[\]-~]*$/;

/** The sources of the patterns whose texts are `0x` and hex digits, so {@link PLAIN}: a match needs no second look. */
const HEX_PATTERN = /^\^0x(?:\[0-9a-f\]\{\d+\}|\((?:\?:)?\[0-9a-f\]\{2\}\)\*)\$$/;

/** The writer of `schema`, or undefined when it has a part the writer does not cover (see the module comment). */
export function jsonWriter(schema: Schema): JsonWriter | undefined {
  const write = writerOf(schema, new Set());
  if (write === undefined) return undefined;
  return (value) => {
    try {
      return write(value);
    } catch {
      // A check or a getter that throws, or a value that holds itself: the two steps meet it again, and report it.
      return undefined;
    }
  };
}

/** The writer of `schema`, inside the schemas `open`. */
function writerOf(schema: Schema, open: Set<Schema>): JsonWriter | undefined {
  if (open.has(schema)) return undefined;
  open.add(schema);
  const write = typeWriter(schema, open);
  open.delete(schema);
  const checks = checksOf(schema);
  if (write === undefined || checks.length === 0) return write;
  return (value) => (checks.every((check) => check(value)) ? write(value) : undefined);
}

/** The checks of `schema` itself, each whether a value passes it: zod's own, which add an issue or replace the value. */
function checksOf(schema: Schema): ((value: unknown) => boolean)[] {
  const { def, traits } = schema._zod;
  // A format (`z.int()`) is a type and its own first check.
  const checks = [...(traits.has("$ZodCheck") ? [schema as unknown as z.core.$ZodCheck] : []), ...(def.checks ?? [])];
  return checks.map(({ _zod: { def: { when }, check } }) => (value) => {
    const payload = { value: value as never, issues: [] } as z.core.ParsePayload<never>;
    if (when !== undefined && !when(payload)) return true;
    const pending = check(payload);
    return !(pending instanceof Promise) && payload.issues.length === 0 && payload.value === value;
  });
}

/** The writer of `schema`'s type, its checks aside. */
function typeWriter(schema: Schema, open: Set<Schema>): JsonWriter | undefined {
  const { def } = schema._zod as z.core.$ZodTypes["_zod"];
  if ("coerce" in def && def.coerce === true) return undefined;
  switch (def.type) {
    case "object":
      return objectWriter(def, open);
    case "array": {
      const write = writerOf(def.element, open);
      return write && ((value) => {
        if (!Array.isArray(value)) return undefined;
        let text = "";
        for (let i = 0; i < value.length; i++) {
          const item = write(value[i]);
          if (item === undefined) return undefined;
          text += i === 0 ? item : `,${item}`;
        }
        return `[${text}]`;
      });
    }
    case "union": {
      // An exclusive union (`z.xor`, `z.discriminatedUnion`) is not the first option that takes the value.
      if (def.inclusive === false) return undefined;
      const options = def.options.map((option) => writerOf(option, open));
      if (!options.every((write) => write !== undefined)) return undefined;
      return (value) => {
        for (const write of options) {
          const text = write(value);
          if (text !== undefined) return text;
        }
        return undefined;
      };
    }
    case "nullable": {
      const write = writerOf(def.innerType, open);
      return write && ((value) => (value === null ? "null" : write(value)));
    }
    case "string": {
      const hex = (def.checks ?? []).some(({ _zod: { def: given } }) => {
        const { pattern } = given as z.core.$ZodCheckRegexDef;
        return pattern !== undefined && pattern.flags === "" && HEX_PATTERN.test(pattern.source);
      });
      return (value) => {
        if (typeof value !== "string") return undefined;
        return hex || PLAIN.test(value) ? `"${value}"` : encodeAsciiJson(value);
      };
    }
    case "number":
      return (value) => (Number.isFinite(value) ? String(value) : undefined);
    case "boolean":
      return (value) => (value === true ? "true" : value === false ? "false" : undefined);
    case "enum":
    case "literal": {
      const texts = new Map<unknown, string>();
      for (const value of schema._zod.values ?? []) {
        if (value !== null && typeof value !== "string" && typeof value !== "boolean" && !Number.isFinite(value)) return undefined;
        texts.set(value, encodeAsciiJson(value));
      }
      return (value) => texts.get(value);
    }
    case "pipe":
      return writesDigits(def) ? (value) => (typeof value === "bigint" ? `"${value}"` : undefined) : undefined;
    default:
      return undefined;
  }
}

/** The writer of an object: its declared fields in the schema's order, an undefined optional one left out. */
function objectWriter({ shape, catchall }: z.core.$ZodObjectDef, open: Set<Schema>): JsonWriter | undefined {
  // Without `catchall` an undeclared key is left out; with `z.never()` it is refused; any other schema writes it.
  if (catchall !== undefined && catchall._zod.def.type !== "never") return undefined;
  const names = Object.keys(shape);
  if (names.includes("__proto__") || Object.getOwnPropertySymbols(shape).length > 0) return undefined;
  const fields: { readonly name: string; readonly label: string; readonly optional: boolean; readonly write: JsonWriter }[] = [];
  for (const name of names) {
    let field = shape[name] as Schema;
    // `.optional()` without a check of its own; not `z.exactOptional`, which refuses an undefined that is given.
    const optional = field._zod.def.type === "optional" && !field._zod.traits.has("$ZodExactOptional") && checksOf(field).length === 0;
    if (optional) field = (field._zod.def as z.core.$ZodOptionalDef).innerType;
    const write = writerOf(field, open);
    if (write === undefined) return undefined;
    fields.push({ name, label: `${encodeAsciiJson(name)}:`, optional, write });
  }
  const declared = new Set(names);
  const strict = catchall !== undefined;
  return (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    if (strict) for (const name in value) if (!declared.has(name)) return undefined;
    let text = "";
    for (const { name, label, optional, write } of fields) {
      const given = (value as Record<string, unknown>)[name];
      if (given === undefined && optional) continue;
      const written = write(given);
      if (written === undefined) return undefined;
      text += text === "" ? label + written : `,${label}${written}`;
    }
    return `{${text}}`;
  };
}
