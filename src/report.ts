export interface Note {
  prefix?: string;
  text: string;
}

export interface Block {
  heading?: string;
  notes?: Note[];
}

export interface Section {
  title?: string;
  blocks: Block[];
  weight: number;
}

const TRUNCATED = "… [truncated]";
const omitted = (count: number) => `… ${count} ${count === 1 ? "entry" : "entries"} omitted (output budget).`;

export function clip(text: string, max: number) {
  if (text.length <= max) return text;
  if (max <= TRUNCATED.length) return TRUNCATED.slice(0, max);
  return text.slice(0, max - TRUNCATED.length).replace(/[\uD800-\uDBFF]$/, "").trimEnd() + TRUNCATED;
}

export function line(text: string) {
  return text.replace(/\s+/gu, " ").trim();
}

function renderBlock(block: Block, cap: number) {
  const notes = block.notes?.map(({ prefix, text }) => (prefix ?? "") + clip(text, cap)) ?? [];
  return [block.heading, ...notes].filter(Boolean).join("\n");
}

function renderSection({ title, blocks }: Section, budget: number) {
  const heading = title ? title + "\n" : "";
  const render = (included: Block[], cap: number) => {
    const skipped = blocks.length - included.length;
    return heading + [...included.map((block) => renderBlock(block, cap)), ...(skipped ? [omitted(skipped)] : [])].join("\n\n");
  };
  const full = render(blocks, Infinity);
  if (full.length <= budget) return full;
  const kept: Block[] = [];
  let used = heading.length;
  for (const block of blocks) {
    // Leave room for evidence rather than filling the section with headings.
    const size = renderBlock(block, 96).length;
    const skipped = blocks.length - kept.length - 1;
    const next = used + (kept.length ? 2 : 0) + size;
    if (next + (skipped ? 2 + omitted(skipped).length : 0) > budget) continue;
    kept.push(block);
    used = next;
  }
  if (!kept.length) return clip(render([], 0), budget);
  let low = 96;
  let high = budget;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (render(kept, mid).length <= budget) low = mid;
    else high = mid - 1;
  }
  return render(kept, low);
}

export function report(budget: number, summary: string, ...sections: Section[]) {
  const remaining = sections.filter(({ blocks }) => blocks.length);
  let free = budget - summary.length - 2 * Math.max(0, remaining.length - (summary ? 0 : 1));
  const allocations = new Map<Section, string>();
  // Small sections give unused space back to the remaining ones. Render in original order.
  const pending = [...remaining];
  while (pending.length) {
    const weight = pending.reduce((total, section) => total + section.weight, 0);
    const short = pending.find((section) => renderSection(section, Infinity).length <= Math.floor(free * section.weight / weight));
    if (!short) {
      for (const section of pending) allocations.set(section, renderSection(section, Math.floor(free * section.weight / weight)));
      break;
    }
    const text = renderSection(short, Infinity);
    allocations.set(short, text);
    pending.splice(pending.indexOf(short), 1);
    free -= text.length;
  }
  return [summary, ...remaining.map((section) => allocations.get(section))].filter(Boolean).join("\n\n");
}
