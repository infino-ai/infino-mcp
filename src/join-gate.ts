// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The check a statement across tables passes before infino_sql runs it, on an
// Infino Cloud account with the agent tools on: the service's `join_keys`
// says which columns the tables join on, found on their values. A statement
// joined on one of them - in its ON or WHERE, or as `col IN (SELECT col2 FROM
// other ...)` - runs. A read joined on other columns runs too, and its result
// names the keys found (`offKeyNote`), so a pairing on columns whose names
// merely read well is one rewrite away; a write joined that way is refused
// with the keys.
//
// A read is not refused for its join: refusals taught the model that
// statements across tables are refused, and it stopped writing them, reading
// each table apart and carrying values between them by hand. A join the
// service's keys miss is still a join the data may hold.

/** One join as `join_keys` returns it; only the two tables and the ready
 * predicate are read here. */
export interface Join {
  from_table: string;
  to_table: string;
  predicate: string;
}

/** What the gate decided: the statement runs as written, or is refused with
 * the keys the service found and the tables the statement spans. */
export type JoinGateVerdict =
  { kind: "run"; tables: string[]; keysAsked: boolean } | { kind: "refuse"; tables: string[]; keys: Join[] };

/** Words that follow a table name in a statement and are not its alias. */
const NOT_AN_ALIAS = new Set([
  "on",
  "where",
  "join",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "outer",
  "natural",
  "using",
  "group",
  "order",
  "limit",
  "offset",
  "having",
  "union",
  "except",
  "intersect",
  "and",
  "or",
  "not",
  "as",
  "set",
  "window",
  "qualify",
  "fetch",
  "for",
  "with",
  "select",
  "from",
  "values",
  "returning",
  "lateral",
  "tablesample",
]);

/** The table-valued search functions whose first argument names a table
 * and whose result is aliased as that table's rows. */
const SEARCH_FUNCTIONS = [
  "hybrid_search",
  "bm25_search",
  "bm25_search_prefix",
  "vector_search",
  "token_match",
  "exact_match",
];

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The graph functions: `graph_walk('<table>', '<seed table>', [ids], hops, k)`
 * and `graph_rank(...)` name two tables in their arguments and join nothing -
 * the walk is the service's, over the keys it verified - so the tables named
 * there are not a statement spanning tables. */
const GRAPH_FUNCTIONS = ["graph_walk", "graph_rank"];

/** `query` with every graph function's argument list blanked, so the tables
 * it names are not read as a JOIN the gate must hold to a key. */
export function withoutGraphCalls(query: string): string {
  return query.replace(new RegExp(`\\b(?:${GRAPH_FUNCTIONS.join("|")})\\s*\\([^)]*\\)`, "gi"), (call) =>
    call.replace(/[^()]/g, " "),
  );
}

/** `query` without its comments: a table or a join named in one is not in
 * the statement. Quoted text is kept as it is. */
