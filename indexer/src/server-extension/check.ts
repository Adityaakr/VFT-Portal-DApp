import {
  FieldNode,
  FragmentDefinitionNode,
  GraphQLInputType,
  GraphQLNamedType,
  GraphQLSchema,
  Kind,
  OperationDefinitionNode,
  SelectionSetNode,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isObjectType,
  isInterfaceType,
  parse,
  valueFromASTUntyped,
  visit,
} from "graphql";

/**
 * Request check of the GraphQL API (loaded by squid-graphql-server from
 * lib/server-extension/check.js). Audit 2026-12-03, M-24 / P4B-08 and P4B-09.
 *
 * The server's own size estimate (--max-response-size, with @byteWeight in schema.graphql)
 * prices rows and heavy fields; what it cannot see is cost that does not come from rows: many
 * aliases of one field, deep or fragment-multiplied selections, and filters or sorts that make
 * Postgres scan a large table. Those are refused here, before any SQL runs.
 *
 * The limits leave room for every query the Tokenator frontend sends (at most 4 root fields,
 * 4 aliases, about 50 fields and 4 levels; filters on Coin.name only).
 */
export const LIMITS = {
  /** Field selections after expanding fragments (an alias counts as one more selection). */
  maxSelections: 300,
  /** Aliased fields after expanding fragments. */
  maxAliases: 16,
  /** Nesting of fields; introspection (__schema, __type) may go deeper, once per request. */
  maxDepth: 6,
  maxIntrospectionDepth: 16,
  /** Nesting and number of fields of the input values (where, orderBy, ...). */
  maxInputDepth: 8,
  maxInputFields: 200,
  /**
   * Bytes of one alias, and of all aliases after expanding fragments. An alias is the key of
   * every object it appears in, so a long one multiplies the response by the number of rows:
   * one 60 000-character alias made the server build 97 to 458 MiB for a 60 kB request
   * (re-check 2026-12-04, RCE-01). The frontend's longest alias is 12 characters.
   */
  maxAliasBytes: 32,
  maxAliasBytesTotal: 1024,
  /** Bytes of a field name (the key when there is no alias); the schema's longest is 30. */
  maxNameBytes: 64,
  /**
   * Values an aliased scalar adds to the answer: each aliased scalar times the rows of the list
   * it is in (re-check 2026-12-04, RCE-01). The server's size estimate prices a scalar once
   * however many aliases select it, so 16 aliases of a field repeated its value 16 times per
   * row unpriced. The frontend aliases lists only, never a scalar.
   */
  maxAliasedCells: 1000,
  /**
   * Bytes the answer can take at most, every field priced at its stored cap (FIELD_BYTES) and
   * every alias counted (G3 review 2026-12-08, RCE-01 residual). The server's own estimate
   * prices `raw` once per row however many aliases select it, and its cap of 120 000 nodes
   * admits about 7.5 MB: `memcoinFactoryEvents(limit: 234) { raw a: raw }` was 87 bytes asking
   * for 7.3 MiB. The frontend's largest query (the curve board) is priced at about 2.4 MB.
   */
  maxResponseBytes: 4 * 1024 * 1024,
};

/**
 * Bytes a field's value takes at most in a JSON answer, from the caps of src/sanitize.ts: a
 * character is at most 4 bytes of UTF-8 (a UTF-16 code unit at most 3), and `"` or `\` is
 * escaped to 2. Must stay at or above `@byteWeight` x 64 in schema.graphql (a test checks it).
 * Anything not listed costs DEFAULT_FIELD_BYTES.
 */
