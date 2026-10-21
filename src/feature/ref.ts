import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { UsageError } from "../dispatch/launch.ts";
import { parseDoc, section, tableIn } from "./doc.ts";

export type FeatureErrorCode = "not_found" | "ambiguous" | "exists" | "gate" | "findings";

export class FeatureError extends Error {
  code: FeatureErrorCode;

  constructor(code: FeatureErrorCode, message: string) {
    super(message);
    this.name = "FeatureError";
    this.code = code;
  }
}

export type FeatureRef = {
  kind: "prd" | "feature";
  prd: string;
  prdPath: string;
  id: string | null;
  title: string;
  slug: string;
  key: string;
  folder: string | null;
  branch: string;
  issue: string | null;
};

export function isIssueRef(ref: string): boolean {
  return /^(?:#\d+|T\d+|https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+)$/i.test(ref);
}

export function issueLabel(issue: string): string {
  return /^\d+$/.test(issue) ? `#${issue}` : issue;
}

type Prd = { prd: string; path: string };

export function slugify(name: string, fallback: string): string {
  const slug = name.normalize("NFKD").replace(/[^\x00-\x7F]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) return fallback;
  if (slug.length <= 40) return slug;
  const cut = slug.slice(0, 40);
  const boundary = cut.lastIndexOf("-");
  return boundary > 0 ? cut.slice(0, boundary) : cut;
}

export function listPrds(root: string): Prd[] {
  const dir = join(root, ".maestro", "docs", "prd");
  try {
    return readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}-.+\.md$/.test(name) && !name.endsWith(".notes.md"))
      .sort().map((name) => ({ prd: name.replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/\.md$/, ""), path: join(dir, name) }));
  } catch {
    return [];
  }
}

export function resolveRef(root: string, ref: string): FeatureRef {
  if (isIssueRef(ref)) throw new UsageError("issue refs require the tracker");
  const task = ref.match(/^([^\s]+)\s+(T\d+)$/i);
  if (task) {
    const dir = join(root, '.maestro', 'docs', 'features', task[1]!);
    let folderName: string | undefined;
    try { folderName = readdirSync(dir).find((name) => name.toLowerCase().startsWith(`${task[2]!.toLowerCase()}-`)); }
    catch { /* No task folder exists for this ref. */ }
    if (!folderName) throw new FeatureError('not_found', `no ${task[2]} in ${task[1]}`);
    const prd = task[1]!;
    const prdPath = listPrds(root).find((candidate) => candidate.prd === prd)?.path ?? '';
    const slug = folderName.slice(task[2]!.length + 1);
    return { kind: 'feature', prd, prdPath, id: task[2]!.toUpperCase(), title: slug.replaceAll('-', ' '),
      slug, key: `${prd}/${folderName}`, folder: `.maestro/docs/features/${prd}/${folderName}`,
      branch: `feat/${prd}-${task[2]!.toLowerCase()}-${slug}`, issue: `#${task[2]!.slice(1)}` };
  }
  const qualified = ref.match(/^(.+)\s+(F\d+)$/i);
  if (qualified) {
    const prd = listPrds(root).find((candidate) => candidate.prd === qualified[1]);
    if (!prd) throw new FeatureError("not_found", `no PRD ${qualified[1]}`);
    const feature = featuresIn(prd).find((candidate) => candidate.id?.toLowerCase() === qualified[2]!.toLowerCase());
    if (!feature) throw new FeatureError("not_found", `no ${qualified[2]} in ${prd.prd}`);
    return feature;
  }

  const id = ref.match(/^F\d+$/i)?.[0];
  if (id) {
    const matches = listPrds(root).flatMap((prd) => featuresIn(prd).filter((feature) => feature.id?.toLowerCase() === id.toLowerCase()));
    if (!matches.length) throw new FeatureError("not_found", `no ${id} in any PRD`);
    if (matches.length > 1) throw new FeatureError("ambiguous", `${id} is in ${matches.map((item) => item.prd).join(", ")}; use "<prd> ${id}"`);
    return matches[0]!;
  }

  const prd = listPrds(root).find((candidate) => candidate.prd === ref);
  if (!prd) throw new FeatureError("not_found", `no PRD ${ref}`);
  const doc = parseDoc(prd.path, readFileSync(prd.path, "utf8"));
  return {
    kind: "prd", prd: prd.prd, prdPath: prd.path, id: null, title: doc.title ?? prd.prd,
    slug: slugify(prd.prd, prd.prd), key: prd.prd, folder: null, branch: `prd/${prd.prd}`, issue: null,
  };
}