export function withoutComments(query: string): string {
  let out = "";
  for (let i = 0; i < query.length;) {
    const c = query[i];
    if (c === "'" || c === '"') {
      const close = query.indexOf(c, i + 1);
      const end = close < 0 ? query.length : close + 1;
      out += query.slice(i, end);
      i = end;
    } else if (c === "-" && query[i + 1] === "-") {
      const nl = query.indexOf("\n", i);
      i = nl < 0 ? query.length : nl;
    } else if (c === "/" && query[i + 1] === "*") {
      const close = query.indexOf("*/", i + 2);
      out += " ";
      i = close < 0 ? query.length : close + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The known tables a statement names, as identifiers or as the string
 * argument of a search function, each once in the order given. */
export function tablesNamed(query: string, tables: readonly string[]): string[] {
  const named: string[] = [];
  for (const table of tables) {
    if (!table) continue;
    const re = new RegExp(`(?<![\\w.])${escapeRegex(table)}(?![\\w])`, "i");
    if (re.test(query) && !named.includes(table)) named.push(table);
  }
  return named;
}

/** Every alias a statement gives one of `tables`: `FROM issues i`,
 * `JOIN logs AS l`, `hybrid_search('chunks', ...) AS c`. Alias to table. */
export function aliasesOf(query: string, tables: readonly string[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const table of tables) {
    const plain = new RegExp(
      `(?<![\\w.'"])${escapeRegex(table)}(?![\\w])\\s+(?:as\\s+)?([A-Za-z_]\\w*)`,
      "gi",
    );
    for (const m of query.matchAll(plain)) {
      const alias = m[1];
      if (!NOT_AN_ALIAS.has(alias.toLowerCase()) && alias.toLowerCase() !== table.toLowerCase())
        aliases.set(alias.toLowerCase(), table);
    }
    const searched = new RegExp(
      `(?:${SEARCH_FUNCTIONS.join("|")})\\(\\s*'${escapeRegex(table)}'[^)]*\\)\\s+(?:as\\s+)?([A-Za-z_]\\w*)`,
      "gi",
    );
    for (const m of query.matchAll(searched)) {
      const alias = m[1];
      if (!NOT_AN_ALIAS.has(alias.toLowerCase()) && alias.toLowerCase() !== table.toLowerCase())
        aliases.set(alias.toLowerCase(), table);
    }
  }
  // A subquery or a CTE over one table stands for that table: its alias,
  // the CTE's name and any alias given the CTE are the table's. A join
  // written between two of them (each table grouped in a subquery, then the
  // two joined on their key) was refused before, its `e.id = c.id` naming no
  // table the check knew. A subquery or CTE over several tables stands for
  // none: the join inside it is held to a key on its own. Which of the
  // table's columns such a name carries is `carriedColumns`.
  for (const [name, { table }] of derivedTables(query, tables)) {
    if (!aliases.has(name)) aliases.set(name, table);
  }
  return aliases;
}

/** The columns each subquery alias and CTE name of a statement carries under
 * their own names (`selectedAsThemselves`), for the names that do not carry
 * every column: a name absent here stands for its table whatever column is
 * read through it. A column renamed or computed inside (`account AS id`,
 * `count(*) AS n`) is not the table's column of that name, so `name.column`
 * is the table's only for the columns listed. Names and columns in
 * lowercase. */
export function carriedColumns(query: string, tables: readonly string[]): Map<string, ReadonlySet<string>> {
  const carried = new Map<string, ReadonlySet<string>>();
  for (const [name, { columns }] of derivedTables(query, tables)) {
    if (columns !== "all") carried.set(name, columns);
  }
  return carried;
}

/** The single known table each subquery alias and CTE name of a statement
 * reads, with the columns it carries as themselves, and the same for each
 * alias given such a CTE (`FROM recent r`). Names in lowercase. */
function derivedTables(
  query: string,
  tables: readonly string[],
): Map<string, { table: string; columns: Set<string> | "all" }> {
  const derived = new Map<string, { table: string; columns: Set<string> | "all" }>();
  const only = (inner: string): string | null => {
    const named = tablesNamed(inner, tables);
    return named.length === 1 ? named[0] : null;
  };
  const ctes = new Map<string, { table: string; inner: string }>();
  for (const m of query.matchAll(CTE_START)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const inner = query.slice(open + 1, groupEnd(query, open) - 1);
    const table = only(inner);
    if (table) ctes.set(m[1].toLowerCase(), { table, inner });
  }
  for (let i = 0; i < query.length; i++) {
    const c = query[i];
    if (c === "'" || c === '"') {
      const close = query.indexOf(c, i + 1);
      i = close < 0 ? query.length : close;
      continue;
    }
    if (c !== "(") continue;
    const end = groupEnd(query, i);
    const inner = query.slice(i + 1, end - 1);
    if (!SUBQUERY_START.test(inner)) continue;
    const alias = /^\s*(?:as\s+)?([A-Za-z_]\w*)/i.exec(query.slice(end))?.[1];
    const table = only(inner);
    if (alias && table && !NOT_AN_ALIAS.has(alias.toLowerCase())) {
      derived.set(alias.toLowerCase(), { table, columns: selectedAsThemselves(inner) });
    }
  }
  for (const [cte, { table, inner }] of ctes) {
    const names = [cte];
    const aliased = new RegExp(
      `(?<![\\w.'"])${escapeRegex(cte)}(?![\\w])\\s+(?:as\\s+)?([A-Za-z_]\\w*)`,
      "gi",
    );
    for (const m of query.matchAll(aliased)) {
      const alias = m[1].toLowerCase();
      if (!NOT_AN_ALIAS.has(alias) && alias !== cte) names.push(alias);
    }
    // The CTE carries the same columns under every name it is read by.
    const columns = selectedAsThemselves(inner);
    for (const name of names) derived.set(name, { table, columns });
  }
  return derived;
}

/** The columns a query's top-level select list carries under their own
 * names, lowercase: `col`, `t.col` and `col AS col`, quoted or not; "all"
 * when the list holds `*` or `t.*`. An expression or a renamed column
 * carries nothing. */
function selectedAsThemselves(inner: string): Set<string> | "all" {
  const carried = new Set<string>();
  for (const item of topLevelSelectList(inner)) {
    const text = item.trim();
    if (/^(?:"?[A-Za-z_]\w*"?\s*\.\s*)?\*$/.test(text)) return "all";
    const m = /^(?:"?[A-Za-z_]\w*"?\s*\.\s*)?"?([A-Za-z_]\w*)"?(?:\s+(?:as\s+)?"?([A-Za-z_]\w*)"?)?$/i.exec(
      text,
    );
    if (!m) continue;
    const column = m[1].toLowerCase();
    if (column === (m[2] ?? m[1]).toLowerCase()) carried.add(column);
  }
  return carried;
}

/** The items of a query's first top-level select list: what lies between
 * its SELECT (and any DISTINCT) and the FROM at the same depth, split at the
 * commas at that depth. Empty when the query has no such list. */
function topLevelSelectList(query: string): string[] {
  const start = /^\s*select\s+(?:distinct\s+)?/i.exec(query);
  if (!start) return [];
  const items: string[] = [];
  let depth = 0;
  let from = start[0].length;
  for (let i = from; i < query.length; i++) {
    const c = query[i];
    if (c === "'" || c === '"') {
      const close = query.indexOf(c, i + 1);
      i = close < 0 ? query.length : close;
    } else if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    else if (depth === 0 && c === ",") {
      items.push(query.slice(from, i));
      from = i + 1;
    } else if (depth === 0 && /\s/.test(c) && /^\s+from\b/i.test(query.slice(i))) {
      items.push(query.slice(from, i));
      return items;
    }
  }
  items.push(query.slice(from));
  return items;
}

/** What stands in for the table of a column a derived name does not carry:
 * no table's name, so the column matches no key. */
const NOT_CARRIED = "<derived>";
const NO_LIMITS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/** A statement or predicate reduced to what its join condition is made of:
 * lowercase, aliases replaced by their tables, quotes and blanks gone. An
 * alias in `carried` is replaced only before the columns listed for it: a
 * column it renames or computes is no table's, and is marked so. */
export function normalizeSql(
  text: string,
  aliases: ReadonlyMap<string, string>,
  carried: ReadonlyMap<string, ReadonlySet<string>> = NO_LIMITS,
): string {
  let out = text.toLowerCase();
  for (const [alias, table] of aliases) {
    const columns = carried.get(alias);
    if (!columns) {
      out = out.replace(new RegExp(`(?<![\\w.])${escapeRegex(alias)}\\.`, "g"), `${table.toLowerCase()}.`);
      continue;
    }
    out = out.replace(
      new RegExp(`(?<![\\w.])${escapeRegex(alias)}\\.(["\`]?)([a-z_]\\w*)`, "g"),
      (_read, quote: string, column: string) =>
        `${columns.has(column) ? table.toLowerCase() : NOT_CARRIED}.${quote}${column}`,
    );
  }
  return out.replace(/["`]/g, "").replace(/\s+/g, "");
}

/** Whether `predicate` (`a.x = b.y`, either side possibly an expression) is
 * written in the statement, either way round, each column read through a
 * derived name counting as its table's only where the name carries it
 * (`carried`, see `carriedColumns`). */
export function predicateHolds(
  query: string,
  predicate: string,
  aliases: ReadonlyMap<string, string>,
  carried: ReadonlyMap<string, ReadonlySet<string>> = NO_LIMITS,
): boolean {
  const statement = normalizeSql(query, aliases, carried);
  const sides = predicate.split(/\s=\s/);
  if (sides.length !== 2) return statement.includes(normalizeSql(predicate, aliases));
  const [l, r] = sides.map((s) => normalizeSql(s, aliases));
  return statement.includes(`${l}=${r}`) || statement.includes(`${r}=${l}`);
}

/** A predicate's side as `table.column`, lowercase, when it is a plain
 * column; null for an expression. */
function plainSide(side: string): { table: string; column: string } | null {
  const m = /^\s*"?([A-Za-z_]\w*)"?\s*\.\s*"?([A-Za-z_]\w*)"?\s*$/.exec(side);
  return m ? { table: m[1].toLowerCase(), column: m[2].toLowerCase() } : null;
}

/** Whether the statement holds `predicate` as a semi-join: one side's column
 * `IN (SELECT <the other side's column> FROM <its table> ...)`, either way
 * round. The subquery's rows are the other table's values of the key, so the
 * statement pairs the tables on it as a JOIN on it would. The outer column is
 * named through an alias, as its table's name, or bare when the statement's
 * other table is the only one left for it. */
export function semiJoinHolds(
  query: string,
  predicate: string,
  tables: readonly string[],
  aliases: ReadonlyMap<string, string>,
): boolean {
  const sides = predicate.split(/\s=\s/);
  if (sides.length !== 2) return false;
  const [a, b] = sides.map(plainSide);
  if (!a || !b) return false;
  const lower = tables.map((t) => t.toLowerCase());
  const tableOf = (name: string): string | null => {
    const n = name.toLowerCase();
    const aliased = aliases.get(n);
    if (aliased) return aliased.toLowerCase();
    return lower.includes(n) ? n : null;
  };
  const semi =
    /(?:"?([A-Za-z_]\w*)"?\s*\.\s*)?"?([A-Za-z_]\w*)"?\s+in\s*\(\s*select\s+(?:distinct\s+)?(?:"?([A-Za-z_]\w*)"?\s*\.\s*)?"?([A-Za-z_]\w*)"?\s+from\s+"?([A-Za-z_]\w*)"?/gi;
  for (const m of query.matchAll(semi)) {
    const inner = tableOf(m[5]);
    if (!inner) continue;
    const innerColumn = m[4].toLowerCase();
    const outerColumn = m[2].toLowerCase();
    let outer = m[1] ? tableOf(m[1]) : null;
    if (!m[1]) {
      const rest = lower.filter((t) => t !== inner);
      outer = rest.length === 1 ? rest[0] : null;
    }
    if (!outer || outer === inner) continue;
    const held = (x: { table: string; column: string }, y: { table: string; column: string }) =>
      x.table === outer && x.column === outerColumn && y.table === inner && y.column === innerColumn;
    if (held(a, b) || held(b, a)) return true;
  }
  return false;
}

/** The set operators that put one query's rows after another's: the
 * branches they separate join nothing to each other. */
const SET_OPERATOR = /\b(?:union(?:\s+all)?|intersect|except)\b/gi;
/** The opening of a subquery inside parentheses. */
const SUBQUERY_START = /^\s*(?:select|with)\b/i;
/** A CTE's name and the parenthesis its query opens with: `WITH r AS (`,
 * `, s AS (`. */
const CTE_START = /(?:\bwith\s+(?:recursive\s+)?|,\s*)([A-Za-z_]\w*)\s+as\s*\(/gi;
/** A FROM list that names several sources (`FROM a, b`): a join. */
const FROM_LIST =
  /\bfrom\b([\s\S]*?)(?:\bwhere\b|\bgroup\b|\border\b|\blimit\b|\bhaving\b|\bwindow\b|\bqualify\b|$)/gi;

/** The index just past the parenthesised group that opens at `open`, quotes
 * skipped; the text's end when the group is never closed. */
function groupEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      i = close < 0 ? text.length : close;
    } else if (c === "(") depth += 1;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return text.length;
}

/** A quoted text that can name a table: one identifier, as a search
 * function's first argument does (`'chunks'`). Any other quoted text is a
 * value, whatever words it holds. */
const QUOTED_NAME = /^['"][A-Za-z_]\w*['"]$/;

/** `text` with its subqueries taken out and blanked, and the subqueries
 * themselves, at whatever depth they sit (inside a function call's
 * arguments too). A parenthesised group that is not a query - a function's
 * arguments, a search function's table - stays in place; a quoted value is
 * blanked, a quoted name kept. */
function splitSubqueries(text: string): { outer: string; subqueries: string[] } {
  let outer = "";
  const subqueries: string[] = [];
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const close = text.indexOf(c, i + 1);
      const end = close < 0 ? text.length : close + 1;
      const quoted = text.slice(i, end);
      outer += QUOTED_NAME.test(quoted) ? quoted : " ".repeat(quoted.length);
      i = end;
    } else if (c === "(") {
      const end = groupEnd(text, i);
      const inner = text.slice(i + 1, Math.max(i + 1, end - 1));
      if (SUBQUERY_START.test(inner)) {
        subqueries.push(inner);
        outer += " ".repeat(end - i);
      } else {
        const nested = splitSubqueries(inner);
        outer += `(${nested.outer})`;
        subqueries.push(...nested.subqueries);
      }
      i = end;
    } else {
      outer += c;
      i += 1;
    }
  }
  return { outer, subqueries };
}

/** `text` cut at its set operators outside parentheses and quotes. */
function setBranches(text: string): string[] {
  const { outer } = splitSubqueries(text);
  const cuts: number[] = [];
  for (const m of outer.matchAll(SET_OPERATOR)) cuts.push(m.index ?? 0, (m.index ?? 0) + m[0].length);
  const branches: string[] = [];
  let from = 0;
  for (let k = 0; k < cuts.length; k += 2) {
    branches.push(text.slice(from, cuts[k]));
    from = cuts[k + 1];
  }
  branches.push(text.slice(from));
  return branches;
}

/** Whether a statement joins known tables, so that its rows pair one
 * table's with another's and the pairing must be on a key the data holds:
 * two tables in one query's FROM or JOIN; a subquery over another table
 * than the query around it (`IN (SELECT ... FROM b)`, a correlated
 * subquery); or queries over different tables joined to each other (CTEs
 * JOINed, or listed in one FROM). Queries that only sit side by side join
 * nothing and run as written: the branches of a UNION, INTERSECT or EXCEPT
 * (a count per table, say), and subqueries over one table each in a SELECT
 * list with no table of its own. */
export function joinsTables(query: string, known: readonly string[]): boolean {
  for (const branch of setBranches(query)) {
    const { outer, subqueries } = splitSubqueries(branch);
    const own = tablesNamed(outer, known);
    if (own.length >= 2) return true;
    if (subqueries.some((sub) => joinsTables(sub, known))) return true;
    const below = [...new Set(subqueries.flatMap((sub) => tablesNamed(sub, known)))];
    if (own.length === 1 && below.some((table) => table !== own[0])) return true;
    if (own.length === 0 && below.length >= 2) {
      const joined =
        /\bjoin\b/i.test(outer) || [...outer.matchAll(FROM_LIST)].some((m) => m[1].includes(","));
      if (joined) return true;
    }
  }
  return false;
}

/** The gate. `known` is every table the statement may name; `keys` fetches
 * the service's joins among the named tables and is called only when the
 * statement joins two or more of them (`joinsTables`). Pass the statement
 * without its comments (`withoutComments`). */
export async function joinGate(
  query: string,
  known: readonly string[],
  keys: (tables: string[]) => Promise<Join[]>,
): Promise<JoinGateVerdict> {
  const unwalked = withoutGraphCalls(query);
  const tables = tablesNamed(unwalked, known);
  if (tables.length < 2) return { kind: "run", tables, keysAsked: false };
  if (!joinsTables(unwalked, known)) return { kind: "run", tables, keysAsked: false };
  const joins = (await keys(tables)).filter(
    (j) => tables.includes(j.from_table) && tables.includes(j.to_table),
  );
  // Two tables the service found no key between: nothing to hold the
  // statement to; it runs as written.
  if (joins.length === 0) return { kind: "run", tables, keysAsked: true };
  const aliases = aliasesOf(query, tables);
  const carried = carriedColumns(query, tables);
  if (joins.some((j) => predicateHolds(query, j.predicate, aliases, carried)))
    return { kind: "run", tables, keysAsked: true };
  if (joins.some((j) => semiJoinHolds(query, j.predicate, tables, aliases)))
    return { kind: "run", tables, keysAsked: true };
  return { kind: "refuse", tables, keys: joins };
}

/** What a read joined on other columns than the keys found comes back with:
 * it ran as written, and the keys found on the tables' values are named, so
 * a wrong pairing is one rewrite away. A read is never refused for its join:
 * a refusal taught the model that statements across tables are refused, and
 * it stopped writing them. */
export function offKeyNote(verdict: { tables: string[]; keys: Join[] }, rows: number): string {
  const list = verdict.keys.map((j) => j.predicate).join("; ");
  return (
    `The statement joins ${verdict.tables.join(", ")} on columns infino_join_keys did not find, and ran as ` +
    `written${rows === 0 ? ", returning no rows" : ""}. The keys found on their values: ${list}.` +
    (rows === 0
      ? " Rewrite the join on one of these."
      : " If the rows look wrong, rewrite the join on one of these.")
  );
}

/** The refusal's text: what was spanned, what joins it, what to do. */
export function joinRefusal(tool: string, verdict: { tables: string[]; keys: Join[] }): string {
  const list = verdict.keys.map((j) => `  ${j.predicate}`).join("\n");
  return (
    `${tool} refused: the statement spans ${verdict.tables.join(", ")} without a key Infino Cloud found on their ` +
    `values. infino_join_keys says they join on:\n${list}\nRewrite the statement with one of these as its ON (or ` +
    "WHERE) condition and run it again; a subquery or a condition on other columns is not a join the data supports."
  );
}
