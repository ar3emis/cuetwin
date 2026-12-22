/**
 * Argument hygiene for agent tool calls.
 *
 * Small local models hand numbers back as strings, booleans as "true",
 * timecodes as "1:30" and reach for `start` when the schema says
 * `start_seconds`. Rejecting all of that outright turns every edit into a
 * coin toss; silently running whatever arrived (the old `{}` fallback) hides
 * real mistakes behind a confident "done". So arguments are nudged toward the
 * schema first, then validated strictly, and a failure spells out the shape
 * that was expected so the model can correct itself on the next round.
 *
 * No imports on purpose: the unit tests load this file standalone.
 */

export type JsonSchema = {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly enum?: readonly unknown[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly additionalProperties?: boolean;
};

export type ParsedToolArgs =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: string; raw: string };

export type ToolArgsValidation =
  | { ok: true }
  | { ok: false; error: string; expected: Record<string, string> };

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Turn the raw argument payload of a tool call into an object, or say why not.
 * A payload the model mangled (truncated JSON, a bare string, an array) must
 * never be executed as `{}` - that is how "delete everything after 2:00"
 * became "delete the selection".
 */
export function parseToolArgs(raw: unknown): ParsedToolArgs {
  if (raw === undefined || raw === null) return { ok: true, args: {} };
  if (isPlainObject(raw)) return { ok: true, args: raw };
  const text = String(raw).trim();
  if (!text) return { ok: true, args: {} };
  const clip = text.length > 200 ? `${text.slice(0, 200)}...` : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // A fenced block is the one common wrapper worth peeling; anything else
    // is a real parse failure the model should hear about.
    const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (!fenced) return { ok: false, error: 'Malformed tool arguments (not valid JSON).', raw: clip };
    try {
      parsed = JSON.parse(fenced[1]);
    } catch {
      return { ok: false, error: 'Malformed tool arguments (not valid JSON).', raw: clip };
    }
  }
  if (parsed === null) return { ok: true, args: {} };
  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'Tool arguments must be a JSON object.', raw: clip };
  }
  return { ok: true, args: parsed };
}