export const FIELD_BYTES: Record<string, number> = {
  // MAX_RAW_JSON_LENGTH code units of JSON, each at most 3 bytes once encoded.
  "MemcoinFactoryEvent.raw": 3 * 16 * 1024,
  // Static program metadata of about 4 kB.
  "Factory.meta": 8 * 1024,
  "Factory.coinMeta": 8 * 1024,
  // MAX_NAME_LENGTH, MAX_SYMBOL_LENGTH, MAX_DESCRIPTION_LENGTH characters.
  "Coin.name": 4 * 64,
  "Coin.symbol": 4 * 16,
  "Coin.description": 4 * 512,
  // MAX_URL_LENGTH characters.
  "Coin.website": 4 * 256,
  "Coin.telegram": 4 * 256,
  "Coin.twitter": 4 * 256,
  "Coin.discord": 4 * 256,
  "Coin.tokenomics": 4 * 256,
  "Coin.image": 4 * 256,
  // 16 addresses (68 bytes each with quotes and comma).
  "Coin.admins": 16 * 72,
  "Coin.excludedHolders": 4 * 72,
  // MAX_REASON_LENGTH characters.
  "CurveLaunch.failReason": 4 * 512,
  // 1 026 hex characters; 512 characters of JSON (each at most 2 bytes escaped).
  "BridgeEvent.payload": 1024 + 64,
  "AdminChange.change": 2 * 512,
};

/** A scalar not in FIELD_BYTES: an id, a number, a date or a short enum, with its key. */
export const DEFAULT_FIELD_BYTES = 96;

/** Rows of a connection's `edges` when `first` is not a number the check can read (openreader's default). */
const CONNECTION_DEFAULT_ROWS = 100;

/**
 * Rows a list of entities may ask for at most, and every such list must say how many (G5 review
 * 2026-12-08, G5-E-01). The database returns what the query's `limit` asks for and nothing else
 * bounds it: `Coin.balances` without `limit` was priced (here and by openreader's @cardinality) as
 * 1 000 or 100 rows, returned all 150 000 holders, and a 153-byte request made the server build
 * 24.6 MiB. The frontend's largest list is 1 000 rows, and each of its lists has a limit.
 */
export const MAX_LIST_ROWS = 1000;

/**
 * Whether introspection (`__schema`, `__type`) is served. Off in production (re-check
 * 2026-12-04, RCE-12): the frontend never introspects, and an introspection answer is the
 * largest one a query can get without rows. serve.ts sets NODE_ENV=production for the server
 * process when DEPLOY_ENV=production, which also turns off Apollo's own introspection.
 */
export function introspectionAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production";
}

/** Substring operators: a leading-wildcard LIKE/ILIKE that no b-tree index serves. */
const PATTERN_OPS = [
  "not_containsInsensitive",
  "containsInsensitive",
  "not_contains",
  "contains",
  "not_startsWith",
  "startsWith",
  "not_endsWith",
  "endsWith",
];

/** Where substring search is allowed: small tables, and the frontend's coin search. */
export const PATTERN_FILTER_ALLOWED: Record<string, readonly string[]> = {
  Coin: ["name", "symbol"],
};

/**
 * Large text that is never filtered or sorted on: no index, and a comparison reads every value
 * (MemcoinFactoryEvent.raw is up to 16 KiB per row, Factory.meta/coinMeta several KiB,
 * BridgeEvent.payload up to 1 KiB, AdminChange.change up to 512 characters of JSON).
 */
export const UNFILTERABLE_FIELDS = new Set([
  "raw",
  "payload",
  "meta",
  "coinMeta",
  "description",
  "failReason",
  "change",
]);

const ORDER_SUFFIX = /_(ASC|DESC)(_NULLS_(FIRST|LAST))?$/;

export class QueryRefused extends Error {}

interface Cost {
  selections: number;
  aliases: number;
  /** Bytes of the aliases: priced like the rest, so a fragment spread N times counts N times. */
  aliasBytes: number;
  /** Aliased scalars times the rows they appear in (see LIMITS.maxAliasedCells). */
  aliasedCells: number;
  /** Deepest data field, and deepest field inside __schema/__type. */
  depth: number;
  introspectionDepth: number;
  introspection: number;
  /** Input object fields in arguments: part of the cost, so a fragment spread N times counts N times. */
  inputFields: number;
  /** Bytes of the answer at most: FIELD_BYTES per selected scalar, times the rows it is in. */
  bytes: number;
}

