// What the next version of the library holds, and what of it is new, decided from the last version and
// never from which pictures happen to lie in images/ (T5638): most checkouts hold only some of them.

const FILES = "https://docs.smithable.ai/images/files";

/** An index entry as a version has it: each file named by its SHA-256, so it never changes. */
export const asVersioned = (x) => ({
  ...x,
  url: `${FILES}/${x.sha256}.webp`,
  ...(x.widths ? { widths: x.widths.map((w) => ({ ...w, url: `${FILES}/${w.sha256}.webp` })) } : {}),
});

const byId = (entries) => new Map(entries.map((e) => [e.id, e]));

/**
 * Refuses entries that would lose or change one of the last version without its id being named.
 * `gone` are the ids taken out of the manifest, which leave on purpose. A published id never gets
 * another picture, named or not.
 */
export function assertKept(last, entries, named = [], gone = () => false) {
  const now = byId(entries);
  const lost = [], changed = [], replaced = [];
  for (const was of last) {
    const is = now.get(was.id);
    if (!is) {
      if (!gone(was.id)) lost.push(was.id);
    } else if (is.sha256 !== was.sha256) replaced.push(was.id);
    else if (!named.includes(was.id) && JSON.stringify(is) !== JSON.stringify(was)) changed.push(was.id);
  }
  const say = (ids) => `${ids.length} (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""})`;
  const wrong = [
    lost.length && `loses ${say(lost)}: their files are not in images/ here`,
    replaced.length && `gives another picture to ${say(replaced)}: a published id keeps its picture`,
    changed.length && `changes ${say(changed)} without naming them`,
  ].filter(Boolean);
  if (wrong.length) throw new Error(`Nothing written. Against the last version this ${wrong.join("; ")}. Name what is meant with --add <id,id>, which leaves every other entry as it is.`);
}

/** The last version's entries with the named ones added or changed as the index has them, the rest untouched. */
export function nextEntries(last, index, named) {
  const here = byId(index), was = byId(last);
  for (const id of named) if (!here.has(id)) throw new Error(`${id} is not in index.json`);
  const next = last.map((e) => (named.includes(e.id) ? asVersioned(here.get(e.id)) : e));
  for (const id of named) if (!was.has(id)) next.push(asVersioned(here.get(id)));
  next.sort((a, b) => a.id.localeCompare(b.id));
  assertKept(last, next, named);
  // The index served beside it says the same of every picture.
  const left = index.filter((e) => JSON.stringify(asVersioned(e)) !== JSON.stringify(byId(next).get(e.id))).map((e) => e.id);
  if (left.length || index.length !== next.length)
    throw new Error(`Nothing written. index.json also differs from the last version in ${left.join(", ") || "entries it lacks"}: name those too, or put them right.`);
  return next;
}

/** The entries whose picture the version before did not have: only their files are sent. */
export function newPictures(last, entries) {
  const was = byId(last);
  return entries.filter((e) => !was.has(e.id));
}