/** "12.5", "1:30", "01:02:03", "90s", "1m30s" -> seconds. null when it is not a time. */
export function parseTimeToSeconds(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const unit = s.match(/^(-?\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)$/);
  if (unit) return Number(unit[1]);
  const minutes = s.match(
    /^(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes)(?:\s*(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)?)?$/,
  );
  if (minutes) return Number(minutes[1]) * 60 + Number(minutes[2] || 0);
  if (/^\d+(:\d+){1,2}(\.\d+)?$/.test(s)) {
    const parts = s.split(':').map(Number);
    if (parts.some((n) => !Number.isFinite(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return parts[0] * 60 + parts[1];
  }
  return null;
}

/** "80%", "-32 dB", "4x" -> the number in front. */
function parseLooseNumber(s: string): number | null {
  const m = s.trim().match(/^(-?\d+(?:\.\d+)?)\s*(?:%|db|dbfs|x|px|fps)?$/i);
  return m ? Number(m[1]) : null;
}

const isSecondsKey = (key: string) => key === 'seconds' || /_seconds$/.test(key);

function primaryType(schema: JsonSchema): string | undefined {
  if (Array.isArray(schema.type)) return schema.type[0];
  if (typeof schema.type === 'string') return schema.type;
  if (schema.properties) return 'object';
  if (schema.items) return 'array';
  return undefined;
}

function coerce(schema: JsonSchema, value: unknown, key: string): unknown {
  if (value === undefined || value === null) return value;

  if (schema.enum && typeof value === 'string') {
    const wanted = value.trim().toLowerCase();
    const hit = schema.enum.find((e) => typeof e === 'string' && e.toLowerCase() === wanted);
    if (hit !== undefined) return hit;
  }

  switch (primaryType(schema)) {
    case 'object': {
      if (typeof value === 'string') {
        try {
          const parsed: unknown = JSON.parse(value);
          if (isPlainObject(parsed)) value = parsed;
        } catch {
          /* leave it - validation reports the type */
        }
      }
      if (!isPlainObject(value)) return value;
      const props = schema.properties || {};
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        // null means "not given" from every model we have seen; a stray null
        // would otherwise fail as "expected string" on an optional argument.
        if (v === undefined || v === null) continue;
        out[k] = props[k] ? coerce(props[k], v, k) : v;
      }
      return out;
    }
    case 'array': {
      let list: unknown = value;
      if (typeof value === 'string') {
        const s = value.trim();
        if (s.startsWith('[')) {
          try {
            list = JSON.parse(s);
          } catch {
            list = value;
          }
        }
        if (!Array.isArray(list)) {
          const scalarItems = !schema.items || primaryType(schema.items) !== 'object';
          list = scalarItems && s.includes(',') ? s.split(',').map((x) => x.trim()).filter(Boolean) : [value];
        }
      } else if (!Array.isArray(value)) {
        list = [value];
      }
      const items = schema.items;
      return items ? (list as unknown[]).map((item) => coerce(items, item, key)) : list;
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'string') return value;
      const n = isSecondsKey(key) ? (parseTimeToSeconds(value) ?? parseLooseNumber(value)) : parseLooseNumber(value);
      return n == null ? value : n;
    }
    case 'boolean': {
      if (typeof value === 'string') {
        const s = value.trim().toLowerCase();
        if (['true', 'yes', 'on', '1'].includes(s)) return true;
        if (['false', 'no', 'off', '0'].includes(s)) return false;
        return value;
      }
      if (value === 1) return true;
      if (value === 0) return false;
      return value;
    }
    case 'string': {
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      return value;
    }
    default:
      return value;
  }
}

/**
 * Nudge a value toward the schema's types without inventing anything:
 * "12.5" -> 12.5, "true" -> true, "1:30" -> 90 for `*_seconds`, "Dissolve"
 * -> "dissolve" for an enum, "c1, c2" -> ["c1", "c2"] for an array. Values
 * that cannot be read are left as they are for validation to report.
 */
export function coerceToolArgs(schema: JsonSchema, value: unknown): unknown {
  return coerce(schema, value, '');
}

/**
 * Keys the model reaches for when it has not read the schema closely.
 * An alias is honoured only when the tool actually has the canonical key,
 * the model did not also send the canonical key, and the alias is not itself
 * a parameter of that tool - so train_edit_style's own `name` is never
 * hijacked into a name_query filter and generate_voice keeps its `text`.
 */
const ARG_ALIASES: Readonly<Record<string, readonly string[]>> = {
  name_query: ['media', 'query', 'name', 'file', 'filename', 'media_name', 'asset_name', 'clip_name', 'search'],
  asset_id: ['media_id', 'id'],
  clip_id: ['id', 'clip'],
  clip_ids: ['ids', 'clips'],
  in_seconds: ['in', 'start', 'from', 'start_sec', 'start_seconds', 'source_in', 'src_in', 'in_point'],
  out_seconds: ['out', 'end', 'to', 'end_sec', 'end_seconds', 'source_out', 'src_out', 'out_point'],
  start_seconds: ['start', 'from', 'start_sec', 'in_seconds', 'begin', 'start_time'],
  end_seconds: ['end', 'to', 'end_sec', 'out_seconds', 'end_time'],
  seconds: ['at', 'at_seconds', 'time', 'timecode', 'position', 'start_seconds'],
  at_seconds: ['at', 'seconds', 'time', 'timecode'],
  duration_seconds: ['duration', 'length', 'length_seconds'],
  text: ['title', 'label', 'caption', 'content'],
  script: ['text', 'content', 'words'],
  volume: ['gain', 'level'],
  action: ['state', 'command'],
  style_id: ['style', 'id', 'name'],
  steps: ['count', 'n', 'times'],
  replace_clip_ids: ['replace'],
  asset_names: ['names', 'files'],
  themes: ['acts', 'sections'],
};

const camelToSnake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/** Rename aliased keys to the schema's own names. Unknown keys are left for validation. */
export function applyArgAliases(schema: JsonSchema, args: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties || {};
  const out: Record<string, unknown> = { ...args };
  for (const canonical of Object.keys(props)) {
    if (canonical in out) continue;
    for (const alias of ARG_ALIASES[canonical] || []) {
      if (alias in props || !(alias in out)) continue;
      out[canonical] = out[alias];
      delete out[alias];
      break;
    }
  }
  // clipId -> clip_id, replaceClipIds -> replace_clip_ids, and so on.
  for (const key of Object.keys(out)) {
    if (key in props) continue;
    const snake = camelToSnake(key);
    if (snake !== key && snake in props && !(snake in out)) {
      out[snake] = out[key];
      delete out[key];
    }
  }
  return out;
}

// Validate the JSON Schema subset used by the internal tool catalog.
export function validate(schema: any, value: any, at = 'arguments'): void {
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${at}: unsupported value.`);
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some((t: string) => t === type || (t === 'integer' && Number.isInteger(value)))) throw new Error(`${at}: expected ${schema.type}.`);
  if (typeof value === 'number' && (!Number.isFinite(value) || value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) throw new Error(`${at}: invalid number.`);
  if (type === 'object') {
    for (const key of schema.required || []) if (!(key in value)) throw new Error(`${at}.${key} is required.`);
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) throw new Error(`${at}.${key}: unknown argument.`);
      validate(schema.properties[key], item, `${at}.${key}`);
    }
  }
  if (type === 'array') {
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? 1000)) throw new Error(`${at}: invalid array length.`);
    for (const item of value) if (schema.items) validate(schema.items, item, at);
  }
}

function typeLabel(schema: JsonSchema): string {
  if (schema.enum) return `one of ${schema.enum.map((e) => JSON.stringify(e)).join(' | ')}`;
  const type = primaryType(schema) || 'any';
  if (type === 'array') return `array of ${schema.items ? typeLabel(schema.items) : 'any'}`;
  return type;
}

/** One line per parameter, for the `expected` half of a validation failure. */
export function describeToolParams(schema: JsonSchema): Record<string, string> {
  const out: Record<string, string> = {};
  const required = new Set(schema.required || []);
  for (const [key, prop] of Object.entries(schema.properties || {})) {
    const desc = (prop.description || '').trim();
    const short = desc.length > 140 ? `${desc.slice(0, 137)}...` : desc;
    out[key] = `${typeLabel(prop)}${required.has(key) ? ' (required)' : ''}${short ? `: ${short}` : ''}`;
  }
  if (!Object.keys(out).length) out['(none)'] = 'this tool takes no arguments';
  return out;
}

/** Strict check after coercion. On failure the model gets the reason and the full parameter list. */
export function validateToolArgs(schema: JsonSchema, value: unknown): ToolArgsValidation {
  try {
    validate(schema, value);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      expected: describeToolParams(schema),
    };
  }
}
