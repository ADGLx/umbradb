import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { linkedPath, markdownLinks } from "../library-surface/documents.js";

/**
 * What the private sync documents test reads: the pages under `docs/private-sync/` and the vectors' page, their links
 * and headings as GitHub resolves them, and their prose with code blocks left out.
 */

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const DOCS = "docs/private-sync";
export const INDEX = `${DOCS}/README.md`;
export const VECTORS = "test/private-sync/vectors";
export const VECTORS_PAGE = `${VECTORS}/README.md`;

export const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

const exists = (file: string): boolean => {
  try {
    statSync(path.join(ROOT, file));
    return true;
  } catch {
    return false;
  }
};

/** Every page under `docs/private-sync/`, relative to the repository, sorted. */
export function docPages(): string[] {
  return (readdirSync(path.join(ROOT, DOCS), { recursive: true }) as string[])
    .filter((p) => p.endsWith(".md"))
    .map((p) => `${DOCS}/${p}`)
    .sort();
}

/** The pages written by a script from the code. */
export const GENERATED = Object.freeze(["manifest.md", "table-layout.md", "calls.md", "masks.md", "refusals.md"].map((p) => `${DOCS}/common/${p}`));

/** The pages of the server's side: what a client may skip. */
export const SERVER_SIDE = Object.freeze(["origin.md", "server-notes.md", "server-addon.md", "answer-at-a-height.md"].map((p) => `${DOCS}/ipir-sp/${p}`));

/** A heading's anchor as GitHub writes it: lower case, punctuation dropped, spaces as hyphens. */
export function slug(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/ /g, "-");
}

/** The lines of `text` outside fenced code blocks, with their numbers (from 1). */
export function proseLines(text: string): { readonly line: number; readonly text: string }[] {
  const out: { line: number; text: string }[] = [];
  let fence: string | null = null;
  text.split("\n").forEach((raw, i) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      return;
    }
    if (fence === null) out.push({ line: i + 1, text: raw });
  });
  return out;
}

/** The anchors of a page's headings, a repeated one numbered as GitHub numbers it. */
export function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const { text: line } of proseLines(text)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const base = slug(heading);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

/** A link of a page: its line, its target as written, the file it names (null for a URL) and its anchor. */
export interface PageLink {
  readonly line: number;
  readonly target: string;
  readonly file: string | null;
  readonly anchor: string | null;
}

/** The links of `page` (a file relative to the repository). */
export function pageLinks(page: string, text = read(page)): PageLink[] {
  return markdownLinks(text).map(({ line, target }) => {
    const hash = target.indexOf("#");
    const anchor = hash < 0 ? null : decodeURIComponent(target.slice(hash + 1));
    const named = target.startsWith("#") ? page : linkedPath(page, target);
    return { line, target, file: named, anchor };
  });
}

/** What is wrong with the links of `pages`: a file that does not exist, or an anchor no heading of it has. */
export function linkProblems(pages: readonly string[], text: (page: string) => string = read): string[] {
  const problems: string[] = [];
  for (const page of pages) {
    for (const link of pageLinks(page, text(page))) {
      if (link.file === null) continue;
      if (link.file !== page && !exists(link.file)) {
        problems.push(`${page}:${link.line}: ${link.target}: ${link.file} does not exist`);
        continue;
      }
      if (link.anchor !== null && link.file.endsWith(".md") && !anchors(text(link.file)).has(link.anchor)) {
        problems.push(`${page}:${link.line}: ${link.target}: ${link.file} has no heading #${link.anchor}`);
      }
    }
  }
  return problems;
}

/** The pages and paths reached from `start` by links, through the pages of `within` only. */
export function reached(start: string, within: ReadonlySet<string>, text: (page: string) => string = read): Set<string> {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length > 0) {
    const page = queue.shift()!;
    for (const link of pageLinks(page, text(page))) {
      if (link.file === null || seen.has(link.file)) continue;
      seen.add(link.file);
      if (within.has(link.file)) queue.push(link.file);
    }
  }
  return seen;
}