export function listFeatures(root: string): FeatureRef[] {
  return listPrds(root).flatMap(featuresIn);
}

export function currentRef(root: string, branch: string, today?: string): FeatureRef | null {
  const prdBranch = branch.match(/^prd\/(.+)$/);
  if (prdBranch) {
    try { return resolveRef(root, prdBranch[1]!); } catch {
      if (!today) return null;
      const prd = prdBranch[1]!;
      return { kind: 'prd', prd, prdPath: join(root, '.maestro', 'docs', 'prd', `${today}-${prd}.md`),
        id: null, title: prd, slug: slugify(prd, prd), key: prd, folder: null, branch, issue: null };
    }
  }
  if (!branch.startsWith("feat/")) return null;
  for (const prd of listPrds(root)) {
    const feature = featuresIn(prd).find((candidate) => candidate.branch === branch);
    if (feature) return feature;
  }
  const name = branch.slice('feat/'.length);
  const prds = listPrds(root);
  const prdSlugs = new Set(prds.map((item) => item.prd));
  const candidates: FeatureRef[] = [];
  for (const marker of name.matchAll(/-t([1-9]\d*)(?=-)/gi)) {
    const prd = name.slice(0, marker.index);
    const slug = name.slice(marker.index + marker[0].length + 1);
    if (!prd || !slug) continue;
    const id = `T${marker[1]}`;
    const folderName = `${id}-${slug}`;
    if (statSync(join(root, '.maestro', 'docs', 'features', prd, folderName), { throwIfNoEntry: false })?.isDirectory()) {
      try {
        const task = resolveRef(root, `${prd} ${id}`);
        if (task.branch === branch) return task;
      } catch { /* No matching task folder exists on this branch. */ }
      continue;
    }
    const prdPath = prds.find((candidate) => candidate.prd === prd)?.path ?? '';
    candidates.push({ kind: 'feature', prd, prdPath, id: id.toUpperCase(), title: slug.replaceAll('-', ' '),
      slug, key: `${prd}/${folderName}`, folder: `.maestro/docs/features/${prd}/${folderName}`,
      branch, issue: `#${marker[1]}` });
  }
  if (!candidates.length) return null;
  return candidates.find((candidate) => prdSlugs.has(candidate.prd) || candidate.prd === 'tasks') ?? candidates.at(-1)!;
}

function featuresIn(prd: Prd): FeatureRef[] {
  const doc = parseDoc(prd.path, readFileSync(prd.path, "utf8"));
  const subfeatures = section(doc, "Sub-features");
  const table = subfeatures && tableIn(doc, subfeatures);
  if (!table) return [];
  const idColumn = table.header.findIndex((value) => value.trim().toLowerCase() === "id");
  const titleColumn = table.header.findIndex((value) => value.trim().toLowerCase() === "sub-feature");
  const issueColumn = table.header.findIndex((value) => value.trim().toLowerCase() === "issue");
  if (idColumn < 0 || titleColumn < 0) return [];
  return table.rows.flatMap(({ cells }) => {
    const id = cells[idColumn]?.trim().match(/^F\d+$/i)?.[0];
    if (!id) return [];
    const tableTitle = cells[titleColumn]?.trim() ?? "";
    const heading = doc.sections.find((candidate) => candidate.level === 3 && candidate.title.match(new RegExp(`^${id}\\.\\s+`, "i")));
    const title = heading?.title.replace(/^F\d+\.\s*/, "") ?? tableTitle;
    const slug = slugify(title, id.toLowerCase());
    const folderName = `${id}-${slug}`;
    const issueCell = issueColumn >= 0 ? cells[issueColumn]?.trim() : undefined;
    const issue = issueCell && isIssueRef(issueCell) ? issueCell : null;
    return [{
      kind: "feature" as const, prd: prd.prd, prdPath: prd.path, id, title, slug,
      key: `${prd.prd}/${folderName}`, folder: `.maestro/docs/features/${prd.prd}/${folderName}`,
      branch: `feat/${prd.prd}-${id.toLowerCase()}-${slug}`, issue,
    }];
  });
}