/**
 * Throws QueryRefused when `operation` exceeds LIMITS or filters/sorts in a way the API does
 * not serve. `fragments` are the named fragments of the document.
 */
export function checkOperation(
  schema: GraphQLSchema,
  operation: OperationDefinitionNode,
  fragments: Map<string, FragmentDefinitionNode>,
  variables: Record<string, unknown> | undefined,
  options: { introspection?: boolean } = {}
): Cost {
  const introspectionServed = options.introspection ?? true;
  if (operation.operation !== "query") {
    throw new QueryRefused(`only queries are served, not ${operation.operation}s`);
  }
  const root = schema.getQueryType();
  if (!root) throw new QueryRefused("no query type");

  const values = withDefaults(operation, variables);
  const memo = new Map<string, Cost>();
  const inFlight = new Set<string>();

  const visitSet = (
    set: SelectionSetNode,
    parent: GraphQLNamedType | undefined,
    depth: number,
    introspection: boolean,
    connectionRows?: number
  ): Cost => {
    const total: Cost = {
      selections: 0,
      aliases: 0,
      aliasBytes: 0,
      aliasedCells: 0,
      depth: 0,
      introspectionDepth: 0,
      introspection: 0,
      inputFields: 0,
      bytes: 0,
    };
    for (const sel of set.selections) {
      let c: Cost;
      if (sel.kind === Kind.FIELD) {
        c = visitField(sel, parent, depth + 1, introspection, connectionRows);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const type = sel.typeCondition ? schema.getType(sel.typeCondition.name.value) : parent;
        c = visitSet(sel.selectionSet, type ?? undefined, depth, introspection, connectionRows);
      } else {
        c = visitFragment(sel.name.value, depth, introspection, connectionRows);
      }
      add(total, c);
    }
    return total;
  };

  // A fragment costs the same wherever it is spread, relative to where it is spread: memoised,
  // so a fragment used many times (or a chain of them) is priced, never expanded.
  const visitFragment = (
    name: string,
    depth: number,
    introspection: boolean,
    connectionRows: number | undefined
  ): Cost => {
    const fragment = fragments.get(name);
    if (!fragment) throw new QueryRefused(`unknown fragment ${name}`);
    const key = `${name}:${introspection}:${connectionRows}`;
    let rel = memo.get(key);
    if (!rel) {
      if (inFlight.has(key)) throw new QueryRefused(`fragment ${name} spreads itself`);
      inFlight.add(key);
      const type = schema.getType(fragment.typeCondition.name.value) ?? undefined;
      rel = visitSet(fragment.selectionSet, type, 0, introspection, connectionRows);
      inFlight.delete(key);
      memo.set(key, rel);
    }
    return {
      ...rel,
      depth: rel.depth && rel.depth + depth,
      introspectionDepth: rel.introspectionDepth && rel.introspectionDepth + depth,
    };
  };

  const visitField = (
    field: FieldNode,
    parent: GraphQLNamedType | undefined,
    depth: number,
    introspection: boolean,
    connectionRows: number | undefined
  ): Cost => {
    const name = field.name.value;
    checkName(name, "field name", LIMITS.maxNameBytes);
    const aliasBytes = field.alias ? checkName(field.alias.value, "alias", LIMITS.maxAliasBytes) : 0;
    const isIntrospection = introspection || name === "__schema" || name === "__type";
    if (!introspectionServed && (name === "__schema" || name === "__type")) {
      throw new QueryRefused("introspection is not served by this API");
    }
    const own: Cost = {
      selections: 1,
      aliases: field.alias ? 1 : 0,
      aliasBytes,
      aliasedCells: field.alias && !field.selectionSet ? 1 : 0,
      depth: isIntrospection ? 0 : depth,
      introspectionDepth: isIntrospection ? depth : 0,
      introspection: !introspection && isIntrospection ? 1 : 0,
      inputFields: 0,
      // A leaf at its cap; an object or list adds its key and braces to what is inside.
      // Introspection answers are bounded by the depth and count caps instead.
      bytes: isIntrospection
        ? 0
        : field.selectionSet
          ? DEFAULT_FIELD_BYTES
          : (parent && FIELD_BYTES[`${parent.name}.${name}`]) ?? DEFAULT_FIELD_BYTES,
    };
    const def =
      parent && (isObjectType(parent) || isInterfaceType(parent))
        ? parent.getFields()[name]
        : undefined;
    if (def) {
      // Counted per field and carried in the cost, not in one running total: a fragment's cost
      // is memoised, so a running total would count its arguments once however often it is
      // spread (review 2026-12-04, R-12).
      const budget = { fields: 0 };
      for (const arg of field.arguments ?? []) {
        const argDef = def.args.find((a) => a.name === arg.name.value);
        if (!argDef) continue;
        const value = valueFromASTUntyped(arg.value, values);
        checkInput(argDef.type, value, 1, budget);
      }
      own.inputFields = budget.fields;
    }
    if (field.selectionSet) {
      const type = def ? getNamedType(def.type) : undefined;
      // A connection's edges are at most `first` rows (G3 review, G3E-06).
      const rowsOfEdges =
        type && type.name.endsWith("Connection") ? connectionFirst(field, values) : undefined;
      if (rowsOfEdges !== undefined && rowsOfEdges > MAX_LIST_ROWS) {
        throw new QueryRefused(`${name} asks for ${rowsOfEdges} rows; the limit is ${MAX_LIST_ROWS}`);
      }
      const inner = visitSet(field.selectionSet, type, depth, isIntrospection, rowsOfEdges);
      // What is inside a list appears once per row.
      if (def && isListType(isNonNullType(def.type) ? def.type.ofType : def.type)) {
        const rows =
          connectionRows !== undefined && name === "edges" && parent?.name.endsWith("Connection")
            ? connectionRows
            : isIntrospection
              ? UNPRICED_LIST_ROWS
              : listRows(field, values);
        inner.aliasedCells *= rows;
        inner.bytes *= rows;
      }
      add(own, inner);
    }
    return own;
  };

  const cost = visitSet(operation.selectionSet, root, 0, false);
  if (cost.depth > LIMITS.maxDepth) {
    throw new QueryRefused(`query is nested deeper than ${LIMITS.maxDepth} levels`);
  }
  if (cost.introspectionDepth > LIMITS.maxIntrospectionDepth) {
    throw new QueryRefused(`query is nested deeper than ${LIMITS.maxIntrospectionDepth} levels`);
  }
  if (cost.introspection > 1) {
    throw new QueryRefused("at most one __schema or __type field per request");
  }
  if (cost.inputFields > LIMITS.maxInputFields) {
    throw new QueryRefused(`arguments have more than ${LIMITS.maxInputFields} fields`);
  }
  if (cost.aliases > LIMITS.maxAliases) {
    throw new QueryRefused(`query uses ${cost.aliases} aliases; the limit is ${LIMITS.maxAliases}`);
  }
  if (cost.aliasedCells > LIMITS.maxAliasedCells) {
    throw new QueryRefused(
      `aliased fields repeat ${cost.aliasedCells} values; the limit is ${LIMITS.maxAliasedCells}: ` +
        "alias lists, not scalars, or ask for fewer rows"
    );
  }
  if (cost.aliasBytes > LIMITS.maxAliasBytesTotal) {
    throw new QueryRefused(
      `aliases take ${cost.aliasBytes} bytes; the limit is ${LIMITS.maxAliasBytesTotal}`
    );
  }
  if (cost.selections > LIMITS.maxSelections) {
    throw new QueryRefused(
      `query selects ${cost.selections} fields; the limit is ${LIMITS.maxSelections}`
    );
  }
  if (cost.bytes > LIMITS.maxResponseBytes) {
    throw new QueryRefused(
      `the answer could take ${cost.bytes} bytes; the limit is ${LIMITS.maxResponseBytes}: ` +
        "ask for fewer rows or fields"
    );
  }
  return cost;
}