/** The glossary of the index: per term, the words not used for it (the last column's quoted words). */
export function glossary(index: string): { readonly term: string; readonly notUsed: readonly string[] }[] {
  const section = index.split("\n## Glossary")[1] ?? "";
  return section
    .split("\n")
    .filter((line) => line.startsWith("| ") && !line.startsWith("| Term") && !line.startsWith("|---"))
    .map((line) => {
      const cells = line.split(" | ");
      const last = cells[cells.length - 1]!;
      return { term: cells[0]!.replace(/^\| /, ""), notUsed: [...last.matchAll(/"([^"]+)"/g)].map((m) => m[1]!) };
    });
}

/** Where `phrase` stands as words in `text` (case aside), with the line. */
export function phraseHits(text: string, phrase: string): number[] {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}-])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}-])`, "iu");
  return proseLines(text)
    .filter((l) => pattern.test(l.text))
    .map((l) => l.line);
}

/** The sentences of a page's prose, joined across its wrapped lines, with the line each starts on. */
export function sentences(text: string): { readonly line: number; readonly text: string }[] {
  const out: { line: number; text: string }[] = [];
  let current = "";
  let start = 0;
  for (const { line, text: raw } of proseLines(text)) {
    const t = raw.trim();
    if (t === "" || /^#{1,6}\s/.test(t) || t.startsWith("|")) {
      if (current !== "") out.push({ line: start, text: current });
      current = "";
      if (t.startsWith("|")) out.push({ line, text: t });
      continue;
    }
    if (/^([-*]|\d+\.)\s/.test(t) && current !== "") {
      out.push({ line: start, text: current });
      current = "";
    }
    if (current === "") start = line;
    current = current === "" ? t : `${current} ${t}`;
  }
  if (current !== "") out.push({ line: start, text: current });
  // Cut paragraphs into sentences at ". " followed by a capital or a code span.
  return out.flatMap((p) => p.text.split(/(?<=[.!?])\s+(?=[A-Z`*(])/).map((s) => ({ line: p.line, text: s })));
}

/** What of the earlier nullifier design a text holds: the second file, buckets, a short entry or a long record. */
export function nullifierLeftovers(file: string, body: string): string[] {
  const out: string[] = [];
  // The manifests a client refuses hold one with the old second name, and so does the record of their etags; the
  // manifest's page says it is refused.
  const refused = file === `${VECTORS}/manifest/refusals.json` || file === `${VECTORS}/manifest/etags.json`;
  body.split("\n").forEach((line, i) => {
    const at = `${file}:${i + 1}`;
    if (/nullifiers-next/.test(line) && !refused && !/no longer has/.test(line)) out.push(`${at}: nullifiers-next`);
    if (/\bbuckets?\b/i.test(line)) out.push(`${at}: a bucket`);
  });
  if (refused) return out;
  for (const { line, text: s } of sentences(body)) {
    if (/`nullifiers`[^.]*\b[34](?:-byte| bytes?)\b/.test(s) && !/`nullifiers-next`/.test(s)) out.push(`${file}:${line}: a nullifier entry of 3 or 4 bytes`);
    if (/ullifier[^.]*record[^.]*\b(?:36|40)(?:-byte| bytes?)\b|\b(?:36|40)-byte nullifier/i.test(s)) out.push(`${file}:${line}: a nullifier record of 36 or 40 bytes`);
    if (/ullifier/i.test(s) && /\btwo parts\b/i.test(s)) out.push(`${file}:${line}: a nullifier file in two parts`);
  }
  return out;
}

/**
 * Where a text, code blocks included, has a wallet fetch masks with a tag (`etag`, `If-Match`): the masks route has no
 * `ETag` and answers an `If-Match` naming a tag with 412. A line that names 412 or `precondition-failed` describes
 * that refusal and is not counted.
 */
export function masksWithTag(file: string, body: string): string[] {
  const lines = body.split("\n");
  const out: string[] = [];
  for (const m of body.matchAll(/\bmasks\b[^.;]*?\bwith\s+(?!no\b)[^.;]*?(?:\betags?\b|If-Match)/gi)) {
    const first = body.slice(0, m.index).split("\n").length;
    const span = lines.slice(first - 1, first + m[0].split("\n").length - 1).join("\n");
    if (!/\b412\b|precondition-failed/.test(span)) out.push(`${file}:${first}`);
  }
  return out;
}

/** Where a text says a route answers the add-on's `busy` as a failure of the server: it answers `503 server-busy`. */
export function busyAnswers(file: string, body: string): string[] {
  return sentences(body)
    .filter(({ text: s }) => /\bbusy\b|answers in flight|above the bound/i.test(s) && /\b500\b|internal-error/.test(s))
    .map(({ line }) => `${file}:${line}`);
}
