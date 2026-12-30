/** The `Accept-Encoding` request header (RFC 9110 §12.5.3), as far as a binary route needs it: whether to send gzip. */

/** One coding and its weight: `gzip`, `br;q=0.8`, `*;q=0`; at most three decimals (§12.4.2). */
const CODING = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*;[ \t]*[qQ]=(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?))?$/;

/**
 * Whether `text` takes a gzip-compressed answer and does not prefer a plain one: `gzip`, its old name `x-gzip`, or `*`
 * where neither is named, with a weight above 0 and not below that of `identity`. A header that cannot be read takes
 * none, as no header does: the plain bytes are always an answer the client can read.
 */
export function takesGzip(text: string | undefined): boolean {
  if (text === undefined) return false;
  const weights = new Map<string, number>();
  for (const element of text.split(",")) {
    const coding = element.trim();
    // An empty element is allowed in a list (§5.6.1.2).
    if (coding === "") continue;
    const [, name, weight] = CODING.exec(coding) ?? [];
    if (name === undefined) return false;
    weights.set(name.toLowerCase(), weight === undefined ? 1 : Number(weight));
  }
  const gzip = weights.get("gzip") ?? weights.get("x-gzip") ?? weights.get("*") ?? 0;
  return gzip > 0 && gzip >= (weights.get("identity") ?? 0);
}