/**
 * The variables execution sees: the supplied ones over the defaults of the operation's
 * variable definitions. A variable the client leaves out takes its default, so the default is
 * checked like a supplied value (review 2026-12-04, R-12). A supplied null stays null.
 */
function withDefaults(
  operation: OperationDefinitionNode,
  variables: Record<string, unknown> | undefined
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const def of operation.variableDefinitions ?? []) {
    if (def.defaultValue) values[def.variable.name.value] = valueFromASTUntyped(def.defaultValue);
  }
  for (const [name, value] of Object.entries(variables ?? {})) {
    if (value !== undefined) values[name] = value;
  }
  return values;
}

/** Rows an introspection list is priced at: introspection is bounded by depth and count instead. */
const UNPRICED_LIST_ROWS = 1;

/**
 * The rows a list field returns at most: its `limit` (or `first`), which must be a number of at
 * most MAX_LIST_ROWS (G5-E-01). A list without one is refused, nested or not.
 */
function listRows(field: FieldNode, values: Record<string, unknown>): number {
  const name = field.alias?.value ?? field.name.value;
  for (const arg of field.arguments ?? []) {
    if (arg.name.value !== "limit" && arg.name.value !== "first") continue;
    const value = valueFromASTUntyped(arg.value, values);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) break;
    if (value > MAX_LIST_ROWS) {
      throw new QueryRefused(`${name} asks for ${value} rows; the limit is ${MAX_LIST_ROWS}`);
    }
    return value;
  }
  throw new QueryRefused(`${name} is a list: give it a limit of at most ${MAX_LIST_ROWS} rows`);
}

