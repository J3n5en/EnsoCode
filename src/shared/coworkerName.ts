export const COWORKER_NAME_MAX_LENGTH = 24;

const FALLBACK_NAMES = ['helper', 'partner', 'scout', 'worker', 'agent'] as const;

export interface CoworkerNameInput {
  /** Task description or conversation title. */
  description?: string;
  /** Project display name, used when the description is empty. */
  projectName?: string;
  /** Selected agent type, used before falling back to the built-in word list. */
  agentType?: string;
  /** Names already used under the same parent conversation. */
  existingNames?: readonly string[];
}

export interface CoworkerNameCarrier {
  parentId?: string;
  coworkerName?: string;
  title?: string;
}

function slugifyCoworkerName(value: string, maxLength = COWORKER_NAME_MAX_LENGTH): string {
  const slug = value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const limit = Math.max(1, maxLength);
  return Array.from(slug).slice(0, limit).join('').replace(/-+$/g, '');
}

function agentTypeName(agentType: string | undefined): string {
  const trimmed = agentType?.trim();
  if (!trimmed) return '';
  return trimmed.split(':').at(-1) ?? '';
}

function normalizeExistingName(name: string): string {
  return name.trim().toLowerCase();
}

function isNameTaken(candidate: string, existing: ReadonlySet<string>): boolean {
  if (existing.has(candidate)) return true;
  const prefix = `${candidate}-`;
  for (const name of existing) {
    if (name.startsWith(prefix)) return true;
  }
  return false;
}

function uniqueCoworkerName(base: string, existing: ReadonlySet<string>): string {
  const clipped = slugifyCoworkerName(base);
  if (clipped && !isNameTaken(clipped, existing)) return clipped;
  const stem = clipped || FALLBACK_NAMES[0];
  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const head = slugifyCoworkerName(stem, COWORKER_NAME_MAX_LENGTH - suffix.length);
    const candidate = `${head}${suffix}`;
    if (!isNameTaken(candidate, existing)) return candidate;
  }
  return `${slugifyCoworkerName(stem, COWORKER_NAME_MAX_LENGTH - 4)}-999`;
}

/** Deterministic slug: task description > project name > agent type > built-in word list. */
export function generateCoworkerName(input: CoworkerNameInput = {}): string {
  const existing = new Set(
    (input.existingNames ?? [])
      .map((name) => normalizeExistingName(name))
      .filter((name) => name.length > 0)
  );
  const primary =
    slugifyCoworkerName(input.description ?? '') ||
    slugifyCoworkerName(input.projectName ?? '') ||
    slugifyCoworkerName(agentTypeName(input.agentType));
  if (primary) return uniqueCoworkerName(primary, existing);
  for (const candidate of FALLBACK_NAMES) {
    if (!isNameTaken(candidate, existing)) return candidate;
  }
  return uniqueCoworkerName(FALLBACK_NAMES[0], existing);
}

/** Names of coworkers already attached to one parent conversation. */
export function existingCoworkerNames(
  conversations: Readonly<Record<string, CoworkerNameCarrier>>,
  parentId: string
): string[] {
  const names = new Set<string>();
  for (const conversation of Object.values(conversations)) {
    if (conversation?.parentId !== parentId) continue;
    const label = conversation.coworkerName?.trim() || conversation.title?.trim();
    if (label) names.add(label);
  }
  return [...names];
}