/** The edges of a connection: its `first` when it is a number, else openreader's default. */
function connectionFirst(field: FieldNode, values: Record<string, unknown>): number {
  for (const arg of field.arguments ?? []) {
    if (arg.name.value !== "first") continue;
    const value = valueFromASTUntyped(arg.value, values);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return CONNECTION_DEFAULT_ROWS;
}

/** The UTF-8 length of a name, refused above `max` bytes. */
function checkName(name: string, what: string, max: number): number {
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes > max) throw new QueryRefused(`${what} longer than ${max} bytes`);
  return bytes;
}

function add(total: Cost, c: Cost) {
  total.selections += c.selections;
  total.aliases += c.aliases;
  total.aliasBytes += c.aliasBytes;
  total.aliasedCells += c.aliasedCells;
  if (!Number.isFinite(total.aliasedCells) || total.aliasedCells > 1e12) total.aliasedCells = Infinity;
  if (!Number.isFinite(total.aliasBytes) || total.aliasBytes > 1e9) total.aliasBytes = Infinity;
  total.bytes += c.bytes;
  if (!Number.isFinite(total.bytes) || total.bytes > 1e15) total.bytes = Infinity;
  total.introspection += c.introspection;
  total.inputFields += c.inputFields;
  if (!Number.isFinite(total.inputFields) || total.inputFields > 1e9) total.inputFields = Infinity;
  total.depth = Math.max(total.depth, c.depth);
  total.introspectionDepth = Math.max(total.introspectionDepth, c.introspectionDepth);
  if (!Number.isFinite(total.selections) || total.selections > 1e9) total.selections = Infinity;
}

/** Walks an argument value with its input type: depth, size, filters and sorts. */
function checkInput(
  type: GraphQLInputType,
  value: unknown,
  depth: number,
  budget: { fields: number }
): void {
  if (value === null || value === undefined) return;
  if (depth > LIMITS.maxInputDepth) {
    throw new QueryRefused(`arguments are nested deeper than ${LIMITS.maxInputDepth} levels`);
  }
  if (isNonNullType(type)) return checkInput(type.ofType, value, depth, budget);
  if (isListType(type)) {
    if (!Array.isArray(value)) return checkInput(type.ofType, value, depth, budget);
    for (const item of value) checkInput(type.ofType, item, depth + 1, budget);
    return;
  }
  if (isEnumType(type)) {
    if (/OrderByInput$/.test(type.name) && typeof value === "string") checkOrder(value);
    return;
  }
  if (!isInputObjectType(type) || typeof value !== "object") return;

  const entity = type.name.endsWith("WhereInput") ? type.name.slice(0, -"WhereInput".length) : undefined;
  const fields = type.getFields();
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    budget.fields += 1;
    if (budget.fields > LIMITS.maxInputFields) {
      throw new QueryRefused(`arguments have more than ${LIMITS.maxInputFields} fields`);
    }
    if (entity) checkFilter(entity, key);
    const field = fields[key];
    if (field) checkInput(field.type, inner, depth + 1, budget);
  }
}

function checkFilter(entity: string, key: string) {
  if (key === "AND" || key === "OR") return;
  // Keys are <field>_<operator> (field names have no underscore) or a relation's name.
  const op = PATTERN_OPS.find((o) => key.endsWith(`_${o}`));
  const field = key.split("_")[0];
  if (UNFILTERABLE_FIELDS.has(field)) {
    throw new QueryRefused(`${entity}.${field} cannot be filtered on`);
  }
  if (op && !(PATTERN_FILTER_ALLOWED[entity] ?? []).includes(field)) {
    throw new QueryRefused(
      `substring filter ${key} is not served on ${entity}; use _eq or _in, or an indexed field`
    );
  }
}

function checkOrder(value: string) {
  const path = value.replace(ORDER_SUFFIX, "").split("_");
  const field = path[path.length - 1];
  if (UNFILTERABLE_FIELDS.has(field)) {
    throw new QueryRefused(`cannot sort on ${field}`);
  }
}

/**
 * The gateway's check of a request's query text, before the server sees it (re-check
 * 2026-12-04, RCE-01): it parses, and every alias and field name is within LIMITS, counted in
 * the document as written (the server's check above also multiplies by fragment spreads).
 * Returns a refusal, or undefined when the text may be forwarded.
 */
export function precheckQueryText(query: string): { code: string; message: string } | undefined {
  let document;
  try {
    // The text is at most the gateway's request cap (64 KiB): parsing it is linear and cheap.
    document = parse(query, { noLocation: true });
  } catch (e) {
    return { code: "GRAPHQL_PARSE_FAILED", message: (e as Error).message.slice(0, 200) };
  }
  let aliasBytes = 0;
  let refusal: string | undefined;
  visit(document, {
    Field(node) {
      try {
        checkName(node.name.value, "field name", LIMITS.maxNameBytes);
        if (node.alias) aliasBytes += checkName(node.alias.value, "alias", LIMITS.maxAliasBytes);
      } catch (e) {
        refusal ??= (e as Error).message;
      }
    },
  });
  if (!refusal && aliasBytes > LIMITS.maxAliasBytesTotal) {
    refusal = `aliases take ${aliasBytes} bytes; the limit is ${LIMITS.maxAliasBytesTotal}`;
  }
  return refusal ? { code: "QUERY_REFUSED", message: `query refused: ${refusal}` } : undefined;
}

/** Fragments of the request's document; the operation's source holds the whole document. */
function documentFragments(operation: OperationDefinitionNode): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  const body = operation.loc?.source.body;
  if (!body) return fragments;
  for (const def of parse(body, { noLocation: true }).definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  }
  return fragments;
}

/** The hook squid-graphql-server calls for every operation: a string is the error returned. */
export async function requestCheck(req: {
  operation: OperationDefinitionNode;
  request: { variables?: Record<string, unknown> };
  schema: GraphQLSchema;
}): Promise<true | string> {
  try {
    checkOperation(
      req.schema,
      req.operation,
      documentFragments(req.operation),
      req.request.variables,
      { introspection: introspectionAllowed() }
    );
    return true;
  } catch (e) {
    if (e instanceof QueryRefused) return `query refused: ${e.message}`;
    throw e;
  }
}
